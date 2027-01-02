import 'server-only'
import { posix } from 'node:path'
import { visibleWorkspacePath } from '@mikka/protocol/coding-workspace-common'
import { e2bResourceAccount } from '@/lib/secrets/e2b-resource'
import { z } from 'zod'
import { canonicalRepositoryKey, resolveRunRepositories, type RunRepositoryScope } from '@/lib/coding-workspace/repositories'
import { scopedRepositoryChanges } from '@/lib/thread-turn-patch'
import type { Pool } from 'pg'
import { getApiSession, apiWorkspaceAllowed } from '@/lib/api-auth'
import { loadWorkspaceContext } from '@/lib/workspace-access'
import { ComputerError } from '@/lib/computer/store'
import { hostedSnapshot } from './sponsored-task'
import { Sandbox } from 'e2b'
import { connectComputer, computerGone } from '@/lib/computer/e2b-provider'
import { withE2BErrors } from '@/lib/secrets/e2b-runtime'

type ThreadFileStatus = 'modified' | 'added' | 'deleted' | 'untracked' | 'renamed'

/** One file the thread's run touched (#2940 Files tab「This thread」). */
type ThreadTouchedFile = {
  repositoryKey?: string
  path: string
  status: ThreadFileStatus
  committed: boolean
}

type ThreadRepositoryEntry = RunRepositoryScope & { available: boolean }

type LiveSandboxCommands = {
  run(
    command: string,
    options: { cwd: string; timeoutMs: number; signal: AbortSignal },
  ): Promise<{ exitCode: number; stdout: string }>
}

type LiveSandboxReader = (
  actor: { userId: string; workspaceId: string },
  sandboxId: string,
  signal: AbortSignal,
) => Promise<LiveSandboxCommands | null>

const LIVE_GIT_STATUS_COMMAND =
  'git --no-optional-locks -c core.hooksPath=/dev/null -c core.fsmonitor=false status --porcelain=v1 -z'

function porcelainStatus(code: string): ThreadFileStatus {
  if (code.includes('R')) return 'renamed'
  if (code.includes('A')) return 'added'
  if (code.includes('D')) return 'deleted'
  if (code === '??') return 'untracked'
  return 'modified'
}

/** Parses raw `git status --porcelain=v1 -z` output. With `-z` a rename or
 * copy emits the from-path as the record after the status line, so no ` -> `
 * separator or quoting ever appears in real filenames. */
function parsePorcelain(output: string, repositoryKey?: string): ThreadTouchedFile[] {
  const files: ThreadTouchedFile[] = []
  const records = output.split('\0')
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]
    if (!record || record.length < 4) continue
    const code = record.slice(0, 2)
    if (code === '!!') continue
    const path = record.slice(3)
    if (code.includes('R') || code.includes('C')) index += 1
    if (!visibleWorkspacePath(path)) continue
    files.push({
      ...(repositoryKey ? { repositoryKey } : {}),
      path,
      status: porcelainStatus(code),
      committed: false,
    })
  }
  return files
}

function cloudThreadRoot(worktreePath: string, primaryRemoteKey: string | null, threadId: string | null): string | null {
  if (!threadId || threadId.includes('/') || threadId.includes('\\') || threadId === '.' || threadId === '..') return null
  if (worktreePath.includes('\\') || worktreePath.split('/').includes('..')) return null
  const clean = posix.normalize(worktreePath).replace(/\/+$/, '')
  if (!clean.startsWith('/') || clean.split('/').includes('..')) return null
  const base = posix.basename(clean)
  const canonicalPrimary = primaryRemoteKey ? canonicalRepositoryKey(primaryRemoteKey) : null
  let root: string | null = null
  if (base === '.workspace' || base === '.primary') {
    root = posix.dirname(clean)
  } else if (canonicalPrimary?.startsWith('v2/github.com/')) {
    const parts = canonicalPrimary.slice('v2/github.com/'.length).split('/')
    if (parts.length === 2 && parts[0] && parts[1] && base === parts[1] && posix.basename(posix.dirname(clean)) === parts[0]) {
      root = posix.dirname(posix.dirname(clean))
    }
  }
  if (!root || root === '/' || posix.basename(root) !== threadId || posix.basename(posix.dirname(root)) !== '.threads') {
    return null
  }
  return root
}

function liveWorktreePathForRepo(
  primaryWorktreePath: string,
  primaryRemoteKey: string | null,
  threadId: string | null,
  repo: RunRepositoryScope,
): string | null {
  if (repo.isPrimary) return primaryWorktreePath
  if (!repo.repositoryKey.startsWith('v2/github.com/')) return null
  const root = cloudThreadRoot(primaryWorktreePath, primaryRemoteKey, threadId)
  if (!root) return null
  const parts = repo.repositoryKey.slice('v2/github.com/'.length).split('/')
  if (parts.length !== 2) return null
  const [owner, name] = parts
  if (!owner || !name || owner.startsWith('.') || name === '.' || name === '..' || name === '.git') return null
  if (!/^[a-z0-9_.-]+$/i.test(owner) || !/^[a-z0-9_.-]+$/i.test(name)) return null
  return posix.join(root, owner, name)
}

function isCommandExitError(error: unknown): boolean {
  return error instanceof Error && error.name === 'CommandExitError'
}

const defaultLiveSandboxReader: LiveSandboxReader = async (actor, sandboxId, signal) => {
  // The database can still say `running` while the provider has already
  // paused the VM; `Sandbox.connect` would billably resume it. getInfo is
  // a pure read, so only a sandbox the provider itself reports running is
  // worth connecting to.
  const apiKey = (await e2bResourceAccount(actor.userId, 'sandbox', sandboxId)).apiKey
  const info = await withE2BErrors(actor.userId, false, () =>
    Sandbox.getInfo(sandboxId, { apiKey, requestTimeoutMs: 10_000, signal }),
  )
  if (info.state !== 'running') return null
  const sandbox = await connectComputer(actor.workspaceId, sandboxId, signal)
  return sandbox.commands
}

async function readLiveRepositories(
  commands: LiveSandboxCommands,
  worktreePath: string,
  primaryRemoteKey: string | null,
  threadId: string | null,
  admitted: readonly RunRepositoryScope[],
  signal: AbortSignal,
) {
  if (admitted.length === 0) {
    try {
      const result = await commands.run(LIVE_GIT_STATUS_COMMAND, { cwd: worktreePath, timeoutMs: 30_000, signal })
      if (result.exitCode === 0) {
        return { repositories: [] as ThreadRepositoryEntry[], files: parsePorcelain(result.stdout), source: 'live' as const }
      }
    } catch (error) {
      if (!isCommandExitError(error)) throw error
    }
    return null
  }

  const repositories: ThreadRepositoryEntry[] = []
  const files: ThreadTouchedFile[] = []
  const unavailable: string[] = []
  let succeeded = 0
  for (const repo of admitted) {
    const cwd = liveWorktreePathForRepo(worktreePath, primaryRemoteKey, threadId, repo)
    if (!cwd) {
      repositories.push({ ...repo, available: false })
      unavailable.push(repo.repositoryKey)
      continue
    }
    try {
      const result = await commands.run(LIVE_GIT_STATUS_COMMAND, { cwd, timeoutMs: 30_000, signal })
      if (result.exitCode !== 0) {
        repositories.push({ ...repo, available: false })
        unavailable.push(repo.repositoryKey)
        continue
      }
      succeeded += 1
      repositories.push({ ...repo, available: true })
      files.push(...parsePorcelain(result.stdout, repo.repositoryKey))
    } catch (error) {
      if (!isCommandExitError(error)) throw error
      repositories.push({ ...repo, available: false })
      unavailable.push(repo.repositoryKey)
    }
  }
  if (succeeded === 0) return null
  return {
    repositories,
    files,
    ...(unavailable.length ? { unavailable } : {}),
    source: 'live' as const,
  }
}

/** The thread's touched files: a live `git status` across every admitted
 * repository worktree when a sandbox is running, the frozen report otherwise.
 * Single-repo runs are strictly repositories.length === 1 of the same contract. */
async function readThreadTouchedFiles(
  pool: Pool,
  actor: { userId: string; workspaceId: string },
  runId: string,
  signal: AbortSignal,
  readLive: LiveSandboxReader = defaultLiveSandboxReader,
) {
  if (!z.uuid().safeParse(runId).success) throw new ComputerError(404, 'Thread unavailable')
  const { readThreadRunFilesRecord } = await import('@/lib/tenant-data/thread-checkout')
  const run = await readThreadRunFilesRecord(pool, actor, runId)
  if (!run) throw new ComputerError(404, 'Thread unavailable')

  const admitted = resolveRunRepositories({
    deviceRepoId: run.deviceRepoId,
    remoteKey: run.remoteKey,
    baseBranch: run.baseBranch,
    execution: run.execution,
    threadScoped: run.threadScoped,
    startupRepositories: run.startupRepositories,
    fallbackScopeSeed: runId,
  })

  const machine = (await pool.query<{ sandboxId: string | null; snapshotId: string | null; state: string }>(
    `SELECT "sandboxId","snapshotId",state FROM thread_machines WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3`,
    [runId, actor.userId, actor.workspaceId])).rows[0]

  // Live projection first: the running sandbox answers `git status` across all
  // admitted repository worktrees. Sponsored machines never take the owner's E2B key.
  if (machine?.sandboxId && machine.state === 'running' && machine.snapshotId !== hostedSnapshot && run.worktreePath) {
    try {
      const commands = await readLive(actor, machine.sandboxId, signal)
      if (commands) {
        const live = await readLiveRepositories(commands, run.worktreePath, run.remoteKey, run.threadId, admitted, signal)
        if (live) return live
      }
    } catch (error) {
      if (!computerGone(error)) throw error
    }
  }

  const execution = run.execution
  const scopedKeys = execution?.environment?.threadScoped ? execution.environment.repositoryKeys : []
  const isMultiRepo = admitted.length > 1 || scopedKeys.some(key => key !== execution?.repositoryKey)
  if (isMultiRepo || (admitted.length === 1 && run.repositoryChanges !== null && run.repositoryChanges !== undefined)) {
    const keys = admitted.length ? admitted.map(repo => repo.repositoryKey) : scopedKeys
    const result = scopedRepositoryChanges(keys, run.repositoryChanges, run.filesChanged, run.knownIssues)
    if (!result || (!result.files.length && result.unavailable.length > 0)) {
      throw new ComputerError(404, 'Repository changes unavailable')
    }
    const unavailableSet = new Set(result.unavailable)
    const allUnavailable = unavailableSet.has('thread repositories')
    return {
      repositories: admitted.map(repo => ({
        ...repo,
        available: !allUnavailable && !unavailableSet.has(repo.repositoryKey),
      })),
      files: result.files,
      ...(result.unavailable.length ? { unavailable: result.unavailable } : {}),
      source: 'report' as const,
    }
  }

  // `report.filesChanged` diffs the worktree against the base commit; a run
  // that stopped with dirty paths still lists them, so nothing here can be
  // claimed committed.
  const changed = Array.isArray(run.filesChanged) ? run.filesChanged.filter((f): f is string => typeof f === 'string') : []
  const singleKey = admitted.length === 1 ? admitted[0]!.repositoryKey : undefined
  return {
    repositories: admitted.map(repo => ({ ...repo, available: true })),
    files: changed.map(path => ({
      ...(singleKey ? { repositoryKey: singleKey } : {}),
      path,
      status: 'modified' as const,
      committed: false,
    })),
    source: 'report' as const,
  }
}

export async function threadFilesRoute(
  request: Request,
  pool: Pool,
  runId: string,
  options?: { readLive?: LiveSandboxReader },
) {
  try {
    const session = await getApiSession({ headers: request.headers })
    if (!session?.user?.id) return Response.json({ error: 'auth_required' }, { status: 401 })
    const context = await loadWorkspaceContext(undefined, session.user)
    if (!apiWorkspaceAllowed(session, context.workspace.id)) return Response.json({ error: 'forbidden' }, { status: 403 })
    const result = await readThreadTouchedFiles(
      pool,
      { userId: session.user.id, workspaceId: context.workspace.id },
      runId,
      request.signal,
      options?.readLive,
    )
    return Response.json(result)
  } catch (error) {
    if (error instanceof ComputerError) return Response.json({ error: error.message }, { status: error.status })
    throw error
  }
}

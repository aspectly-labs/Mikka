import { existsSync, lstatSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import { visibleWorkspacePath } from '@mikka/protocol/coding-workspace-common'
import { remoteKey } from '@mikka/protocol/repository'
import { RUN_CHECKPOINT_TURN_MAX_INFLATED, type RunRepositoryFileChange, type RunRepositoryFileStatus } from '@mikka/protocol'
import type { HandoffReport } from '../adapters/types'
import { CheckpointRecoveryError } from '../agents/checkpoint'
import { pinnedGit, snapshotTree } from '../agents/publish'
import { startupRepository } from '../environment-repositories'
import type { RunAssignment } from '../server-link'
import type { WorktreeManager } from '../worktrees'
import type { JournalEntry } from './journal'
import type { SupervisorDeps } from './supervisor'

export function hasThreadSiblings(assignment: RunAssignment) {
  return assignment.projectEnvironment?.threadScoped === true && Boolean(assignment.projectEnvironment.startupRepositories?.length)
}

type Sources = Pick<SupervisorDeps, 'repository' | 'worktrees'>

/** Re-resolve only the admitted repositories. The neutral workspace is never a repository. */
export async function threadRepositoryChanges(deps: Sources, assignment: RunAssignment, primary: string,
  signal: AbortSignal, bases?: Record<string, string>) {
  const trees: Record<string, string> = {}
  const files: string[] = []
  const detailedFiles: RunRepositoryFileChange[] = []
  const unavailable: string[] = []
  const keys = new Set(assignment.projectEnvironment?.startupRepositories?.map(row => row.key))
  const main = assignment.remoteUrl && remoteKey(assignment.remoteUrl)
  if (main) keys.add(main)
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  for (const key of keys) {
    signal.throwIfAborted()
    const prefix = key.startsWith('v2/github.com/') ? key.slice('v2/github.com/'.length) : 'primary'
    try {
      const remoteUrl = key === main ? assignment.remoteUrl : startupRepository(key).remoteUrl
      const worktree = key === main ? primary : deps.worktrees.threadWorktree(assignment.threadId!, remoteUrl)
      // An adapter may have replaced a sibling with a link to another thread of the same clone.
      if (key !== main) {
        const root = deps.worktrees.threadRoot(assignment.threadId!)
        if (![dirname(root), root, dirname(worktree), worktree].every(path => lstatSync(path).isDirectory()))
          throw new Error('Thread repository unavailable')
      }
      const repo = deps.repository({ ...assignment, remoteUrl })
      const tree = await snapshotTree(repo.path, worktree, undefined, signal, 'visible')
      trees[key] = tree
      if (!bases) continue
      const base = bases[key]
      if (!base) { unavailable.push(key); continue }
      if (base === tree) continue
      const git = await pinnedGit(repo.path, worktree, undefined, signal)
      const [diffResult, untrackedResult] = await Promise.all([
        git(['--no-replace-objects', 'diff', '--no-ext-diff', '--no-textconv', '--find-renames',
          '--name-status', '-z', base, tree, '--'], undefined, { buffer: true, maxBuffer: RUN_CHECKPOINT_TURN_MAX_INFLATED }),
        git(['ls-files', '-z', '--others', '--exclude-standard'], undefined, { buffer: true, maxBuffer: RUN_CHECKPOINT_TURN_MAX_INFLATED }),
      ])
      const untracked = new Set(decoder.decode(untrackedResult.stdout as Uint8Array).split('\0').filter(Boolean))
      const tokens = decoder.decode(diffResult.stdout as Uint8Array).split('\0')
      for (let i = 0; i < tokens.length; ) {
        const rawCode = tokens[i++]
        if (!rawCode) continue
        const kind = rawCode[0]
        let path: string | undefined
        if (kind === 'R' || kind === 'C') {
          const oldPath = tokens[i++]
          path = tokens[i++]
          if (!oldPath || !path) break
          if (!visibleWorkspacePath(oldPath)) continue
        } else {
          path = tokens[i++]
          if (!path) break
        }
        if (!visibleWorkspacePath(path)) continue
        const status: RunRepositoryFileStatus = kind === 'R' ? 'renamed'
          : kind === 'D' ? 'deleted'
          : kind === 'A' || kind === 'C' ? (untracked.has(path) ? 'untracked' : 'added')
          : 'modified'
        const name = prefix + '/' + path
        if (files.length >= 5000 || name.length > 1000 || path.length > 1000 || !visibleWorkspacePath(name)) {
          unavailable.push(key)
          break
        }
        files.push(name)
        detailedFiles.push({ repositoryKey: key, path, status })
      }
    } catch {
      signal.throwIfAborted()
      // Never relay Git diagnostics or filesystem paths to a run report.
      unavailable.push(key)
    }
  }
  return { trees, files, detailedFiles, unavailable }
}

export type ThreadChangesActive = {
  turnFiles?: string[]
  unavailableRepositories?: string[]
  repositoryChanges?: HandoffReport['repositoryChanges']
}

/** Projects daemon-owned multi-repo change evidence onto the final run report. */
export function applyThreadReportChanges(
  content: Omit<HandoffReport, 'sourceCommit' | 'deliverableCommit' | 'skillMount' | 'skillPrompt' | 'execution' | 'runtime' | 'safePoint' | 'repositoryChanges' | 'providerFailure' | 'providerCheckpoint'>,
  entry: JournalEntry | undefined,
  active: ThreadChangesActive | undefined,
  maxFiles: number,
) {
  const scoped = Boolean(entry && hasThreadSiblings(entry.assignment))
  const unavailable = active?.unavailableRepositories ?? (scoped ? ['thread repositories'] : [])
  const repositoryChanges = active?.repositoryChanges
    ?? (scoped ? { files: [], unavailable: unavailable.slice(0, 100) } : undefined)
  const label = (name: string) => name.startsWith('v2/github.com/') ? name.slice('v2/github.com/'.length) : name
  return {
    ...(entry?.assignment.issueId === null || scoped ? { filesChanged: active?.turnFiles?.slice(0, maxFiles) ?? [] } : {}),
    ...(repositoryChanges ? { repositoryChanges } : {}),
    ...(unavailable.length ? { knownIssues: [
      ...unavailable.map(name => ('File changes unavailable for ' + label(name)).slice(0, 1000)),
      ...(content.knownIssues ?? []),
    ].slice(0, maxFiles) } : {}),
  }
}

export async function recordInitialTurnBaseline(
  deps: Sources & Pick<SupervisorDeps, 'journal'>,
  runId: string,
  assignment: RunAssignment,
  repoPath: string,
  worktree: string,
  signal: AbortSignal,
  warn: (message: string) => void,
) {
  if (hasThreadSiblings(assignment)) {
    const { trees } = await threadRepositoryChanges(deps, assignment, worktree, signal)
    deps.journal.update(runId, { repositoryTurnBases: trees })
    return
  }
  if (assignment.issueId === null) {
    const turnBaseTree = await snapshotTree(repoPath, worktree, undefined, signal).catch(() => {
      if (!signal.aborted) warn('Standalone turn baseline unavailable')
    })
    if (turnBaseTree) deps.journal.update(runId, { turnBaseTree })
  }
}

export async function captureThreadFinishChanges(
  deps: Sources,
  entry: JournalEntry,
  run: ThreadChangesActive,
  signal: AbortSignal,
) {
  if (!entry.worktree) return
  const changes = await threadRepositoryChanges(deps, entry.assignment, entry.worktree, signal, entry.repositoryTurnBases ?? {})
  run.turnFiles = changes.files
  run.unavailableRepositories = changes.unavailable
  run.repositoryChanges = {
    files: changes.detailedFiles,
    ...(changes.unavailable.length ? { unavailable: changes.unavailable.slice(0, 100) } : {}),
  }
}

export function assertThreadContinuationCompatible(assignment: RunAssignment, source: JournalEntry | undefined) {
  if (assignment.projectEnvironment?.threadScoped && source &&
      (!source.assignment.projectEnvironment?.threadScoped || source.assignment.threadId !== assignment.threadId ||
        source.assignment.deviceId !== assignment.deviceId || source.assignment.remoteUrl !== assignment.remoteUrl))
    throw new Error('Thread repository continuation mismatch')
}

export function resolveThreadRunScope(assignment: RunAssignment, worktrees: WorktreeManager, hasFixedCandidate: boolean) {
  const startup = assignment.projectEnvironment?.startupRepositories
  const scope = assignment.projectEnvironment?.threadScoped ? assignment.threadId : undefined
  // Immutable checks and portable restores must not replace a thread's live primary.
  const threadId = scope && !assignment.portableTaskWorkspace && !assignment.projectEnvironment?.fromSnapshot &&
    !assignment.benchmark && !hasFixedCandidate ? scope : undefined
  const startupDirectory = !startup?.length ? null : scope
    ? worktrees.threadRoot(scope)
    : '.mikka-repositories-' + (assignment.projectEnvironment?.fromSnapshot ? assignment.projectEnvironment.id : randomUUID())
  return { startup, scope, threadId, startupDirectory }
}

export async function resolveThreadRunWorktree(
  deps: Pick<SupervisorDeps, 'journal' | 'worktrees'>,
  activeRunIds: Iterable<string>,
  runId: string,
  entry: JournalEntry,
  assignment: RunAssignment,
  repoPath: string,
  scope: string | undefined,
  threadId: string | undefined,
  previousTree: string | null,
  signal: AbortSignal,
) {
  // A new worker can share the thread without continuing a native session.
  if (scope) {
    for (const id of activeRunIds) {
      if (id === runId) break
      if (deps.journal.get(id)?.assignment.threadId === scope)
        throw new Error('Thread workspace is already in use')
    }
  }
  const history = scope ? deps.journal.all().filter(e => e.assignment.projectEnvironment?.threadScoped &&
    e.assignment.threadId === scope && e.assignment.deviceId === assignment.deviceId) : []
  const threadPath = threadId && deps.worktrees.threadWorktree(threadId, assignment.remoteUrl)
  const retained = history.find(e => e.assignment.runId !== runId && e.worktree === threadPath)
  const primary = {
    ownedRunIds: history.filter(e => e.assignment.issueId !== null && e.assignment.remoteUrl === assignment.remoteUrl)
      .map(e => e.assignment.runId),
    publishRunId: assignment.issueId === null ? undefined : runId,
  }
  const original = entry.worktree ?? previousTree ?? retained?.worktree ?? null
  if (threadId && original) {
    if (original !== threadPath)
      throw new CheckpointRecoveryError('Original thread workspace does not match this repository.')
    await deps.worktrees.prepareThreadWorktree(threadId, assignment.remoteUrl, repoPath, 'HEAD', true, signal, primary)
  }
  const continued = threadId && !entry.worktree ? original
    : previousTree ? await deps.worktrees.continueFrom(repoPath, previousTree, runId) : null
  const requireExistingSiblings = Boolean(
    original || assignment.portableTaskWorkspace || assignment.projectEnvironment?.checkoutReady ||
    history.some(e => e.worktree && e.assignment.projectEnvironment?.startupRepositories?.length),
  )
  return { retained, primary, continued, requireExistingSiblings }
}

export function createThreadRunWorktree(
  worktrees: WorktreeManager,
  threadId: string,
  assignment: RunAssignment,
  repoPath: string,
  requestedStart: string,
  signal: AbortSignal,
  primary: { ownedRunIds: string[]; publishRunId?: string },
  startup: NonNullable<RunAssignment['projectEnvironment']>['startupRepositories'],
) {
  if (assignment.resumeFrom && (startup?.length || existsSync(worktrees.threadWorktree(threadId, assignment.remoteUrl))))
    throw new CheckpointRecoveryError('The original thread repositories are required to restore this workspace.')
  return worktrees.prepareThreadWorktree(
    threadId, assignment.remoteUrl, repoPath, requestedStart,
    Boolean(assignment.remoteUrl && assignment.projectEnvironment?.checkoutReady),
    signal, primary,
  )
}

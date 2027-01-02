import { lstatSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  CodingWorkspaceError, deriveRepositoryScopeId, type RunWorktreeIdentity,
} from '@mikka/protocol/coding-workspace'
import { remoteKey } from '@mikka/protocol/repository'
import { startupRepository } from '../environment-repositories'
import type { RunAssignment } from '../server-link'
import type { WorktreeManager } from '../worktrees'
import type { JournalEntry } from './journal'

export interface AdmittedRunRepository {
  repoId: string
  repositoryKey: string
  remoteUrl: string
  worktreePath: string
  resolveRepoPath: () => string | null
  baseCommit: string | null
  baseBranch: string | null
  isPrimary: boolean
}

export interface DaemonRepositoryResolverDeps {
  worktrees: Pick<WorktreeManager, 'threadRoot' | 'threadWorktree'>
  repository: (assignment: RunAssignment) => { path: string }
}

function normalizeContained(filePath: string, win32: boolean): string {
  const normalized = win32 ? filePath.replaceAll('\\', '/').toLowerCase() : filePath.replaceAll('\\', '/')
  return normalized.length > 1 && normalized.endsWith('/') ? normalized.slice(0, -1) : normalized
}

function verifyThreadSiblingContainment(
  worktrees: Pick<WorktreeManager, 'threadRoot'>,
  threadId: string,
  worktreePath: string,
  win32: boolean,
): void {
  const root = worktrees.threadRoot(threadId)
  for (const dir of [dirname(root), root, dirname(worktreePath), worktreePath]) {
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
      throw new CodingWorkspaceError('workspace_checkout_unavailable')
    }
  }
  if (!lstatSync(join(worktreePath, '.git'), { throwIfNoEntry: false })?.isFile()) {
    throw new CodingWorkspaceError('workspace_checkout_unavailable')
  }
  try {
    const rootReal = normalizeContained(realpathSync(root), win32)
    const targetReal = normalizeContained(realpathSync(worktreePath), win32)
    const prefix = rootReal.endsWith('/') ? rootReal : `${rootReal}/`
    if (targetReal === rootReal || !targetReal.startsWith(prefix)) {
      throw new CodingWorkspaceError('workspace_checkout_unavailable')
    }
  } catch (error) {
    if (error instanceof CodingWorkspaceError) throw error
    throw new CodingWorkspaceError('workspace_checkout_unavailable', { cause: error })
  }
}

/** Ordered, deduped admitted repositories for a claimed Run: primary first,
 * followed by thread-scoped startup repositories. Single-repo runs are length 1. */
function admittedRunRepositories(
  entry: JournalEntry,
  deps?: DaemonRepositoryResolverDeps,
): AdmittedRunRepository[] {
  const out: AdmittedRunRepository[] = []
  const seen = new Set<string>()
  const primaryRemote = entry.assignment.remoteUrl ?? entry.assignment.expectedRepoRemote ?? ''
  if (entry.worktree && primaryRemote) {
    const key = remoteKey(primaryRemote)
    if (key) {
      seen.add(key)
      out.push({
        repoId: entry.assignment.repoId,
        repositoryKey: key,
        remoteUrl: primaryRemote,
        worktreePath: entry.worktree,
        resolveRepoPath: () => (deps ? deps.repository(entry.assignment).path : null),
        baseCommit: entry.baseCommit ?? null,
        baseBranch: entry.assignment.baseBranch ?? null,
        isPrimary: true,
      })
    }
  }

  const environment = entry.assignment.projectEnvironment
  if (deps && environment?.threadScoped === true && entry.assignment.threadId && environment.startupRepositories?.length) {
    for (const row of environment.startupRepositories) {
      if (seen.has(row.key) || !/^v2\/github\.com\/[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(row.key)) continue
      const [owner, name] = row.key.slice('v2/github.com/'.length).split('/')
      if (!owner || !name || owner.startsWith('.') || name === '.' || name === '..' || name === '.git') continue
      const { remoteUrl } = startupRepository(row.key)
      seen.add(row.key)
      out.push({
        repoId: deriveRepositoryScopeId(entry.assignment.repoId, row.key),
        repositoryKey: row.key,
        remoteUrl,
        worktreePath: deps.worktrees.threadWorktree(entry.assignment.threadId, remoteUrl),
        resolveRepoPath: () => deps.repository({ ...entry.assignment, remoteUrl }).path,
        baseCommit: null,
        baseBranch: row.baseBranch ?? null,
        isPrimary: false,
      })
    }
  }
  return out
}

/** Fail-closed repository target resolution for coding-workspace commands.
 * Rejects non-admitted repositoryKeys, mismatched repoIds, and symlink escapes. */
export function resolveEntryRepository(
  entry: JournalEntry | undefined,
  identity: Pick<RunWorktreeIdentity, 'runId' | 'repoId' | 'deviceId' | 'repositoryKey'>,
  deps?: DaemonRepositoryResolverDeps,
  options?: { platform?: NodeJS.Platform },
): AdmittedRunRepository {
  if (!entry || entry.assignment.runId !== identity.runId || entry.assignment.deviceId !== identity.deviceId) {
    throw new CodingWorkspaceError('workspace_checkout_unavailable')
  }
  const admitted = admittedRunRepositories(entry, deps)
  const match = admitted.find(repo => repo.repositoryKey === identity.repositoryKey && repo.repoId === identity.repoId)
  if (!match) throw new CodingWorkspaceError('workspace_checkout_unavailable')
  if (!match.isPrimary) {
    if (!deps || !entry.assignment.threadId) throw new CodingWorkspaceError('workspace_checkout_unavailable')
    verifyThreadSiblingContainment(
      deps.worktrees,
      entry.assignment.threadId,
      match.worktreePath,
      (options?.platform ?? process.platform) === 'win32',
    )
  }
  return match
}

const COMMIT_OID = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/

function isSafeBranchRef(branch: string): boolean {
  if (!branch || branch.length > 250 || branch.startsWith('-') || branch.endsWith('.') || branch.endsWith('/')) return false
  if (branch.includes('..') || branch.includes('@{')) return false
  if ([...branch].some(char => char.charCodeAt(0) <= 32 || char.charCodeAt(0) === 127 || '~^:?*[\\'.includes(char))) return false
  return branch.split('/').every(part => part.length > 0 && !part.startsWith('.') && !part.endsWith('.lock'))
}

/** Resolves the working-tree diff base commit for a target repository. Primary
 * repos preserve journal baseCommit ?? HEAD; sibling repos fall back to origin merge-base. */
export async function resolveTargetBaseSha(
  runGit: (args: string[]) => Promise<Buffer>,
  target: Pick<AdmittedRunRepository, 'baseCommit' | 'baseBranch' | 'isPrimary'>,
  currentHead: string,
  signal: AbortSignal,
): Promise<string> {
  if (target.baseCommit) return target.baseCommit
  if (target.isPrimary) return currentHead
  const refs: string[] = []
  if (target.baseBranch && isSafeBranchRef(target.baseBranch)) {
    refs.push(`refs/remotes/origin/${target.baseBranch}`)
  }
  refs.push('refs/remotes/origin/HEAD')
  for (const ref of refs) {
    try {
      const candidate = (await runGit(['merge-base', 'HEAD', ref])).toString().trim()
      if (COMMIT_OID.test(candidate)) return candidate
    } catch (error) {
      signal.throwIfAborted()
      if (!(error instanceof CodingWorkspaceError) || error.code !== 'workspace_checkout_unavailable') throw error
    }
  }
  return currentHead
}

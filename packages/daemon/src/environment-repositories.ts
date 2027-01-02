import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { execa } from 'execa'
import { normalizeRepository } from '@mikka/protocol/repository'
import { assertBranchName } from './agents/publish'
import { preparedTokenEnvironment } from './agents/github-runtime'
import { EmptyRepositoryError, type RepositoryCache } from './repositories'
import { FETCH_GIT, FETCH_TIMEOUT_MS, type WorktreeManager } from './worktrees'
import type { RunAssignment } from './server-link'

type StartupRepository = NonNullable<NonNullable<RunAssignment['projectEnvironment']>['startupRepositories']>[number]

/** The Git invocation has settled and this checkout's private root is gone. */
export class EnvironmentCheckoutCancelled extends Error {}

// Execa waits for Git and its streams. A transport that closed its pipes
// early can still be in the POSIX process group created by killDescendants.
async function checkoutStopped(pid: number | undefined) {
  if (!pid || process.platform === 'win32') return true
  // Allow up to 1.27s for a signalled transport to exit and be reaped.
  // The checkout signal is already aborted and must not interrupt this join.
  for (let attempt = 0; attempt < 8; attempt++) {
    if (attempt) await delay(10 * 2 ** (attempt - 1))
    try {
      process.kill(-pid, 0)
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ESRCH'
    }
  }
  return false
}

export function startupRepository(key: string) {
  const prefix = 'v2/github.com/'
  const repo = normalizeRepository(key.slice(prefix.length))
  if (!key.startsWith(prefix) || repo.key !== key) throw new Error('Invalid environment repository')
  const [owner, name] = key.slice(prefix.length).split('/')
  return { remoteUrl: repo.remoteUrl, owner: owner!, name: name! }
}

/** Partial preparation is resumable. Never clean a thread's existing files on failure. */
export async function prepareThreadRepositories(worktrees: WorktreeManager, cache: RepositoryCache,
  threadId: string, repositories: StartupRepository[], readToken: (key: string) => Promise<string>,
  signal: AbortSignal, requireExisting: boolean) {
  for (const { key, baseBranch } of repositories) {
    signal.throwIfAborted()
    const { remoteUrl } = startupRepository(key)
    if (baseBranch) await assertBranchName(baseBranch, signal)
    const token = await readToken(key)
    signal.throwIfAborted()
    try {
      await cache.prepare(remoteUrl, signal, preparedTokenEnvironment(token))
    } catch (error) {
      // error-cause: a Git transport error can carry credential diagnostics.
      if (!(error instanceof EmptyRepositoryError)) throw new Error('Environment repository checkout failed')
      signal.throwIfAborted()
      await cache.localEmptyBase(remoteUrl)
    }
    const base = await cache.baseRef(remoteUrl, baseBranch ?? undefined)
    await worktrees.prepareThreadWorktree(threadId, remoteUrl, cache.pathFor(remoteUrl), base, requireExisting, signal)
  }
}

/** Only this invocation owns the new directory. Never reuse credential or Git configuration from a previous checkout. */
export async function checkoutEnvironmentRepositories(root: string, repositories: StartupRepository[],
  readToken: (key: string) => Promise<string>, signal: AbortSignal) {
  signal.throwIfAborted()
  await mkdir(root, { mode: 0o700 })
  let stopped = true
  try {
    for (const { key, baseBranch } of repositories) {
      signal.throwIfAborted()
      const { remoteUrl, owner, name } = startupRepository(key)
      if (baseBranch) await assertBranchName(baseBranch, signal)
      const ownerDirectory = join(root, owner)
      await mkdir(ownerDirectory, { recursive: true, mode: 0o700 })
      signal.throwIfAborted()
      const token = await readToken(key)
      signal.throwIfAborted()
      try {
        const checkout = execa('git', [...FETCH_GIT, '-c', 'protocol.file.allow=never', 'clone', '--depth=1', '--no-tags',
          '--no-recurse-submodules', ...(baseBranch ? ['--branch', baseBranch] : []), '--', remoteUrl, join(ownerDirectory, name)],
        { env: preparedTokenEnvironment(token), stdin: 'ignore', cancelSignal: signal, killDescendants: true, timeout: FETCH_TIMEOUT_MS })
        try { await checkout }
        finally { stopped = await checkoutStopped(checkout.pid) }
      } catch {
        // error-cause: a Git transport error can carry credential diagnostics.
        throw new Error('Environment repository checkout failed')
      }
      if (!stopped) throw new Error('Environment repository checkout still active')
    }
  } catch (error) {
    await rm(root, { recursive: true, force: true })
    if (signal.aborted && stopped)
      throw new EnvironmentCheckoutCancelled('Environment checkout cancelled', { cause: error })
    throw error
  }
  return () => rm(root, { recursive: true, force: true })
}

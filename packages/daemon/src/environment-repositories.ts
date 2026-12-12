import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { execa } from 'execa'
import { normalizeRepository } from '@mikka/protocol/repository'
import { assertBranchName } from './agents/publish'
import { preparedTokenEnvironment } from './agents/github-runtime'
import { FETCH_GIT, FETCH_TIMEOUT_MS } from './worktrees'
import type { RunAssignment } from './server-link'

type StartupRepository = NonNullable<NonNullable<RunAssignment['projectEnvironment']>['startupRepositories']>[number]

/** The Git invocation has settled and this checkout's private root is gone. */
export class EnvironmentCheckoutCancelled extends Error {}

// Execa waits for Git and its streams. A transport that closed its pipes
// early can still be in the POSIX process group created by killDescendants.
function checkoutStopped(pid: number | undefined) {
  if (!pid || process.platform === 'win32') return true
  try {
    process.kill(-pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

/** Only this invocation owns the new directory. Never reuse credential or Git configuration from a previous checkout. */
export async function checkoutEnvironmentRepositories(root: string, repositories: StartupRepository[],
  readToken: (key: string) => Promise<string>, signal: AbortSignal) {
  signal.throwIfAborted()
  await mkdir(root, { mode: 0o700 })
  let checkoutPid: number | undefined
  try {
    for (const { key, baseBranch } of repositories) {
      signal.throwIfAborted()
      const prefix = 'v2/github.com/'
      const repo = normalizeRepository(key.slice(prefix.length))
      if (!key.startsWith(prefix) || repo.key !== key) throw new Error('Invalid environment repository')
      if (baseBranch) await assertBranchName(baseBranch, signal)
      const [owner, name] = key.slice(prefix.length).split('/')
      const ownerDirectory = join(root, owner!)
      await mkdir(ownerDirectory, { recursive: true, mode: 0o700 })
      signal.throwIfAborted()
      const token = await readToken(key)
      signal.throwIfAborted()
      try {
        const checkout = execa('git', [...FETCH_GIT, '-c', 'protocol.file.allow=never', 'clone', '--depth=1', '--no-tags',
          '--no-recurse-submodules', ...(baseBranch ? ['--branch', baseBranch] : []), '--', repo.remoteUrl, join(ownerDirectory, name!)],
        { env: preparedTokenEnvironment(token), stdin: 'ignore', cancelSignal: signal, killDescendants: true, timeout: FETCH_TIMEOUT_MS })
        checkoutPid = checkout.pid
        await checkout
      } catch {
        // error-cause: a Git transport error can carry credential diagnostics.
        throw new Error('Environment repository checkout failed')
      }
      if (!checkoutStopped(checkoutPid)) throw new Error('Environment repository checkout still active')
      checkoutPid = undefined
    }
  } catch (error) {
    await rm(root, { recursive: true, force: true })
    if (signal.aborted && checkoutStopped(checkoutPid))
      throw new EnvironmentCheckoutCancelled('Environment checkout cancelled', { cause: error })
    throw error
  }
  return () => rm(root, { recursive: true, force: true })
}

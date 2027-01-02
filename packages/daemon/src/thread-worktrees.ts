import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { normalizeRepository } from '@mikka/protocol/repository'
import { execa } from 'execa'
import { simpleGit } from 'simple-git'
import { worktreeGitDir } from './agents/publish'
import { assertSafeId } from './ids'
import { FETCH_GIT, runBranch, withRepoConfig } from './worktrees'

/** Daemon-owned clone metadata applies to every worktree, including resumed runs. */
export async function excludeVerifyArtifacts(repoPath: string): Promise<void> {
  await withRepoConfig(repoPath, async () => {
    const common = (await simpleGit(repoPath).raw(['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim()
    const info = join(common, 'info')
    mkdirSync(info, { recursive: true })
    const file = join(info, 'exclude')
    if (existsSync(file) && !lstatSync(file).isFile()) throw new Error('Invalid repository exclude file')
    const existing = existsSync(file) ? readFileSync(file, 'utf8') : ''
    const missing = ['/.verify/', '/.mikka-repositories-*/'].filter(pattern => !existing.split(/\r?\n/).includes(pattern))
    if (missing.length) appendFileSync(file, '\n' + missing.join('\n') + '\n')
  })
}

export function resolveThreadRoot(worktreeRoot: string, threadId: string) {
  return resolve(worktreeRoot, '.threads', assertSafeId('thread id', threadId))
}

export function resolveThreadWorktree(worktreeRoot: string, threadId: string, remoteUrl?: string) {
  const root = resolveThreadRoot(worktreeRoot, threadId)
  if (!remoteUrl) return join(root, '.workspace')
  const { key } = normalizeRepository(remoteUrl, { allowFile: true })
  if (!key.startsWith('v2/github.com/')) return join(root, '.primary')
  const [owner, name] = key.slice('v2/github.com/'.length).split('/')
  if (owner!.startsWith('.') || name === '.git') throw new Error('Invalid thread repository')
  return join(root, owner!, name!)
}

export async function prepareScopedThreadWorktree(
  worktreeRoot: string,
  excludeVerify: (repoPath: string) => Promise<void>,
  threadId: string,
  remoteUrl: string | undefined,
  repoPath: string,
  baseRef: string,
  requireExisting: boolean,
  signal: AbortSignal,
  primary?: { ownedRunIds: string[]; publishRunId?: string },
) {
  signal.throwIfAborted()
  const path = resolveThreadWorktree(worktreeRoot, threadId, remoteUrl)
  const root = resolveThreadRoot(worktreeRoot, threadId)
  const threadBranch = 'mikka/thread-' + threadId
  mkdirSync(worktreeRoot, { recursive: true, mode: 0o700 })
  if (!lstatSync(worktreeRoot).isDirectory()) throw new Error('Invalid worktree root')
  for (const directory of new Set([dirname(root), root, dirname(path)])) {
    if (!requireExisting) mkdirSync(directory, { recursive: true, mode: 0o700 })
    const stat = lstatSync(directory, { throwIfNoEntry: false })
    if (!stat) throw new Error('Original thread repository is unavailable')
    if (!stat.isDirectory()) throw new Error('Invalid thread workspace directory')
  }
  await excludeVerify(repoPath)
  await withRepoConfig(repoPath, async () => {
    signal.throwIfAborted()
    if (!lstatSync(path, { throwIfNoEntry: false })) {
      if (requireExisting) throw new Error('Original thread repository is unavailable')
      // Never reset an existing branch, including after an interrupted add.
      await execa('git', [...FETCH_GIT, 'worktree', 'add', '--no-track', '-b', threadBranch,
        path, '--end-of-options', baseRef], { cwd: repoPath, stdin: 'ignore' })
    }
    if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory() || !lstatSync(join(path, '.git'), { throwIfNoEntry: false })?.isFile())
      throw new Error('Invalid thread worktree')
    const admin = await worktreeGitDir(repoPath, path)
    const { stdout } = await execa('git', [...FETCH_GIT, 'rev-parse', '--path-format=absolute',
      '--git-dir', '--git-common-dir', '--show-toplevel'], { cwd: path, stdin: 'ignore' })
    const common = join(realpathSync(repoPath), '.git')
    if (realpathSync(admin) !== admin || dirname(dirname(admin)) !== common ||
        stdout !== [admin, common, realpathSync(path)].join('\n'))
      throw new Error('Thread worktree does not match its repository')
    const git = (args: string[]) => execa('git', [...FETCH_GIT, ...args], { cwd: path, stdin: 'ignore' })
    const branch = (await git(['symbolic-ref', 'HEAD'])).stdout
    if (branch !== 'refs/heads/' + threadBranch && !primary?.ownedRunIds.some(id => branch === 'refs/heads/' + runBranch(id)))
      throw new Error('Thread worktree is on an unrelated branch')
    // Publication advances the run ref. Fork at HEAD without resetting the index or files.
    if (primary?.publishRunId && branch !== 'refs/heads/' + runBranch(primary.publishRunId))
      await git(['switch', '--no-track', '-c', runBranch(primary.publishRunId)])
  })
  return path
}

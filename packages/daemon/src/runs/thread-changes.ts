import { lstatSync } from 'node:fs'
import { dirname } from 'node:path'
import { visibleWorkspacePath } from '@mikka/protocol/coding-workspace-common'
import { remoteKey } from '@mikka/protocol/repository'
import { RUN_CHECKPOINT_TURN_MAX_INFLATED } from '@mikka/protocol'
import { pinnedGit, snapshotTree } from '../agents/publish'
import { startupRepository } from '../environment-repositories'
import type { RunAssignment } from '../server-link'
import type { SupervisorDeps } from './supervisor'

export function hasThreadSiblings(assignment: RunAssignment) {
  return assignment.projectEnvironment?.threadScoped === true && Boolean(assignment.projectEnvironment.startupRepositories?.length)
}

type Sources = Pick<SupervisorDeps, 'repository' | 'worktrees'>

/** Re-resolve only the admitted repositories. The neutral workspace is never a repository. */
export async function threadRepositoryChanges(deps: Sources, assignment: RunAssignment, primary: string,
  signal: AbortSignal, bases?: Record<string, string>) {
  const trees: Record<string, string> = {}, files: string[] = [], unavailable: string[] = []
  const keys = new Set(assignment.projectEnvironment?.startupRepositories?.map(row => row.key))
  const main = assignment.remoteUrl && remoteKey(assignment.remoteUrl)
  if (main) keys.add(main)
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
      if (!base) { unavailable.push(prefix); continue }
      if (base === tree) continue
      const git = await pinnedGit(repo.path, worktree, undefined, signal)
      const names = await git(['--no-replace-objects', 'diff', '--no-ext-diff', '--no-textconv', '--no-renames',
        '--name-only', '-z', base, tree, '--'], undefined, { buffer: true, maxBuffer: RUN_CHECKPOINT_TURN_MAX_INFLATED })
      const paths = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(names.stdout as Uint8Array).split('\0')
      for (const path of paths) {
        if (!path || !visibleWorkspacePath(path)) continue
        const name = prefix + '/' + path
        if (files.length >= 5000 || name.length > 1000 || !visibleWorkspacePath(name)) {
          unavailable.push(prefix)
          break
        }
        files.push(name)
      }
    } catch {
      signal.throwIfAborted()
      // Never relay Git diagnostics or filesystem paths to a run report.
      unavailable.push(prefix)
    }
  }
  return { trees, files, unavailable }
}

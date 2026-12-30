import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { afterEach, expect, it } from 'vitest'
import { RUN_CHECKPOINT_MAX_BYTES, RUN_CHECKPOINT_TURN_MAX_BYTES, RUN_CHECKPOINT_TURN_MAX_INFLATED } from '@mikka/protocol'
import { runRecoveryCheckpointSchema } from '@mikka/protocol/device'
import { applyCheckpoint, assertCheckpointFresh, headCommit, takeCheckpoint } from '../src/agents/checkpoint'
import { cleanupTempDirs, makeRepo, tempDir } from './helpers'

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
afterEach(cleanupTempDirs)
async function freshWorktree(repo: string, commit: string) {
  const path = tempDir()
  git(repo, 'worktree', 'add', '--detach', path, commit)
  return path
}

it('restores tracked, binary and untracked work through an actual git checkpoint', async () => {
  const repo = await makeRepo(), base = git(repo, 'rev-parse', 'HEAD')
  const worktree = await freshWorktree(repo, base), baseCommit = await headCommit(repo, worktree)
  writeFileSync(join(worktree, 'README.md'), 'changed tracked file\n')
  writeFileSync(join(worktree, 'new.txt'), 'untracked work\n')
  writeFileSync(join(worktree, 'blob.bin'), Buffer.from([0, 1, 255, 0, 128]))
  writeFileSync(join(worktree, '.env.local'), 'FIXTURE_ONLY=not-a-credential\n')
  const snapshot = await takeCheckpoint({ repoPath: repo, worktree, baseCommit })
  expect(snapshot?.checkpoint.files).toBe(3)
  const moved = await freshWorktree(repo, baseCommit)
  expect(await applyCheckpoint({ repoPath: repo, worktree: moved, checkpoint: snapshot!.checkpoint })).toBe(true)
  expect(readFileSync(join(moved, 'README.md'), 'utf8')).toBe('changed tracked file\n')
  expect(readFileSync(join(moved, 'new.txt'), 'utf8')).toBe('untracked work\n')
  expect([...readFileSync(join(moved, 'blob.bin'))]).toEqual([0, 1, 255, 0, 128])
  expect(existsSync(join(moved, '.env.local'))).toBe(false)
  expect(git(moved, 'status', '--porcelain')).not.toContain('.env.local')
})

it('recovers the last uploaded files into a clean clone with no access to the lost sandbox', async () => {
  const repo = await makeRepo(), base = git(repo, 'rev-parse', 'HEAD')
  const other = tempDir()
  git(other, 'clone', '--quiet', '--no-local', repo, '.')
  // A fresh sandbox may only reach the base repository and the checkpoint.
  git(other, 'remote', 'remove', 'origin')
  const first = await freshWorktree(repo, base)
  writeFileSync(join(first, 'feature.txt'), 'not pushed\n')
  git(first, 'add', 'feature.txt')
  git(first, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'local work')
  const local = git(first, 'rev-parse', 'HEAD')
  writeFileSync(join(first, 'README.md'), 'before checkpoint\n')
  writeFileSync(join(first, 'binary.dat'), Buffer.from([0, 255, 37]))
  writeFileSync(join(first, '.env.local'), 'FIXTURE=local\n')
  writeFileSync(join(repo, 'outside-worktree.jsonl'), 'local session')
  git(first, 'rm', '-q', 'package.json')
  const snapshot = await takeCheckpoint({ repoPath: repo, worktree: first, baseCommit: base })
  const checkpoint = runRecoveryCheckpointSchema.parse(JSON.parse(JSON.stringify(snapshot!.checkpoint)))
  writeFileSync(join(first, 'README.md'), 'not uploaded\n')
  const replacement = await freshWorktree(other, base)
  expect(git(other, 'rev-list', '--all')).not.toContain(local)
  expect(await applyCheckpoint({ repoPath: other, worktree: replacement, checkpoint })).toBe(true)
  expect(await headCommit(other, replacement)).toBe(base)
  expect(readFileSync(join(replacement, 'feature.txt'), 'utf8')).toBe('not pushed\n')
  expect(readFileSync(join(replacement, 'README.md'), 'utf8')).toBe('before checkpoint\n')
  expect([...readFileSync(join(replacement, 'binary.dat'))]).toEqual([0, 255, 37])
  for (const path of ['package.json', '.env.local', 'outside-worktree.jsonl'])
    expect(existsSync(join(replacement, path))).toBe(false)
})

it('returning to the clean tree uploads a real empty snapshot instead of retaining discarded changes', async () => {
  const repo = await makeRepo(), base = git(repo, 'rev-parse', 'HEAD')
  const worktree = await freshWorktree(repo, base), baseCommit = await headCommit(repo, worktree)
  writeFileSync(join(worktree, 'README.md'), 'discard this work\n')
  const changed = await takeCheckpoint({ repoPath: repo, worktree, baseCommit })
  git(worktree, 'checkout', '--', 'README.md')
  const clean = await takeCheckpoint({ repoPath: repo, worktree, baseCommit, lastTree: changed!.tree })
  expect(clean?.checkpoint.files).toBe(0)
  expect(gunzipSync(Buffer.from(clean!.checkpoint.patch, 'base64')).length).toBe(0)
  const moved = await freshWorktree(repo, baseCommit)
  expect(await applyCheckpoint({ repoPath: repo, worktree: moved, checkpoint: clean!.checkpoint })).toBe(true)
  expect(readFileSync(join(moved, 'README.md'), 'utf8')).toBe('# Sandbox\n')
  expect(await takeCheckpoint({ repoPath: repo, worktree, baseCommit, lastTree: clean!.tree })).toBe(null)
})

it('an actual patch over eight MiB produces a small explicit unavailable snapshot', async () => {
  const repo = await makeRepo(), base = git(repo, 'rev-parse', 'HEAD')
  const worktree = await freshWorktree(repo, base), baseCommit = await headCommit(repo, worktree)
  writeFileSync(join(worktree, 'large.bin'), randomBytes(RUN_CHECKPOINT_MAX_BYTES + 2 * 1024 * 1024))
  const snapshot = await takeCheckpoint({ repoPath: repo, worktree, baseCommit })
  expect(snapshot?.checkpoint.unavailableReason).toBe('too_large')
  expect(Buffer.from(snapshot!.checkpoint.patch, 'base64').length).toBeLessThan(100)
  expect(() => assertCheckpointFresh(snapshot!.checkpoint)).toThrow('size limit')
})

it.each(['compressed', 'inflated'] as const)('keeps recovery usable when the %s turn diff exceeds its limit', async limit => {
  const repoPath = await makeRepo(), baseCommit = git(repoPath, 'rev-parse', 'HEAD')
  const worktree = await freshWorktree(repoPath, baseCommit), turnBaseTree = git(repoPath, 'rev-parse', 'HEAD^{tree}')
  const text = limit === 'compressed' ? randomBytes(RUN_CHECKPOINT_TURN_MAX_BYTES + 1024).toString('base64')
    : 'a'.repeat(RUN_CHECKPOINT_TURN_MAX_INFLATED)
  writeFileSync(join(worktree, 'large.txt'), text)
  const snapshot = await takeCheckpoint({ repoPath, worktree, baseCommit, turnBaseTree })
  expect(snapshot?.turnFiles).toEqual(['large.txt'])
  expect(snapshot?.checkpoint.turn).toEqual({ state: 'tooLarge' })
  const moved = await freshWorktree(repoPath, baseCommit)
  expect(await applyCheckpoint({ repoPath, worktree: moved, checkpoint: snapshot!.checkpoint })).toBe(true)
  expect(readFileSync(join(moved, 'large.txt'), 'utf8') === text).toBe(true)
})

it('omits a turn when the baseline is missing or its paths cannot be decoded as UTF-8', async () => {
  const repoPath = await makeRepo(), baseCommit = git(repoPath, 'rev-parse', 'HEAD')
  const worktree = await freshWorktree(repoPath, baseCommit)
  writeFileSync(join(worktree, 'file.txt'), 'visible\n')
  const missing = await takeCheckpoint({ repoPath, worktree, baseCommit, turnBaseTree: 'a'.repeat(40) })
  expect(missing?.checkpoint.files).toBe(1)
  expect(missing?.checkpoint).not.toHaveProperty('turn')
  writeFileSync(Buffer.concat([Buffer.from(worktree + '/file-'), Buffer.from([0xff])]), 'bad path\n')
  const invalid = await takeCheckpoint({ repoPath, worktree, baseCommit, turnBaseTree: git(repoPath, 'rev-parse', 'HEAD^{tree}') })
  expect(invalid?.checkpoint.files).toBe(2)
  expect(invalid?.checkpoint).not.toHaveProperty('turn')
})

it('a conflicting patch cannot be mistaken for a restored worktree', async () => {
  const repo = await makeRepo(), base = git(repo, 'rev-parse', 'HEAD')
  const worktree = await freshWorktree(repo, base), baseCommit = await headCommit(repo, worktree)
  writeFileSync(join(worktree, 'README.md'), 'first change\n')
  const snapshot = await takeCheckpoint({ repoPath: repo, worktree, baseCommit })
  const moved = await freshWorktree(repo, baseCommit)
  writeFileSync(join(moved, 'README.md'), 'different work\n')
  expect(await applyCheckpoint({ repoPath: repo, worktree: moved, checkpoint: snapshot!.checkpoint })).toBe(false)
})

import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  CodingWorkspaceError, matchesWorkspaceResponse, workspaceReadReceipt, workspaceReadRequest, workspaceReadResult,
  type RunWorktreeIdentity, type WorkspaceFileWriteResult, type WorkspaceReadCommand,
} from '@mikka/protocol/coding-workspace'
import {
  gitRevertPreviewVersion, type GitStatus, type WorkspaceGitRevertPreviewResult,
} from '@mikka/protocol/coding-workspace-git'
import { type WorkspaceDiffReadResult } from '@mikka/protocol/coding-workspace-review'
import { remoteKey } from '@mikka/protocol/repository'
import { readWorkspaceDiffReceipt } from '../src/coding-workspace/diff'
import { readWorkspace, readWorkspaceReceipt } from '../src/coding-workspace/files'
import { handleWorkspaceGitRequest } from '../src/coding-workspace/git'
import {
  deletePinnedFile, isSafeWorkspacePath, isSameWorkspacePath, missing, openPinnedRoot, parentDirectoryExists, safeFile,
  verifyPinnedRoot, writePinnedFile, type PinnedRootStrategy,
} from '../src/coding-workspace/pinned-root'
import { RunJournal } from '../src/runs/journal'
import { cleanupTempDirs, makeRepo, tempDir } from './helpers'

const remote = 'https://github.com/mikka-fixtures/cross-platform-workspace.git'
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const blobId = (value: string | Buffer) => {
  const bytes = Buffer.from(value)
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
}
const git = (cwd: string, ...args: string[]) => execFileSync('git', [
  '-c', 'user.name=Cross Platform Fixture',
  '-c', 'user.email=cross-platform@mikka.invalid',
  ...args,
], { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim()

async function makeFixture(strategy: PinnedRootStrategy, options?: { symlinkParent?: boolean }) {
  const repository = await makeRepo()
  git(repository, 'remote', 'add', 'origin', remote)
  writeFileSync(join(repository, 'tracked.txt'), 'base-line\n')
  git(repository, 'add', '--', 'tracked.txt')
  git(repository, 'commit', '-qm', 'seed tracked')

  const directory = tempDir('mikka-xplat-')
  const realParent = join(directory, 'real-parent')
  mkdirSync(realParent)
  const root = join(realParent, 'checkout')
  git(repository, 'worktree', 'add', '-q', '--detach', root, 'HEAD')
  const headSha = git(root, 'rev-parse', 'HEAD')

  let journalWorktree = root
  if (options?.symlinkParent) {
    // Simulates macOS OS-level ancestor symlinks such as /var -> /private/var or /tmp -> /private/tmp.
    const aliasParent = join(directory, 'alias-parent')
    symlinkSync(realParent, aliasParent, 'dir')
    journalWorktree = join(aliasParent, 'checkout')
  }

  const identity: RunWorktreeIdentity = {
    version: 1, runId: randomUUID(), repoId: randomUUID(), deviceId: randomUUID(),
    workspaceId: randomUUID(), ownerId: 'xplat-test-owner',
    repositoryKey: remoteKey(remote)!, bindingId: digest(`xplat-binding-${strategy}`),
  }
  const journalFile = join(directory, 'journal.json')
  new RunJournal(journalFile).put({
    assignment: {
      runId: identity.runId, issueId: randomUUID(), repoId: identity.repoId,
      deviceId: identity.deviceId, remoteUrl: remote, baseBranch: 'main', harness: 'mock', prompt: 'Cross-platform test',
    },
    state: 'running', sessionId: null, worktree: journalWorktree, baseCommit: headSha,
    lastSeq: 0, error: null, updatedAt: new Date().toISOString(),
  })
  const entry = new RunJournal(journalFile).get(identity.runId)!
  const rootOpts = { strategy }
  const command = (request: unknown): WorkspaceReadCommand => ({
    id: randomUUID(), identity, request: workspaceReadRequest.parse(request),
    expiresAt: new Date(Date.now() + 15_000).toISOString(),
  })
  const write = (relPath: string, value: string | Buffer) => {
    mkdirSync(dirname(join(root, relPath)), { recursive: true })
    writeFileSync(join(root, relPath), value)
  }
  const read = async (request: unknown) => {
    const input = command(request)
    const result = workspaceReadResult.parse(await readWorkspace(input, entry, rootOpts))
    expect(matchesWorkspaceResponse(input.request, identity, result)).toBe(true)
    return result
  }
  const diff = async (request: unknown) => {
    const input = command(request)
    const receipt = workspaceReadReceipt.parse(await readWorkspaceDiffReceipt(input, entry, repository, rootOpts))
    expect(matchesWorkspaceResponse(input.request, identity, receipt.result)).toBe(true)
    return receipt
  }
  const sendGit = async (request: unknown) => {
    const input = command(request)
    const receipt = workspaceReadReceipt.parse(await handleWorkspaceGitRequest(input, entry, repository, rootOpts))
    expect(matchesWorkspaceResponse(input.request, identity, receipt.result)).toBe(true)
    return receipt
  }
  return { repository, directory, root, journalWorktree, headSha, identity, entry, rootOpts, command, write, read, diff, sendGit }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  cleanupTempDirs()
})

describe('pinned workspace root strategy selection and path normalization', () => {
  it('selects linux, posix (macOS/BSD), and win32 strategies cleanly via platform default', async () => {
    const fixture = await makeFixture('posix')
    const cases: Array<readonly [NodeJS.Platform, PinnedRootStrategy]> = [
      ['linux', 'linux'],
      ['darwin', 'posix'],
      ['freebsd', 'posix'],
      ['win32', 'win32'],
    ]
    for (const [platform, expected] of cases) {
      const opened = await openPinnedRoot(fixture.command({ kind: 'tree' }), fixture.entry, { platform })
      try { expect(opened.root.strategy).toBe(expected) }
      finally { await opened.root.close() }
    }
  })

  it('compares workspace paths case-sensitively on POSIX and case/separator-insensitively on win32', () => {
    expect(isSameWorkspacePath('/Users/Dev/Repo', '/Users/Dev/Repo/', 'posix')).toBe(true)
    expect(isSameWorkspacePath('/Users/Dev/Repo', '/Users/dev/repo', 'posix')).toBe(false)
    expect(isSameWorkspacePath('C:\\Users\\Dev\\Repo\\', 'c:/users/dev/repo', 'win32')).toBe(true)
    expect(isSameWorkspacePath('C:\\Users\\Dev\\Repo', 'C:\\Users\\Dev\\Repo2', 'win32')).toBe(false)
  })
})

describe.each(['linux', 'posix', 'win32'] as const)('coding workspace end-to-end under %s strategy', strategy => {
  it('supports files tree, search, UTF-8 read, binary detection, live diff, git status, history, revert, undo, file writes, and checkpoint restore', async () => {
    const fixture = await makeFixture(strategy)
    fixture.write('src/app.ts', 'export const answer = 42\n')
    fixture.write('assets/icon.bin', Buffer.from([0x00, 0xff, 0x01]))
    fixture.write('tracked.txt', 'modified-line\n')

    // Files: tree, search, text read, binary classification, receipt proof
    const tree = await fixture.read({ kind: 'tree' })
    expect(tree).toMatchObject({ ok: true, kind: 'tree' })
    if (!tree.ok || tree.kind !== 'tree') throw new Error('expected tree')
    expect(tree.entries.some(entry => entry.path === 'src' && entry.kind === 'directory')).toBe(true)
    expect(tree.entries.find(entry => entry.path === 'tracked.txt')?.size).toBe(Buffer.byteLength('modified-line\n'))

    const search = await fixture.read({ kind: 'search', query: 'APP.TS' })
    expect(search).toMatchObject({ ok: true, kind: 'search', entries: [{ path: 'src/app.ts', kind: 'file' }] })

    const fileReceipt = workspaceReadReceipt.parse(
      await readWorkspaceReceipt(fixture.command({ kind: 'file', path: 'src/app.ts' }), fixture.entry, fixture.rootOpts),
    )
    expect(fileReceipt.result).toMatchObject({ ok: true, kind: 'file', format: 'text', content: 'export const answer = 42\n' })
    expect(fileReceipt.files).toEqual([{ path: 'src/app.ts', base64: Buffer.from('export const answer = 42\n').toString('base64') }])

    const bin = await fixture.read({ kind: 'file', path: 'assets/icon.bin' })
    expect(bin).toMatchObject({ ok: true, kind: 'file', format: 'binary', content: null })

    // Diff: working snapshot + diff_file blob proofs
    const snapReceipt = await fixture.diff({ kind: 'diff_snapshot', source: 'working' })
    expect(snapReceipt.result).toMatchObject({ ok: true, kind: 'diff_snapshot' })
    const snapshot = snapReceipt.result as Extract<WorkspaceDiffReadResult, { kind: 'diff_snapshot' }>
    const trackedMeta = snapshot.files.find(file => file.path === 'tracked.txt')!
    expect(trackedMeta).toMatchObject({ status: 'modified', oldBlob: blobId('base-line\n'), newBlob: blobId('modified-line\n') })
    const diffFileReceipt = await fixture.diff({
      kind: 'diff_file', snapshotId: randomUUID(), revision: snapshot.revision, file: trackedMeta,
    })
    expect(diffFileReceipt.result).toMatchObject({ ok: true, kind: 'diff_file', format: 'text' })
    expect(diffFileReceipt.blobs?.map(b => b.sha).sort((a, b) => a.localeCompare(b)))
      .toEqual([blobId('base-line\n'), blobId('modified-line\n')].sort((a, b) => a.localeCompare(b)))

    // Git status & history
    const statusReceipt = await fixture.sendGit({ kind: 'git_status' })
    expect(statusReceipt.result).toMatchObject({ ok: true, kind: 'git_status', commitSha: fixture.headSha })
    const status = statusReceipt.result as GitStatus
    expect(status.entries.some(e => e.path === 'tracked.txt')).toBe(true)

    const historyReceipt = await fixture.sendGit({ kind: 'git_history', limit: 5 })
    expect(historyReceipt.result).toMatchObject({ ok: true, kind: 'git_history', commitSha: fixture.headSha })

    // Git revert preview -> apply -> undo roundtrip
    const revertOp = randomUUID()
    const { additions: _additions, deletions: _deletions, ...revertFile } = trackedMeta
    const revertPreviewReceipt = await fixture.sendGit({
      kind: 'git_revert_preview', operationId: revertOp, revision: snapshot.revision,
      file: revertFile, target: { kind: 'file' },
    })
    expect(revertPreviewReceipt.result).toMatchObject({ ok: true, kind: 'git_revert_preview' })
    const preview = revertPreviewReceipt.result as WorkspaceGitRevertPreviewResult
    const restoredBytes = Buffer.from('base-line\n')
    const afterFence = { exists: true, mode: '100644' as const, contentSha256: digest(restoredBytes) }
    const previewVersion = gitRevertPreviewVersion({
      operationId: revertOp, revision: preview.revision, file: revertFile,
      target: preview.target, before: preview.before, after: afterFence,
    })
    const applyReceipt = await fixture.sendGit({
      kind: 'git_revert_apply', operationId: revertOp, previewVersion, revision: preview.revision,
      file: revertFile, target: preview.target, expected: preview.before, after: afterFence,
      contentBase64: restoredBytes.toString('base64'),
    })
    expect(applyReceipt.result).toMatchObject({ ok: true, kind: 'git_revert_applied', idempotent: false })
    expect(readFileSync(join(fixture.root, 'tracked.txt'), 'utf8')).toBe('base-line\n')
    expect(applyReceipt.gitUndo?.files).toHaveLength(1)

    const undoReceipt = await fixture.sendGit({
      kind: 'git_undo', mode: 'files', operationId: randomUUID(), undoOf: revertOp,
      expected: { headSha: fixture.headSha }, files: applyReceipt.gitUndo!,
    })
    expect(undoReceipt.result).toMatchObject({ ok: true, kind: 'git_undone' })
    expect(readFileSync(join(fixture.root, 'tracked.txt'), 'utf8')).toBe('modified-line\n')

    // Editor file_save (create nested dir + overwrite), file_rename, file_delete
    const saveNew = await fixture.sendGit({
      kind: 'file_save', operationId: randomUUID(), path: 'nested/deep/created.ts',
      expected: { exists: false, contentSha256: null, mode: null },
      encoding: 'utf8', content: 'export const v = 1\n', executable: false,
    })
    expect(saveNew.result).toMatchObject({ ok: true, kind: 'file_saved', idempotent: false })
    const saved = saveNew.result as WorkspaceFileWriteResult

    const saveEdit = await fixture.sendGit({
      kind: 'file_save', operationId: randomUUID(), path: 'nested/deep/created.ts',
      expected: { exists: true, contentSha256: saved.after.contentSha256, mode: '100644' },
      encoding: 'utf8', content: 'export const v = 2\n', executable: false,
    })
    expect(saveEdit.result).toMatchObject({ ok: true, kind: 'file_saved' })
    const edited = saveEdit.result as WorkspaceFileWriteResult

    const renameRes = await fixture.sendGit({
      kind: 'file_rename', operationId: randomUUID(), path: 'nested/deep/created.ts', newPath: 'nested/deep/moved.ts',
      expected: { exists: true, contentSha256: edited.after.contentSha256, mode: '100644' },
    })
    expect(renameRes.result).toMatchObject({ ok: true, kind: 'file_renamed' })
    expect(existsSync(join(fixture.root, 'nested/deep/created.ts'))).toBe(false)
    expect(readFileSync(join(fixture.root, 'nested/deep/moved.ts'), 'utf8')).toBe('export const v = 2\n')

    const deleteRes = await fixture.sendGit({
      kind: 'file_delete', operationId: randomUUID(), path: 'nested/deep/moved.ts',
      expected: { exists: true, contentSha256: digest('export const v = 2\n'), mode: '100644' },
    })
    expect(deleteRes.result).toMatchObject({ ok: true, kind: 'file_deleted' })
    expect(existsSync(join(fixture.root, 'nested/deep/moved.ts'))).toBe(false)

    // Checkpoint preview + restore
    fixture.write('tracked.txt', 'base-line\n')
    const patchText = [
      'diff --git a/tracked.txt b/tracked.txt',
      '--- a/tracked.txt',
      '+++ b/tracked.txt',
      '@@ -1 +1 @@',
      '-base-line',
      '+checkpoint-restored',
      '',
    ].join('\n')
    const patchBytes = Buffer.from(patchText, 'utf8')
    const cleanStatus = (await fixture.sendGit({ kind: 'git_status' })).result as GitStatus
    const cpOp = randomUUID()
    const cpId = randomUUID()
    const cpRevision = { source: 'checkpoint' as const, baseSha: fixture.headSha, headSha: fixture.headSha, treeSha: git(fixture.root, 'rev-parse', 'HEAD^{tree}'), version: digest('cp-rev') }
    const cpPreviewReceipt = await fixture.sendGit({
      kind: 'git_checkpoint_preview', operationId: cpOp, checkpointId: cpId, revision: cpRevision,
      expected: { headSha: cleanStatus.commitSha, workingTreeVersion: cleanStatus.workingTreeVersion },
      patchBase64: patchBytes.toString('base64'), patchSha256: digest(patchBytes),
    })
    expect(cpPreviewReceipt.result).toMatchObject({ ok: true, kind: 'git_checkpoint_preview', clean: true })
    if (!cpPreviewReceipt.result.ok || cpPreviewReceipt.result.kind !== 'git_checkpoint_preview') throw new Error('expected preview')
    const cpRestoreReceipt = await fixture.sendGit({
      kind: 'git_checkpoint_restore', operationId: cpOp, checkpointId: cpId, revision: cpRevision,
      expected: { headSha: cleanStatus.commitSha, workingTreeVersion: cleanStatus.workingTreeVersion },
      previewVersion: cpPreviewReceipt.result.previewVersion,
      patchBase64: patchBytes.toString('base64'), patchSha256: digest(patchBytes),
    })
    expect(cpRestoreReceipt.result).toMatchObject({ ok: true, kind: 'git_checkpoint_restored' })
    expect(readFileSync(join(fixture.root, 'tracked.txt'), 'utf8')).toBe('checkpoint-restored\n')
  })

  it('rejects symlink file escapes, symlink parent dirs, hardlinks, traversal, symlink roots, and FIFO special files fail-closed', async () => {
    const fixture = await makeFixture(strategy)
    const outside = join(fixture.directory, 'outside')
    mkdirSync(outside)
    writeFileSync(join(outside, 'secret.txt'), 'outside-secret-never-leaked')
    fixture.write('safe.txt', 'safe\n')

    // Symlink file, internal symlink, symlink parent dir, hardlink
    symlinkSync(join(outside, 'secret.txt'), join(fixture.root, 'ext-link.txt'))
    symlinkSync('safe.txt', join(fixture.root, 'int-link.txt'))
    fixture.write('linked-dir/secret.txt', 'orig')
    git(fixture.root, 'add', '--', 'ext-link.txt', 'int-link.txt', 'linked-dir/secret.txt')
    rmSync(join(fixture.root, 'linked-dir'), { recursive: true })
    symlinkSync(outside, join(fixture.root, 'linked-dir'), 'dir')
    linkSync(join(outside, 'secret.txt'), join(fixture.root, 'hardlink.txt'))

    for (const rel of ['ext-link.txt', 'int-link.txt', 'linked-dir/secret.txt', 'hardlink.txt']) {
      expect(await fixture.read({ kind: 'file', path: rel })).toEqual({ ok: false, code: 'workspace_path_unavailable' })
    }

    // Traversal rejected before filesystem access
    for (const bad of ['../outside/secret.txt', '/etc/passwd', 'src\\secret.txt', 'C:/secret.txt']) {
      const cmd = fixture.command({ kind: 'file', path: 'tracked.txt' })
      cmd.request = { kind: 'file', path: bad }
      expect(await readWorkspace(cmd, fixture.entry, fixture.rootOpts)).toEqual({ ok: false, code: 'workspace_invalid_request' })
    }

    // Symlinked checkout root itself is always rejected
    const linkedRoot = join(fixture.directory, 'linked-checkout')
    symlinkSync(fixture.root, linkedRoot, 'dir')
    expect(await readWorkspace(fixture.command({ kind: 'file', path: 'tracked.txt' }), { ...fixture.entry, worktree: linkedRoot }, fixture.rootOpts))
      .toEqual({ ok: false, code: 'workspace_checkout_unavailable' })

    // Writing or deleting through a symlinked parent dir must fail closed and never touch outside files
    const saveThroughLink = await fixture.sendGit({
      kind: 'file_save', operationId: randomUUID(), path: 'linked-dir/pwned.txt',
      expected: { exists: false, contentSha256: null, mode: null },
      encoding: 'utf8', content: 'escaped', executable: false,
    })
    expect(saveThroughLink.result).toEqual({ ok: false, code: 'workspace_path_unavailable' })
    expect(existsSync(join(outside, 'pwned.txt'))).toBe(false)

    const delThroughLink = await fixture.sendGit({
      kind: 'file_delete', operationId: randomUUID(), path: 'linked-dir/secret.txt',
      expected: { exists: true, contentSha256: digest('outside-secret-never-leaked'), mode: '100644' },
    })
    expect(delThroughLink.result).toEqual({ ok: false, code: 'workspace_path_unavailable' })
    expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('outside-secret-never-leaked')

    // parentDirectoryExists returns false for symlink parent and missing parent
    const { root: pinned } = await openPinnedRoot(fixture.command({ kind: 'tree' }), fixture.entry, fixture.rootOpts)
    try {
      expect(await parentDirectoryExists(pinned, 'linked-dir/any.txt')).toBe(false)
      expect(await parentDirectoryExists(pinned, 'missing-dir/any.txt')).toBe(false)
      // FIFO named pipe must fail closed instantaneously without blocking
      const fifoPath = join(fixture.root, 'named.pipe')
      execFileSync('mkfifo', [fifoPath])
      await expect(safeFile(pinned, 'named.pipe', async () => 'unreachable')).rejects.toMatchObject({
        name: 'CodingWorkspaceError',
        code: 'workspace_path_unavailable',
      })
    } finally {
      await pinned.close()
    }
  })

  it.each(['parent', 'root'] as const)('fails closed with workspace_version_conflict when %s is swapped mid-read', async mutation => {
    const fixture = await makeFixture(strategy)
    fixture.write('race/file.txt', 'original-contents')
    const initial = await fixture.read({ kind: 'file', path: 'race/file.txt' })
    expect(initial).toMatchObject({ ok: true, kind: 'file' })
    if (!initial.ok || initial.kind !== 'file') throw new Error('expected file')

    const probe = await open(join(fixture.root, 'race/file.txt'), 'r')
    const prototype = Object.getPrototypeOf(probe) as { read: typeof probe.read }
    await probe.close()
    const originalRead = prototype.read
    let swapped = false
    vi.spyOn(prototype, 'read').mockImplementation(async function (this: typeof probe, ...args: Parameters<typeof probe.read>) {
      const res = await originalRead.apply(this, args)
      if (!swapped) {
        swapped = true
        if (mutation === 'parent') {
          const outside = join(fixture.directory, 'outside-race')
          mkdirSync(outside)
          writeFileSync(join(outside, 'file.txt'), 'outside-secret')
          renameSync(join(fixture.root, 'race'), join(fixture.root, 'moved-race'))
          symlinkSync(outside, join(fixture.root, 'race'), 'dir')
        } else {
          renameSync(fixture.root, join(fixture.directory, 'moved-root'))
          mkdirSync(join(fixture.root, 'race'), { recursive: true })
          writeFileSync(join(fixture.root, 'race/file.txt'), 'replacement-secret')
        }
      }
      return res
    })

    const raced = await fixture.read({
      kind: 'file', path: 'race/file.txt',
      expected: { headSha: initial.revision.headSha, contentSha256: initial.contentSha256! },
    })
    expect(swapped).toBe(true)
    expect(raced).toEqual({ ok: false, code: 'workspace_version_conflict' })
    expect(JSON.stringify(raced)).not.toContain('secret')
  })

  it('detects root directory swap or symlink replacement via verifyPinnedRoot', async () => {
    const fixture = await makeFixture(strategy)
    const { root: pinned } = await openPinnedRoot(fixture.command({ kind: 'tree' }), fixture.entry, fixture.rootOpts)
    try {
      await expect(verifyPinnedRoot(pinned)).resolves.toBeUndefined()
      renameSync(fixture.root, join(fixture.directory, 'moved-checkout'))
      mkdirSync(fixture.root)
      await expect(verifyPinnedRoot(pinned)).rejects.toSatisfy(
        (err: unknown) => err instanceof CodingWorkspaceError && err.code === 'workspace_version_conflict',
      )
      rmSync(fixture.root, { recursive: true, force: true })
      symlinkSync(join(fixture.directory, 'moved-checkout'), fixture.root, 'dir')
      await expect(verifyPinnedRoot(pinned)).rejects.toSatisfy(
        (err: unknown) => err instanceof CodingWorkspaceError && err.code === 'workspace_version_conflict',
      )
    } finally {
      await pinned.close()
    }
  })

  it('fails closed with workspace_version_conflict if root is swapped during git_status', async () => {
    const fixture = await makeFixture(strategy)
    fixture.write('tracked.txt', 'dirty-for-status\n')
    const probe = await open(join(fixture.root, 'tracked.txt'), 'r')
    const prototype = Object.getPrototypeOf(probe) as { read: typeof probe.read }
    await probe.close()
    const originalRead = prototype.read
    let swapped = false
    vi.spyOn(prototype, 'read').mockImplementation(async function (this: typeof probe, ...args: Parameters<typeof probe.read>) {
      const res = await originalRead.apply(this, args)
      if (!swapped) {
        swapped = true
        renameSync(fixture.root, join(fixture.directory, 'moved-git-root'))
        mkdirSync(fixture.root, { recursive: true })
        writeFileSync(join(fixture.root, 'tracked.txt'), 'swapped-secret\n')
      }
      return res
    })

    const receipt = await fixture.sendGit({ kind: 'git_status' })
    expect(swapped).toBe(true)
    expect(receipt).toEqual({ result: { ok: false, code: 'workspace_version_conflict' }, files: [] })
  })

  it('throws workspace_version_conflict (never missing) when relPath is unlinked mid-read inside safeFile', async () => {
    const fixture = await makeFixture(strategy)
    fixture.write('unlink-race.txt', 'ephemeral-body\n')
    const { root: pinned } = await openPinnedRoot(fixture.command({ kind: 'tree' }), fixture.entry, fixture.rootOpts)
    try {
      let caught: unknown
      try {
        await safeFile(pinned, 'unlink-race.txt', async file => {
          const text = await file.readFile('utf8')
          unlinkSync(join(fixture.root, 'unlink-race.txt'))
          return text
        })
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(CodingWorkspaceError)
      expect((caught as CodingWorkspaceError).code).toBe('workspace_version_conflict')
      expect(missing(caught)).toBe(false)
    } finally {
      await pinned.close()
    }
  })
})

describe('Windows security hardening (NTFS ADS, trailing dots/spaces, reserved devices, and gitattributes env)', () => {
  it('rejects NTFS ADS, trailing dot/space, and reserved device names across pinned-root operations under win32', async () => {
    const fixture = await makeFixture('win32')
    const forbidden = [
      'server.key::$DATA',
      'foo/a.txt:hidden',
      'server.key.',
      'secrets ',
      'CON',
      'sub/COM1.txt',
      'NUL',
      'LPT1.txt',
      'dir./file.txt',
      'dir /file.txt',
    ]
    for (const badPath of forbidden) {
      expect(isSafeWorkspacePath(badPath, 'win32')).toBe(false)
    }
    for (const safePath of ['src/config.ts', 'src/console.ts', 'src/nullable.ts', 'README.md']) {
      expect(isSafeWorkspacePath(safePath, 'win32')).toBe(true)
    }

    const { root: pinned } = await openPinnedRoot(fixture.command({ kind: 'tree' }), fixture.entry, fixture.rootOpts)
    try {
      for (const badPath of ['server.key::$DATA', 'server.key.', 'secrets ', 'CON', 'sub/COM1.txt']) {
        expect(await parentDirectoryExists(pinned, badPath)).toBe(false)
        await expect(safeFile(pinned, badPath, async () => 'unreachable')).rejects.toMatchObject({
          name: 'CodingWorkspaceError',
          code: 'workspace_path_unavailable',
        })
        await expect(writePinnedFile(pinned, badPath, Buffer.from('x'), false, { createOnly: true })).rejects.toMatchObject({
          name: 'CodingWorkspaceError',
          code: 'workspace_path_unavailable',
        })
        await expect(deletePinnedFile(pinned, badPath, 'fake-fence')).rejects.toMatchObject({
          name: 'CodingWorkspaceError',
          code: 'workspace_path_unavailable',
        })
      }
    } finally {
      await pinned.close()
    }
  })

  it('fails closed with workspace_unsupported when USERPROFILE or XDG_CONFIG_HOME supplies external git attributes under win32', async () => {
    const fixture = await makeFixture('win32')
    fixture.write('tracked.txt', 'modified-under-win32\n')

    // Clean environment succeeds first as baseline control
    const cleanHome = join(fixture.directory, 'clean-home')
    mkdirSync(cleanHome, { recursive: true })
    vi.stubEnv('HOME', cleanHome)
    vi.stubEnv('XDG_CONFIG_HOME', '')
    vi.stubEnv('USERPROFILE', '')
    const cleanSnap = await fixture.diff({ kind: 'diff_snapshot', source: 'working' })
    expect(cleanSnap.result).toMatchObject({ ok: true, kind: 'diff_snapshot' })

    // USERPROFILE\.config\git\attributes must trigger fail-closed workspace_unsupported
    const profileDir = join(fixture.directory, 'win-profile')
    mkdirSync(join(profileDir, '.config', 'git'), { recursive: true })
    writeFileSync(join(profileDir, '.config', 'git', 'attributes'), '* text=auto\n')
    vi.stubEnv('USERPROFILE', profileDir)
    const profileSnap = await fixture.diff({ kind: 'diff_snapshot', source: 'working' })
    expect(profileSnap.result).toEqual({ ok: false, code: 'workspace_unsupported' })

    // XDG_CONFIG_HOME\git\attributes must also trigger fail-closed workspace_unsupported
    vi.stubEnv('USERPROFILE', '')
    const xdgDir = join(fixture.directory, 'win-xdg')
    mkdirSync(join(xdgDir, 'git'), { recursive: true })
    writeFileSync(join(xdgDir, 'git', 'attributes'), '* text=auto\n')
    vi.stubEnv('XDG_CONFIG_HOME', xdgDir)
    const xdgSnap = await fixture.diff({ kind: 'diff_snapshot', source: 'working' })
    expect(xdgSnap.result).toEqual({ ok: false, code: 'workspace_unsupported' })
  })
})

describe('macOS / Windows OS-level ancestor symlink support (e.g. /var -> /private/var)', () => {
  it.each(['posix', 'win32'] as const)('allows canonicalized ancestor alias under %s and still catches ancestor swap', async strategy => {
    const fixture = await makeFixture(strategy, { symlinkParent: true })
    fixture.write('hello.ts', 'export const ok = true\n')
    const result = await fixture.read({ kind: 'file', path: 'hello.ts' })
    expect(result).toMatchObject({ ok: true, kind: 'file', content: 'export const ok = true\n' })

    const { root: pinned } = await openPinnedRoot(fixture.command({ kind: 'tree' }), fixture.entry, fixture.rootOpts)
    try {
      expect(pinned.path).toBe(fixture.root)
      // Swapping the alias ancestor to a different checkout must fail verification
      const otherParent = join(fixture.directory, 'other-parent')
      mkdirSync(join(otherParent, 'checkout'), { recursive: true })
      rmSync(join(fixture.directory, 'alias-parent'))
      symlinkSync(otherParent, join(fixture.directory, 'alias-parent'), 'dir')
      await expect(verifyPinnedRoot(pinned)).rejects.toMatchObject({
        name: 'CodingWorkspaceError',
        code: 'workspace_version_conflict',
      })
    } finally {
      await pinned.close()
    }
  })
})

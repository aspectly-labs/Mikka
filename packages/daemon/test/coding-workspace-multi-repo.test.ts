import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  MULTI_REPO_WORKSPACE_HEADER, deriveRepositoryScopeId, matchesWorkspaceResponse, workspaceReadReceipt,
  workspaceReadRequest, type RunWorktreeIdentity, type WorkspaceReadCommand,
} from '@mikka/protocol/coding-workspace'
import { diffFileVersionMaterial, type WorkspaceDiffReadResult } from '@mikka/protocol/coding-workspace-review'
import { remoteKey } from '@mikka/protocol/repository'
import { readWorkspaceDiffReceipt } from '../src/coding-workspace/diff'
import { readWorkspaceReceipt } from '../src/coding-workspace/files'
import { handleWorkspaceGitRequest } from '../src/coding-workspace/git'
import { deviceRequestHeaders } from '../src/device-request-headers'
import type { JournalEntry } from '../src/runs/journal'
import { resolveEntryRepository, resolveTargetBaseSha, type DaemonRepositoryResolverDeps } from '../src/runs/repositories'
import type { RunAssignment } from '../src/server-link'
import { WorktreeManager } from '../src/worktrees'
import { cleanupTempDirs, makeRepo, tempDir } from './helpers'

const PRIMARY_REMOTE = 'https://github.com/acme/web.git'
const SIBLING_REMOTE = 'https://github.com/acme/api.git'
const PRIMARY_KEY = remoteKey(PRIMARY_REMOTE)
const SIBLING_KEY = remoteKey(SIBLING_REMOTE)

const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const git = (cwd: string, ...args: string[]) => execFileSync('git', [
  '-c', 'user.name=Multi Repo Fixture',
  '-c', 'user.email=multi-repo@mikka.invalid',
  ...args,
], { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim()

async function seedClone(remote: string, files: Record<string, string>) {
  const repoPath = await makeRepo()
  git(repoPath, 'remote', 'add', 'origin', remote)
  for (const [rel, content] of Object.entries(files)) {
    const full = join(repoPath, rel)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
  git(repoPath, 'add', '--all')
  git(repoPath, 'commit', '-qm', 'initial')
  const head = git(repoPath, 'rev-parse', 'HEAD')
  git(repoPath, 'update-ref', 'refs/remotes/origin/main', head)
  git(repoPath, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
  return { repoPath, baseSha: head }
}

function makeCommand(identity: RunWorktreeIdentity, request: unknown, ttlMs = 15_000): WorkspaceReadCommand {
  return {
    id: randomUUID(),
    identity,
    request: workspaceReadRequest.parse(request),
    expiresAt: new Date(Date.now() + ttlMs).toISOString(),
  }
}

describe('daemon multi-repo coding-workspace reads', () => {
  afterEach(() => cleanupTempDirs())

  it('advertises MULTI_REPO_WORKSPACE_HEADER on device requests', () => {
    expect(deviceRequestHeaders()[MULTI_REPO_WORKSPACE_HEADER]).toBe('1')
    expect(deviceRequestHeaders(true)[MULTI_REPO_WORKSPACE_HEADER]).toBe('1')
  })

  it('serves single-repo parity (repositories.length === 1) through the unified resolver', async () => {
    const primary = await seedClone(PRIMARY_REMOTE, { 'src/app.ts': 'export const app = 1\n' })
    const root = tempDir('mikka-single-repo-')
    const worktrees = new WorktreeManager(root)
    const threadId = randomUUID()
    const primaryWorktree = worktrees.threadWorktree(threadId, PRIMARY_REMOTE)
    mkdirSync(dirname(primaryWorktree), { recursive: true })
    git(primary.repoPath, 'worktree', 'add', '-q', '-b', `mikka/thread-${threadId}`, primaryWorktree, primary.baseSha)
    writeFileSync(join(primaryWorktree, 'src/app.ts'), 'export const app = 2\n')

    const identity: RunWorktreeIdentity = {
      version: 1,
      runId: randomUUID(),
      repoId: randomUUID(),
      deviceId: randomUUID(),
      workspaceId: randomUUID(),
      ownerId: 'owner-1',
      repositoryKey: PRIMARY_KEY,
      bindingId: digest('single-repo-binding'),
    }
    const entry: JournalEntry = {
      assignment: {
        runId: identity.runId,
        issueId: randomUUID(),
        threadId,
        repoId: identity.repoId,
        deviceId: identity.deviceId,
        remoteUrl: PRIMARY_REMOTE,
        baseBranch: 'main',
        harness: 'mock',
        prompt: 'Single repo check',
      },
      state: 'running',
      sessionId: null,
      worktree: primaryWorktree,
      baseCommit: primary.baseSha,
      lastSeq: 0,
      error: null,
      updatedAt: new Date().toISOString(),
    }
    const deps: DaemonRepositoryResolverDeps = {
      worktrees,
      repository: () => ({ path: primary.repoPath }),
    }
    const resolved = resolveEntryRepository(entry, identity, deps)
    expect(resolved).toMatchObject({ repoId: identity.repoId, repositoryKey: PRIMARY_KEY, isPrimary: true })

    const fileCmd = makeCommand(identity, { kind: 'file', path: 'src/app.ts' })
    const fileReceipt = workspaceReadReceipt.parse(await readWorkspaceReceipt(fileCmd, entry, { repositories: deps }))
    expect(matchesWorkspaceResponse(fileCmd.request, identity, fileReceipt.result)).toBe(true)
    expect(fileReceipt.result).toMatchObject({ ok: true, kind: 'file', path: 'src/app.ts' })

    const diffCmd = makeCommand(identity, { kind: 'diff_snapshot', source: 'working' })
    const diffReceipt = workspaceReadReceipt.parse(await readWorkspaceDiffReceipt(diffCmd, entry, '', { repositories: deps }))
    expect(diffReceipt.result).toMatchObject({ ok: true, kind: 'diff_snapshot' })

    const statusCmd = makeCommand(identity, { kind: 'git_status' })
    const statusReceipt = workspaceReadReceipt.parse(await handleWorkspaceGitRequest(statusCmd, entry, '', { repositories: deps }))
    expect(statusReceipt.result).toMatchObject({ ok: true, kind: 'git_status' })
  })

  it('serves live files, diff (with scoped fileVersion & origin merge-base), and git on both primary and sibling worktrees', async () => {
    const primary = await seedClone(PRIMARY_REMOTE, { 'src/web.ts': 'export const web = 1\n' })
    const sibling = await seedClone(SIBLING_REMOTE, { 'src/api.ts': 'export const api = 1\n' })
    const root = tempDir('mikka-multi-repo-')
    const worktrees = new WorktreeManager(root)
    const threadId = randomUUID()
    const primaryWorktree = worktrees.threadWorktree(threadId, PRIMARY_REMOTE)
    const siblingWorktree = worktrees.threadWorktree(threadId, SIBLING_REMOTE)
    mkdirSync(dirname(primaryWorktree), { recursive: true })
    mkdirSync(dirname(siblingWorktree), { recursive: true })
    git(primary.repoPath, 'worktree', 'add', '-q', '-b', `mikka/thread-${threadId}`, primaryWorktree, primary.baseSha)
    git(sibling.repoPath, 'worktree', 'add', '-q', '-b', `mikka/thread-${threadId}`, siblingWorktree, sibling.baseSha)

    // Edit primary worktree only
    writeFileSync(join(primaryWorktree, 'src/web.ts'), 'export const web = 2\n')
    // Commit one change on sibling + leave another working-tree edit to test merge-base diffing
    writeFileSync(join(siblingWorktree, 'src/api.ts'), 'export const api = 2\n')
    git(siblingWorktree, 'add', 'src/api.ts')
    git(siblingWorktree, 'commit', '-qm', 'sibling commit')
    writeFileSync(join(siblingWorktree, 'src/new.ts'), 'export const added = true\n')

    const runId = randomUUID()
    const primaryRepoId = randomUUID()
    const siblingRepoId = deriveRepositoryScopeId(primaryRepoId, SIBLING_KEY)
    const deviceId = randomUUID()
    const workspaceId = randomUUID()

    const primaryIdentity: RunWorktreeIdentity = {
      version: 1, runId, repoId: primaryRepoId, deviceId, workspaceId, ownerId: 'owner-1',
      repositoryKey: PRIMARY_KEY, bindingId: digest('primary-binding'),
    }
    const siblingIdentity: RunWorktreeIdentity = {
      version: 1, runId, repoId: siblingRepoId, deviceId, workspaceId, ownerId: 'owner-1',
      repositoryKey: SIBLING_KEY, bindingId: digest('sibling-binding'),
    }
    const entry: JournalEntry = {
      assignment: {
        runId,
        issueId: randomUUID(),
        threadId,
        repoId: primaryRepoId,
        deviceId,
        remoteUrl: PRIMARY_REMOTE,
        baseBranch: 'main',
        harness: 'mock',
        prompt: 'Multi-repo check',
        projectEnvironment: {
          id: randomUUID(),
          revision: 1,
          threadScoped: true,
          startupRepositories: [
            { key: PRIMARY_KEY, baseBranch: 'main' },
            { key: SIBLING_KEY, baseBranch: 'main' },
          ],
        },
      },
      state: 'running',
      sessionId: null,
      worktree: primaryWorktree,
      baseCommit: primary.baseSha,
      lastSeq: 0,
      error: null,
      updatedAt: new Date().toISOString(),
    }
    const deps: DaemonRepositoryResolverDeps = {
      worktrees,
      repository: (assignment: RunAssignment) => ({
        path: assignment.remoteUrl === SIBLING_REMOTE ? sibling.repoPath : primary.repoPath,
      }),
    }

    expect(resolveEntryRepository(entry, primaryIdentity, deps)).toMatchObject({
      repoId: primaryRepoId, repositoryKey: PRIMARY_KEY, isPrimary: true,
    })
    expect(resolveEntryRepository(entry, siblingIdentity, deps)).toMatchObject({
      repoId: siblingRepoId, repositoryKey: SIBLING_KEY, isPrimary: false,
    })

    // 1. Live tree & file on primary and sibling stay strictly isolated
    const primaryTree = await readWorkspaceReceipt(makeCommand(primaryIdentity, { kind: 'tree', path: 'src' }), entry, { repositories: deps })
    expect(primaryTree.result).toMatchObject({ ok: true, kind: 'tree' })
    if (primaryTree.result.ok && primaryTree.result.kind === 'tree') {
      expect(primaryTree.result.entries.map(item => item.path)).toEqual(['src/web.ts'])
    }

    const siblingTree = await readWorkspaceReceipt(makeCommand(siblingIdentity, { kind: 'tree', path: 'src' }), entry, { repositories: deps })
    expect(siblingTree.result).toMatchObject({ ok: true, kind: 'tree' })
    if (siblingTree.result.ok && siblingTree.result.kind === 'tree') {
      expect(siblingTree.result.entries.map(item => item.path)).toEqual(['src/api.ts', 'src/new.ts'])
    }

    const siblingFile = await readWorkspaceReceipt(makeCommand(siblingIdentity, { kind: 'file', path: 'src/api.ts' }), entry, { repositories: deps })
    expect(siblingFile.result).toMatchObject({ ok: true, kind: 'file', path: 'src/api.ts' })
    expect(Buffer.from(siblingFile.files[0]!.base64, 'base64').toString('utf8')).toBe('export const api = 2\n')

    // 2. Sibling diff_snapshot resolves origin/main merge-base and computes fileVersion with siblingRepoId
    const siblingSnapCmd = makeCommand(siblingIdentity, { kind: 'diff_snapshot', source: 'working' })
    const siblingSnapReceipt = workspaceReadReceipt.parse(await readWorkspaceDiffReceipt(siblingSnapCmd, entry, '', { repositories: deps }))
    expect(siblingSnapReceipt.result).toMatchObject({ ok: true, kind: 'diff_snapshot' })
    const siblingSnap = siblingSnapReceipt.result as Extract<WorkspaceDiffReadResult, { kind: 'diff_snapshot' }>
    expect(siblingSnap.revision.baseSha).toBe(sibling.baseSha)
    expect(siblingSnap.files.map(file => file.path)).toEqual(['src/api.ts', 'src/new.ts'])
    const apiDiff = siblingSnap.files.find(file => file.path === 'src/api.ts')!
    expect(apiDiff.fileVersion).toBe(digest(diffFileVersionMaterial(siblingRepoId, siblingSnap.revision, apiDiff)))
    expect(apiDiff.fileVersion).not.toBe(digest(diffFileVersionMaterial(primaryRepoId, siblingSnap.revision, apiDiff)))

    // 3. Sibling diff_file succeeds with verified blobs
    const siblingDiffFileCmd = makeCommand(siblingIdentity, {
      kind: 'diff_file', snapshotId: randomUUID(), revision: siblingSnap.revision, file: apiDiff,
    })
    const siblingDiffFile = workspaceReadReceipt.parse(await readWorkspaceDiffReceipt(siblingDiffFileCmd, entry, '', { repositories: deps }))
    expect(siblingDiffFile.result).toMatchObject({ ok: true, kind: 'diff_file', format: 'text' })

    // 4. Sibling git_status and git_history succeed independently
    const siblingStatus = workspaceReadReceipt.parse(
      await handleWorkspaceGitRequest(makeCommand(siblingIdentity, { kind: 'git_status' }), entry, '', { repositories: deps }),
    )
    expect(siblingStatus.result).toMatchObject({ ok: true, kind: 'git_status' })
    if (siblingStatus.result.ok && siblingStatus.result.kind === 'git_status') {
      expect(siblingStatus.result.entries.map(item => item.path)).toEqual(['src/new.ts'])
    }

    const siblingHistory = workspaceReadReceipt.parse(
      await handleWorkspaceGitRequest(makeCommand(siblingIdentity, { kind: 'git_history', limit: 10 }), entry, '', { repositories: deps }),
    )
    expect(siblingHistory.result).toMatchObject({ ok: true, kind: 'git_history' })
    if (siblingHistory.result.ok && siblingHistory.result.kind === 'git_history') {
      expect(siblingHistory.result.commits[0]?.subject).toBe('sibling commit')
    }

    // 5. Primary diff_snapshot & git_status remain completely unaffected
    const primaryStatus = workspaceReadReceipt.parse(
      await handleWorkspaceGitRequest(makeCommand(primaryIdentity, { kind: 'git_status' }), entry, '', { repositories: deps }),
    )
    expect(primaryStatus.result).toMatchObject({ ok: true, kind: 'git_status' })
    if (primaryStatus.result.ok && primaryStatus.result.kind === 'git_status') {
      expect(primaryStatus.result.entries.map(item => item.path)).toEqual(['src/web.ts'])
    }
  })

  it('supports neutral-workspace multi-repo threads where every repo uses a derived scope UUIDv5', async () => {
    const web = await seedClone(PRIMARY_REMOTE, { 'web.txt': 'hello web\n' })
    const api = await seedClone(SIBLING_REMOTE, { 'api.txt': 'hello api\n' })
    const root = tempDir('mikka-neutral-multi-')
    const worktrees = new WorktreeManager(root)
    const threadId = randomUUID()
    const neutralWorktree = worktrees.threadWorktree(threadId)
    const webWorktree = worktrees.threadWorktree(threadId, PRIMARY_REMOTE)
    const apiWorktree = worktrees.threadWorktree(threadId, SIBLING_REMOTE)
    mkdirSync(neutralWorktree, { recursive: true })
    mkdirSync(dirname(webWorktree), { recursive: true })
    mkdirSync(dirname(apiWorktree), { recursive: true })
    git(web.repoPath, 'worktree', 'add', '-q', '-b', `mikka/thread-${threadId}`, webWorktree, web.baseSha)
    git(api.repoPath, 'worktree', 'add', '-q', '-b', `mikka/thread-${threadId}`, apiWorktree, api.baseSha)

    const runId = randomUUID()
    const neutralRepoId = randomUUID()
    const deviceId = randomUUID()
    const workspaceId = randomUUID()
    const entry: JournalEntry = {
      assignment: {
        runId,
        issueId: null,
        threadId,
        repoId: neutralRepoId,
        deviceId,
        harness: 'mock',
        prompt: 'Neutral workspace multi-repo',
        projectEnvironment: {
          id: randomUUID(),
          revision: 1,
          threadScoped: true,
          startupRepositories: [
            { key: PRIMARY_KEY, baseBranch: 'main' },
            { key: SIBLING_KEY, baseBranch: 'main' },
          ],
        },
      },
      state: 'running',
      sessionId: null,
      worktree: neutralWorktree,
      lastSeq: 0,
      error: null,
      updatedAt: new Date().toISOString(),
    }
    const deps: DaemonRepositoryResolverDeps = {
      worktrees,
      repository: (assignment: RunAssignment) => ({
        path: assignment.remoteUrl === SIBLING_REMOTE ? api.repoPath : web.repoPath,
      }),
    }

    for (const [key, expectedFile] of [[PRIMARY_KEY, 'web.txt'], [SIBLING_KEY, 'api.txt']] as const) {
      const identity: RunWorktreeIdentity = {
        version: 1, runId, repoId: deriveRepositoryScopeId(neutralRepoId, key), deviceId, workspaceId,
        ownerId: 'owner-1', repositoryKey: key, bindingId: digest(`neutral-${key}`),
      }
      const receipt = await readWorkspaceReceipt(makeCommand(identity, { kind: 'file', path: expectedFile }), entry, { repositories: deps })
      expect(receipt.result).toMatchObject({ ok: true, kind: 'file', path: expectedFile })
    }
  })

  it('fails closed on non-admitted repos, mismatched repoIds, symlink escapes, bad .git files, and preserves expiry precedence', async () => {
    const primary = await seedClone(PRIMARY_REMOTE, { 'a.txt': 'a\n' })
    const sibling = await seedClone(SIBLING_REMOTE, { 'b.txt': 'b\n' })
    const outside = tempDir('mikka-outside-')
    writeFileSync(join(outside, 'secret.txt'), 'TOP_SECRET\n')
    writeFileSync(join(outside, '.git'), 'gitdir: /tmp/fake\n')

    const root = tempDir('mikka-fail-closed-')
    const worktrees = new WorktreeManager(root)
    const threadId = randomUUID()
    const primaryWorktree = worktrees.threadWorktree(threadId, PRIMARY_REMOTE)
    const siblingWorktree = worktrees.threadWorktree(threadId, SIBLING_REMOTE)
    mkdirSync(dirname(primaryWorktree), { recursive: true })
    mkdirSync(dirname(siblingWorktree), { recursive: true })
    git(primary.repoPath, 'worktree', 'add', '-q', '-b', `mikka/thread-${threadId}`, primaryWorktree, primary.baseSha)
    git(sibling.repoPath, 'worktree', 'add', '-q', '-b', `mikka/thread-${threadId}`, siblingWorktree, sibling.baseSha)

    const runId = randomUUID()
    const primaryRepoId = randomUUID()
    const siblingRepoId = deriveRepositoryScopeId(primaryRepoId, SIBLING_KEY)
    const deviceId = randomUUID()
    const workspaceId = randomUUID()
    const entry: JournalEntry = {
      assignment: {
        runId, issueId: randomUUID(), threadId, repoId: primaryRepoId, deviceId,
        remoteUrl: PRIMARY_REMOTE, baseBranch: 'main', harness: 'mock', prompt: 'Security checks',
        projectEnvironment: {
          id: randomUUID(), revision: 1, threadScoped: true,
          startupRepositories: [{ key: PRIMARY_KEY, baseBranch: 'main' }, { key: SIBLING_KEY, baseBranch: 'main' }],
        },
      },
      state: 'running', sessionId: null, worktree: primaryWorktree, baseCommit: primary.baseSha,
      lastSeq: 0, error: null, updatedAt: new Date().toISOString(),
    }
    const deps: DaemonRepositoryResolverDeps = {
      worktrees,
      repository: (assignment: RunAssignment) => ({
        path: assignment.remoteUrl === SIBLING_REMOTE ? sibling.repoPath : primary.repoPath,
      }),
    }

    // 1. Non-admitted repositoryKey
    const unapprovedKey = 'v2/github.com/acme/secret'
    const unapprovedId: RunWorktreeIdentity = {
      version: 1, runId, repoId: deriveRepositoryScopeId(primaryRepoId, unapprovedKey), deviceId, workspaceId,
      ownerId: 'owner-1', repositoryKey: unapprovedKey, bindingId: digest('unapproved'),
    }
    expect((await readWorkspaceReceipt(makeCommand(unapprovedId, { kind: 'tree', path: '' }), entry, { repositories: deps })).result)
      .toEqual({ ok: false, code: 'workspace_checkout_unavailable' })

    // 2. Mismatched (repoId, repositoryKey)
    const swappedId: RunWorktreeIdentity = {
      version: 1, runId, repoId: primaryRepoId, deviceId, workspaceId,
      ownerId: 'owner-1', repositoryKey: SIBLING_KEY, bindingId: digest('swapped'),
    }
    expect((await readWorkspaceReceipt(makeCommand(swappedId, { kind: 'tree', path: '' }), entry, { repositories: deps })).result)
      .toEqual({ ok: false, code: 'workspace_checkout_unavailable' })

    // 3. Expired command returns workspace_request_expired before repo lookup
    expect((await readWorkspaceReceipt(makeCommand(unapprovedId, { kind: 'tree', path: '' }, -1000), entry, { repositories: deps })).result)
      .toEqual({ ok: false, code: 'workspace_request_expired' })

    const siblingIdentity: RunWorktreeIdentity = {
      version: 1, runId, repoId: siblingRepoId, deviceId, workspaceId,
      ownerId: 'owner-1', repositoryKey: SIBLING_KEY, bindingId: digest('sibling-sec'),
    }

    // 4. Symlinked .git file inside sibling worktree is rejected
    const realGitFile = join(siblingWorktree, '.git')
    const movedGitFile = join(outside, 'moved-git')
    renameSync(realGitFile, movedGitFile)
    symlinkSync(movedGitFile, realGitFile)
    expect((await readWorkspaceReceipt(makeCommand(siblingIdentity, { kind: 'file', path: 'b.txt' }), entry, { repositories: deps })).result)
      .toEqual({ ok: false, code: 'workspace_checkout_unavailable' })
    rmSync(realGitFile)
    renameSync(movedGitFile, realGitFile)

    // 5. Symlinked sibling worktree directory pointing outside threadRoot is rejected across linux/posix/win32
    rmSync(siblingWorktree, { recursive: true, force: true })
    symlinkSync(outside, siblingWorktree)
    for (const [strategy, platform] of [['linux', 'linux'], ['posix', 'darwin'], ['win32', 'win32']] as const) {
      const receipt = await readWorkspaceReceipt(
        makeCommand(siblingIdentity, { kind: 'file', path: 'secret.txt' }),
        entry,
        { repositories: deps, strategy, platform },
      )
      expect(receipt.result).toEqual({ ok: false, code: 'workspace_checkout_unavailable' })
    }
  })

  it('rejects unsafe sibling baseBranch ref names before git merge-base and falls back to origin/HEAD', async () => {
    const head = 'b'.repeat(40)
    const originHead = 'a'.repeat(40)
    const signal = new AbortController().signal
    const unsafeBranches = ['main\x01', 'main\x7f', 'main@{0}', '-leading-dash', 'trailing.', 'trailing/', 'a..b', 'refs/.hidden', 'main.lock', 'a//b']
    for (const badBranch of unsafeBranches) {
      const triedRefs: string[] = []
      const resolved = await resolveTargetBaseSha(
        async args => {
          triedRefs.push(args[2]!)
          return Buffer.from(args[2] === 'refs/remotes/origin/HEAD' ? `${originHead}\n` : '')
        },
        { baseCommit: null, baseBranch: badBranch, isPrimary: false },
        head,
        signal,
      )
      expect(triedRefs).toEqual(['refs/remotes/origin/HEAD'])
      expect(resolved).toBe(originHead)
    }

    const safeTried: string[] = []
    const safeResolved = await resolveTargetBaseSha(
      async args => {
        safeTried.push(args[2]!)
        return Buffer.from(`${originHead}\n`)
      },
      { baseCommit: null, baseBranch: 'release/v1.2', isPrimary: false },
      head,
      signal,
    )
    expect(safeTried).toEqual(['refs/remotes/origin/release/v1.2'])
    expect(safeResolved).toBe(originHead)
  })
})

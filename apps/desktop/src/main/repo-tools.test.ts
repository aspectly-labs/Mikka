import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import test from 'node:test'

import { inspectRepo, openRepoEditor, openRepoTerminal, repoEditors, revealRepo } from './repo-tools'

async function fixtureRepo(): Promise<{ root: string; clean: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), 'mikka-repo-tools-'))
  execFileSync('git', ['init', root], { stdio: 'ignore' })
  execFileSync('git', ['-C', root, 'remote', 'add', 'origin', 'https://user:secret@example.com/owner/repo.git'])
  await mkdir(join(root, 'nested'), { recursive: true })
  return { root, clean: () => rm(root, { recursive: true, force: true }) }
}

test('inspectRepo resolves a subfolder to the real worktree and strips remote credentials', async () => {
  const { root, clean } = await fixtureRepo()
  try {
    const result = await inspectRepo(join(root, 'nested'))
    assert.equal(result.status, 'ok')
    if (result.status !== 'ok') return
    assert.equal(result.repo.path, root)
    assert.equal(result.repo.remoteUrl, 'https://example.com/owner/repo.git')
  } finally { await clean() }
})

test('inspectRepo rejects renderer-controlled invalid paths and non-repositories', async () => {
  assert.deepEqual(await inspectRepo('relative/path'), { status: 'invalid_path' })
  assert.deepEqual(await inspectRepo(`/tmp/no-such-${Date.now()}`), { status: 'invalid_path' })
  const file = join(await mkdtemp(join(tmpdir(), 'mikka-repo-file-')), 'file.txt')
  await writeFile(file, 'x')
  assert.deepEqual(await inspectRepo(file), { status: 'not_a_repo' })
})

test('revealRepo opens the worktree root rather than a renderer-supplied child path', async () => {
  const { root, clean } = await fixtureRepo()
  const shown: string[] = []
  try {
    const result = await revealRepo(join(root, 'nested'), { showItemInFolder: path => shown.push(path) })
    assert.deepEqual(result, { status: 'ok' })
    assert.deepEqual(shown, [root])
  } finally { await clean() }
})

test('repoEditors detects only fixed GUI editor commands on PATH', async () => {
  const bin = await mkdtemp(join(tmpdir(), 'mikka-editor-bin-'))
  const code = join(bin, 'code')
  await writeFile(code, '#!/bin/sh\n')
  await chmod(code, 0o755)
  try {
    const editors = await repoEditors({ platform: 'linux', env: { PATH: bin } })
    assert.deepEqual(editors, [{ id: 'vscode', name: 'Visual Studio Code' }])
  } finally { await rm(bin, { recursive: true, force: true }) }
})

test('openRepoEditor uses the selected fixed launcher with the repository root and no renderer command', async () => {
  const { root, clean } = await fixtureRepo()
  const bin = await mkdtemp(join(tmpdir(), 'mikka-editor-bin-'))
  const code = join(bin, 'code')
  await writeFile(code, '#!/bin/sh\n')
  await chmod(code, 0o755)
  const calls: unknown[] = []
  const spawnLike = (command: string, args: readonly string[], options: object) => {
    calls.push([command, args, options])
    return { unref() { calls.push('unref') } }
  }
  try {
    const result = await openRepoEditor(join(root, 'nested'), 'vscode', { platform: 'linux', env: { PATH: bin }, spawn: spawnLike })
    assert.deepEqual(result, { status: 'ok' })
    assert.deepEqual(calls[0], [code, [root], { detached: true, stdio: 'ignore', windowsHide: true }])
    assert.deepEqual(await openRepoEditor(root, 'missing-editor', { platform: 'linux', env: { PATH: bin }, spawn: spawnLike }), { status: 'unavailable' })
    assert.deepEqual(await openRepoEditor(root, '../code', { platform: 'linux', env: { PATH: bin }, spawn: spawnLike }), { status: 'invalid_input' })
  } finally { await clean(); await rm(bin, { recursive: true, force: true }) }
})

test('openRepoTerminal uses a fixed terminal invocation and reports unavailable terminals', async () => {
  const { root, clean } = await fixtureRepo()
  const bin = await mkdtemp(join(tmpdir(), 'mikka-terminal-bin-'))
  const terminal = join(bin, 'gnome-terminal')
  await writeFile(terminal, '#!/bin/sh\n')
  await chmod(terminal, 0o755)
  const calls: unknown[] = []
  const spawnLike = (command: string, args: readonly string[], options: object) => {
    calls.push([command, args, options])
    return { unref() {} }
  }
  try {
    assert.deepEqual(await openRepoTerminal(root, { platform: 'linux', env: { PATH: bin }, spawn: spawnLike }), { status: 'ok' })
    assert.deepEqual(calls[0], [terminal, [`--working-directory=${root}`], { detached: true, stdio: 'ignore', windowsHide: true }])
    assert.deepEqual(await openRepoTerminal(root, { platform: 'linux', env: { PATH: '' }, spawn: spawnLike }), { status: 'unavailable' })
  } finally { await clean(); await rm(bin, { recursive: true, force: true }) }
})

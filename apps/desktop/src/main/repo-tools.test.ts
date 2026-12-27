import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import test from 'node:test'

import { openRepoEditor, openRepoTerminal, repoEditors, revealRepo } from './repo-tools'

async function fixtureRepo(): Promise<{ root: string; clean: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), 'mikka-repo-tools-'))
  execFileSync('git', ['init', root], { stdio: 'ignore' })
  await mkdir(join(root, 'nested'), { recursive: true })
  return { root, clean: () => rm(root, { recursive: true, force: true }) }
}

function spawnRecording(calls: unknown[], event: 'spawn' | 'error' = 'spawn') {
  return (command: string, args: readonly string[], options: object) => {
    calls.push([command, args, options])
    const listeners: Partial<Record<'spawn' | 'error', () => void>> = {}
    queueMicrotask(() => listeners[event]?.())
    return {
      once(name: 'spawn' | 'error', listener: () => void) { listeners[name] = listener },
      unref() { calls.push('unref') },
    }
  }
}

test('revealRepo opens the worktree root rather than a renderer-supplied child path', async () => {
  const { root, clean } = await fixtureRepo()
  const shown: string[] = []
  try {
    const result = await revealRepo(join(root, 'nested'), { showItemInFolder: path => shown.push(path) })
    assert.deepEqual(result, { status: 'ok' })
    assert.deepEqual(shown, [root])
  } finally { await clean() }
})

test('revealRepo rejects renderer-controlled invalid paths and non-repositories', async () => {
  assert.deepEqual(await revealRepo('relative/path'), { status: 'invalid_path' })
  assert.deepEqual(await revealRepo(`/tmp/no-such-${Date.now()}`), { status: 'invalid_path' })
  const file = join(await mkdtemp(join(tmpdir(), 'mikka-repo-file-')), 'file.txt')
  await writeFile(file, 'x')
  assert.deepEqual(await revealRepo(file), { status: 'not_a_repo' })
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

test('repoEditors includes a supported editor installed only in the Mac user Applications folder', async () => {
  const home = await mkdtemp(join(tmpdir(), 'mikka-mac-home-'))
  await mkdir(join(home, 'Applications', 'Visual Studio Code.app'), { recursive: true })
  try {
    const editors = await repoEditors({ platform: 'darwin', home, env: { PATH: '' } })
    assert.deepEqual(editors, [{ id: 'vscode', name: 'Visual Studio Code' }])
  } finally { await rm(home, { recursive: true, force: true }) }
})

test('openRepoEditor uses the selected fixed launcher with the repository root and no renderer command', async () => {
  const { root, clean } = await fixtureRepo()
  const bin = await mkdtemp(join(tmpdir(), 'mikka-editor-bin-'))
  const code = join(bin, 'code')
  await writeFile(code, '#!/bin/sh\n')
  await chmod(code, 0o755)
  const calls: unknown[] = []
  const spawnLike = spawnRecording(calls)
  try {
    const result = await openRepoEditor(join(root, 'nested'), 'vscode', { platform: 'linux', env: { PATH: bin }, spawn: spawnLike })
    assert.deepEqual(result, { status: 'ok' })
    assert.deepEqual(calls[0], [code, [root], { detached: true, stdio: 'ignore', windowsHide: true }])
    assert.deepEqual(await openRepoEditor(root, 'missing-editor', { platform: 'linux', env: { PATH: bin }, spawn: spawnLike }), { status: 'unavailable' })
    assert.deepEqual(await openRepoEditor(root, '../code', { platform: 'linux', env: { PATH: bin }, spawn: spawnLike }), { status: 'invalid_input' })
  } finally { await clean(); await rm(bin, { recursive: true, force: true }) }
})

test('openRepoEditor reports a launcher spawn error instead of false success', async () => {
  const { root, clean } = await fixtureRepo()
  const bin = await mkdtemp(join(tmpdir(), 'mikka-editor-bin-'))
  const code = join(bin, 'code')
  await writeFile(code, '#!/bin/sh\n')
  await chmod(code, 0o755)
  try {
    const result = await openRepoEditor(root, 'vscode', { platform: 'linux', env: { PATH: bin }, spawn: spawnRecording([], 'error') })
    assert.deepEqual(result, { status: 'failed' })
  } finally { await clean(); await rm(bin, { recursive: true, force: true }) }
})

test('openRepoTerminal uses a fixed terminal invocation and reports unavailable terminals', async () => {
  const { root, clean } = await fixtureRepo()
  const bin = await mkdtemp(join(tmpdir(), 'mikka-terminal-bin-'))
  const terminal = join(bin, 'gnome-terminal')
  await writeFile(terminal, '#!/bin/sh\n')
  await chmod(terminal, 0o755)
  const calls: unknown[] = []
  const spawnLike = spawnRecording(calls)
  try {
    assert.deepEqual(await openRepoTerminal(root, { platform: 'linux', env: { PATH: bin }, spawn: spawnLike }), { status: 'ok' })
    assert.deepEqual(calls[0], [terminal, [`--working-directory=${root}`], { detached: true, stdio: 'ignore', windowsHide: true }])
    assert.deepEqual(await openRepoTerminal(root, { platform: 'linux', env: { PATH: '' }, spawn: spawnLike }), { status: 'unavailable' })
  } finally { await clean(); await rm(bin, { recursive: true, force: true }) }
})

test('openRepoTerminal on Windows uses only a resolved Windows Terminal executable', async () => {
  const { root, clean } = await fixtureRepo()
  const bin = await mkdtemp(join(tmpdir(), 'mikka-windows-terminal-bin-'))
  const terminal = join(bin, 'wt.exe')
  await writeFile(terminal, '')
  await chmod(terminal, 0o755)
  const calls: unknown[] = []
  const spawnLike = spawnRecording(calls)
  try {
    assert.deepEqual(await openRepoTerminal(root, { platform: 'win32', env: { PATH: bin }, spawn: spawnLike }), { status: 'ok' })
    assert.deepEqual(calls[0], [terminal, ['-d', root], { detached: true, stdio: 'ignore', windowsHide: true }])
    assert.deepEqual(await openRepoTerminal(root, { platform: 'win32', env: { PATH: '' }, spawn: spawnLike }), { status: 'unavailable' })
  } finally { await clean(); await rm(bin, { recursive: true, force: true }) }
})

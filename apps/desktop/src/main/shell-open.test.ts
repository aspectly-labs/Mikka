import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createDesktopShellBridge } from './shell-open'

function withTempWorkspace(run: (ctx: { enrolledRepo: string; outsideDir: string; worktreeDir: string }) => Promise<void> | void) {
  const base = mkdtempSync(join(tmpdir(), 'mikka-shell-open-'))
  const enrolledRepo = join(base, 'enrolled-repo')
  const worktreeDir = join(base, 'daemon-worktrees', 'run-1')
  const outsideDir = join(base, 'outside-secret')
  mkdirSync(join(enrolledRepo, 'src'), { recursive: true })
  mkdirSync(worktreeDir, { recursive: true })
  mkdirSync(outsideDir, { recursive: true })
  writeFileSync(join(enrolledRepo, 'src', 'index.ts'), 'export const ok = true\n')
  writeFileSync(join(outsideDir, 'secret.txt'), 'top-secret\n')
  return Promise.resolve()
    .then(() => run({ enrolledRepo, outsideDir, worktreeDir }))
    .finally(() => rmSync(base, { recursive: true, force: true }))
}

test('openInEditor launches allowlisted editor binary detached with validated enrolled path and line', async () => {
  await withTempWorkspace(async ({ enrolledRepo }) => {
    const calls: { file: string; args: readonly string[]; detached: boolean; windowsHide: boolean }[] = []
    const bridge = createDesktopShellBridge({
      allowedRoots: async () => [enrolledRepo],
      reveal: () => {},
      platform: 'linux',
      launch: async (file, args, options) => {
        calls.push({ file, args, detached: options.detached, windowsHide: options.windowsHide })
      },
    })
    const expectedFile = realpathSync(join(enrolledRepo, 'src', 'index.ts'))
    const result = await bridge.openInEditor({
      path: enrolledRepo,
      filePath: 'src/index.ts',
      line: 42,
      editor: 'vscode',
    })
    assert.deepEqual(result, { ok: true })
    assert.deepEqual(calls, [{ file: 'code', args: ['--goto', `${expectedFile}:42`], detached: true, windowsHide: false }])
  })
})

test('openInEditor falls back across platform candidates when first binary is ENOENT and reports editor_not_installed when all missing', async () => {
  await withTempWorkspace(async ({ enrolledRepo }) => {
    const attempted: string[] = []
    const bridge = createDesktopShellBridge({
      allowedRoots: async () => [enrolledRepo],
      reveal: () => {},
      platform: 'darwin',
      launch: async file => {
        attempted.push(file)
        if (file !== 'open') throw Object.assign(new Error('not found'), { code: 'ENOENT' })
      },
    })
    const result = await bridge.openInEditor({ path: enrolledRepo, editor: 'cursor' })
    assert.deepEqual(result, { ok: true })
    assert.deepEqual(attempted, ['/Applications/Cursor.app/Contents/Resources/app/bin/cursor', 'cursor', 'open'])

    const missingBridge = createDesktopShellBridge({
      allowedRoots: async () => [enrolledRepo],
      reveal: () => {},
      platform: 'linux',
      launch: async () => { throw Object.assign(new Error('not found'), { code: 'ENOENT' }) },
    })
    assert.deepEqual(await missingBridge.openInEditor({ path: enrolledRepo, editor: 'zed' }), {
      ok: false,
      code: 'editor_not_installed',
    })
  })
})

test('openInTerminal launches detached visible terminals and resolves parent directory for enrolled files', async () => {
  await withTempWorkspace(async ({ enrolledRepo }) => {
    const calls: { file: string; args: readonly string[]; cwd?: string; detached: boolean; windowsHide: boolean }[] = []
    const bridge = createDesktopShellBridge({
      allowedRoots: async () => [enrolledRepo],
      reveal: () => {},
      platform: 'win32',
      launch: async (file, args, options) => {
        if (file === 'wt.exe') throw Object.assign(new Error('not found'), { code: 'ENOENT' })
        calls.push({ file, args, cwd: options.cwd, detached: options.detached, windowsHide: options.windowsHide })
      },
    })
    const result = await bridge.openInTerminal({ path: enrolledRepo, filePath: 'src/index.ts' })
    assert.deepEqual(result, { ok: true })
    assert.deepEqual(calls, [{
      file: 'cmd.exe',
      args: ['/K'],
      cwd: realpathSync(join(enrolledRepo, 'src')),
      detached: true,
      windowsHide: false,
    }])
  })
})

test('revealPath reveals validated worktree file and rejects non-enrolled paths', async () => {
  await withTempWorkspace(async ({ enrolledRepo, outsideDir, worktreeDir }) => {
    const revealed: string[] = []
    const bridge = createDesktopShellBridge({
      allowedRoots: async () => [enrolledRepo, join(worktreeDir, '..')],
      reveal: target => { revealed.push(target) },
      platform: 'linux',
    })
    assert.deepEqual(await bridge.revealPath({ path: worktreeDir }), { ok: true })
    assert.deepEqual(revealed, [realpathSync(worktreeDir)])

    assert.deepEqual(await bridge.revealPath({ path: outsideDir }), { ok: false, code: 'path_not_allowed' })
    assert.equal(revealed.length, 1)
  })
})

test('security denial: rejects arbitrary paths, traversal, symlink escapes, shell metacharacter editor injection, and invalid inputs', async () => {
  await withTempWorkspace(async ({ enrolledRepo, outsideDir }) => {
    const escapeLink = join(enrolledRepo, 'src', 'escape.txt')
    symlinkSync(join(outsideDir, 'secret.txt'), escapeLink)

    const calls: unknown[] = []
    const bridge = createDesktopShellBridge({
      allowedRoots: async () => [enrolledRepo],
      reveal: target => { calls.push(['reveal', target]) },
      platform: 'linux',
      launch: async (file, args) => { calls.push(['launch', file, args]) },
    })

    assert.deepEqual(await bridge.openInEditor({ path: outsideDir }), { ok: false, code: 'path_not_allowed' })
    assert.deepEqual(await bridge.openInTerminal({ path: '/etc' }), { ok: false, code: 'path_not_allowed' })
    assert.deepEqual(await bridge.openInEditor({ path: enrolledRepo, filePath: '../outside-secret/secret.txt' }), {
      ok: false,
      code: 'path_not_allowed',
    })
    assert.deepEqual(await bridge.openInEditor({ path: enrolledRepo, filePath: '/etc/passwd' }), {
      ok: false,
      code: 'path_not_allowed',
    })
    assert.deepEqual(await bridge.openInEditor({ path: enrolledRepo, filePath: 'src/escape.txt' }), {
      ok: false,
      code: 'path_not_allowed',
    })
    assert.deepEqual(await bridge.openInEditor({ path: escapeLink }), {
      ok: false,
      code: 'path_not_allowed',
    })
    assert.deepEqual(await bridge.openInEditor({ path: enrolledRepo, editor: 'cursor; rm -rf /' }), {
      ok: false,
      code: 'invalid_input',
    })
    assert.deepEqual(await bridge.openInEditor({ path: 'relative/path' }), { ok: false, code: 'invalid_input' })
    assert.deepEqual(await bridge.openInEditor({ path: `${enrolledRepo}\0bad` }), { ok: false, code: 'invalid_input' })
    assert.deepEqual(await bridge.openInEditor({ path: enrolledRepo, filePath: 'src/does-not-exist.ts' }), {
      ok: false,
      code: 'path_not_found',
    })
    assert.deepEqual(calls, [], 'no process or Finder action may run for denied targets')
  })
})

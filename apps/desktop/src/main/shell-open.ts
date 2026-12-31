import { spawn as nodeSpawn } from 'node:child_process'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, resolve, sep } from 'node:path'
import {
  desktopOpenInEditorInput,
  desktopOpenPathInput,
  type DesktopEditor,
  type DesktopShellResult,
} from '@mikka/protocol/bridge'

// oxlint-disable-next-line no-control-regex -- Reject NUL and ASCII control chars in local path inputs.
const CONTROL_CHARS = /[\x00-\x1f\x7f]/

type LaunchProcessFn = (
  file: string,
  args: readonly string[],
  options: { cwd?: string; detached: boolean; stdio: 'ignore'; windowsHide: boolean },
) => Promise<void>

/**
 * Spawns a GUI editor or foreground terminal detached (never shell-interpolated,
 * never killed by an execFile timeout, and visible on Windows). Settles as soon
 * as the OS spawns the binary or rejects immediately on ENOENT/EACCES.
 */
function spawnDetached(
  file: string,
  args: readonly string[],
  options: { cwd?: string; detached: boolean; stdio: 'ignore'; windowsHide: boolean },
): Promise<void> {
  return new Promise((resolveSpawn, rejectSpawn) => {
    const child = nodeSpawn(file, args, options)
    child.once('error', rejectSpawn)
    child.once('spawn', () => {
      child.unref()
      resolveSpawn()
    })
  })
}

type LaunchCandidate = {
  bin: string
  args: (target: string, line?: number) => string[]
  cwd?: (target: string) => string
}

const EDITOR_CANDIDATES: Partial<Record<NodeJS.Platform, Record<DesktopEditor, readonly LaunchCandidate[]>>> & {
  default: Record<DesktopEditor, readonly LaunchCandidate[]>
} = {
  darwin: {
    cursor: [
      { bin: '/Applications/Cursor.app/Contents/Resources/app/bin/cursor', args: (target, line) => (line ? ['--goto', `${target}:${line}`] : [target]) },
      { bin: 'cursor', args: (target, line) => (line ? ['--goto', `${target}:${line}`] : [target]) },
      { bin: 'open', args: target => ['-a', 'Cursor', target] },
    ],
    vscode: [
      { bin: '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code', args: (target, line) => (line ? ['--goto', `${target}:${line}`] : [target]) },
      { bin: 'code', args: (target, line) => (line ? ['--goto', `${target}:${line}`] : [target]) },
      { bin: 'open', args: target => ['-a', 'Visual Studio Code', target] },
    ],
    zed: [
      { bin: '/Applications/Zed.app/Contents/MacOS/cli', args: (target, line) => [line ? `${target}:${line}` : target] },
      { bin: 'zed', args: (target, line) => [line ? `${target}:${line}` : target] },
      { bin: 'open', args: target => ['-a', 'Zed', target] },
    ],
    windsurf: [
      { bin: '/Applications/Windsurf.app/Contents/Resources/app/bin/windsurf', args: (target, line) => (line ? ['--goto', `${target}:${line}`] : [target]) },
      { bin: 'windsurf', args: (target, line) => (line ? ['--goto', `${target}:${line}`] : [target]) },
      { bin: 'open', args: target => ['-a', 'Windsurf', target] },
    ],
  },
  linux: {
    cursor: [{ bin: 'cursor', args: (target, line) => (line ? ['--goto', `${target}:${line}`] : [target]) }],
    vscode: [{ bin: 'code', args: (target, line) => (line ? ['--goto', `${target}:${line}`] : [target]) }],
    zed: [{ bin: 'zed', args: (target, line) => [line ? `${target}:${line}` : target] }],
    windsurf: [{ bin: 'windsurf', args: (target, line) => (line ? ['--goto', `${target}:${line}`] : [target]) }],
  },
  win32: {
    cursor: [{ bin: 'cursor.exe', args: (target, line) => (line ? ['--goto', `${target}:${line}`] : [target]) }],
    vscode: [{ bin: 'code.exe', args: (target, line) => (line ? ['--goto', `${target}:${line}`] : [target]) }],
    zed: [{ bin: 'zed.exe', args: (target, line) => [line ? `${target}:${line}` : target] }],
    windsurf: [{ bin: 'windsurf.exe', args: (target, line) => (line ? ['--goto', `${target}:${line}`] : [target]) }],
  },
  default: {
    cursor: [{ bin: 'cursor', args: (target, line) => (line ? ['--goto', `${target}:${line}`] : [target]) }],
    vscode: [{ bin: 'code', args: (target, line) => (line ? ['--goto', `${target}:${line}`] : [target]) }],
    zed: [{ bin: 'zed', args: (target, line) => [line ? `${target}:${line}` : target] }],
    windsurf: [{ bin: 'windsurf', args: (target, line) => (line ? ['--goto', `${target}:${line}`] : [target]) }],
  },
}

const TERMINAL_CANDIDATES: Record<'darwin' | 'linux' | 'win32', readonly LaunchCandidate[]> = {
  darwin: [{ bin: 'open', args: dir => ['-a', 'Terminal', dir] }],
  linux: [
    { bin: 'x-terminal-emulator', args: dir => [`--working-directory=${dir}`] },
    { bin: 'gnome-terminal', args: dir => [`--working-directory=${dir}`] },
    { bin: 'konsole', args: dir => ['--workdir', dir] },
    { bin: 'alacritty', args: dir => ['--working-directory', dir] },
    { bin: 'kitty', args: dir => ['--directory', dir] },
    { bin: 'wezterm', args: dir => ['start', '--cwd', dir] },
  ],
  win32: [
    { bin: 'wt.exe', args: dir => ['-d', dir] },
    { bin: 'cmd.exe', args: () => ['/K'], cwd: dir => dir },
  ],
}

function isInsideRoot(root: string, target: string): boolean {
  if (target === root) return true
  const prefix = root.endsWith(sep) ? root : root + sep
  return target.startsWith(prefix)
}

function isSafeRelativeFilePath(filePath: string): boolean {
  if (!filePath || isAbsolute(filePath) || CONTROL_CHARS.test(filePath) || filePath.includes('\\')) return false
  return !filePath.split('/').some(part => part === '' || part === '.' || part === '..')
}

function resolveRealRoots(roots: readonly string[]): string[] {
  const resolved: string[] = []
  for (const root of roots) {
    if (!root || !isAbsolute(root) || CONTROL_CHARS.test(root) || !existsSync(root)) continue
    try {
      const real = realpathSync(root)
      if (!resolved.includes(real)) resolved.push(real)
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code
      console.warn('Skipping unreadable enrolled root', typeof code === 'string' ? code : 'unknown')
    }
  }
  return resolved
}

type ResolvedLocalTarget =
  | { ok: true; realPath: string; isFile: boolean }
  | { ok: false; code: 'invalid_input' | 'path_not_allowed' | 'path_not_found' }

/**
 * Resolves a renderer-supplied repo/worktree path + optional relative filePath and verifies
 * that its canonical `realpath` stays strictly inside an enrolled local repository root or
 * active daemon worktree root. Rejects traversal, symlink escapes, special files, and non-enrolled paths.
 */
function resolveAllowedLocalPath(
  input: { path: string; filePath?: string },
  allowedRoots: readonly string[],
): ResolvedLocalTarget {
  if (!isAbsolute(input.path) || CONTROL_CHARS.test(input.path)) {
    return { ok: false, code: 'invalid_input' }
  }
  if (input.filePath !== undefined && !isSafeRelativeFilePath(input.filePath)) {
    return { ok: false, code: 'path_not_allowed' }
  }
  const roots = resolveRealRoots(allowedRoots)
  if (!roots.length) return { ok: false, code: 'path_not_allowed' }

  let realBase: string
  try {
    realBase = realpathSync(input.path)
  } catch {
    return { ok: false, code: 'path_not_found' }
  }
  if (!roots.some(root => isInsideRoot(root, realBase))) {
    return { ok: false, code: 'path_not_allowed' }
  }

  const candidate = input.filePath ? resolve(realBase, input.filePath) : realBase
  if (!isInsideRoot(realBase, candidate)) {
    return { ok: false, code: 'path_not_allowed' }
  }

  let realTarget: string
  let isFile: boolean
  let isDirectory: boolean
  try {
    realTarget = realpathSync(candidate)
    const stat = statSync(realTarget)
    isFile = stat.isFile()
    isDirectory = stat.isDirectory()
  } catch {
    return { ok: false, code: 'path_not_found' }
  }
  if (!isFile && !isDirectory) {
    return { ok: false, code: 'path_not_allowed' }
  }
  if (!isInsideRoot(realBase, realTarget) || !roots.some(root => isInsideRoot(root, realTarget))) {
    return { ok: false, code: 'path_not_allowed' }
  }
  return { ok: true, realPath: realTarget, isFile }
}

function isMissingBinary(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  return code === 'ENOENT' || code === 'EACCES'
}

async function runFirstCandidate(
  launch: LaunchProcessFn,
  candidates: readonly LaunchCandidate[],
  target: string,
  line: number | undefined,
  missingCode: 'editor_not_installed' | 'terminal_not_available',
): Promise<DesktopShellResult> {
  let sawMissing = false
  for (const candidate of candidates) {
    try {
      await launch(candidate.bin, candidate.args(target, line), {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
        ...(candidate.cwd ? { cwd: candidate.cwd(target) } : {}),
      })
      return { ok: true }
    } catch (error) {
      if (isMissingBinary(error)) {
        sawMissing = true
        continue
      }
      return { ok: false, code: 'launch_failed' }
    }
  }
  return { ok: false, code: sawMissing ? missingCode : 'launch_failed' }
}

export interface DesktopShellBridgeOptions {
  allowedRoots: () => Promise<readonly string[]>
  reveal: (path: string) => void | Promise<void>
  launch?: LaunchProcessFn
  platform?: NodeJS.Platform
}

export function createDesktopShellBridge(options: DesktopShellBridgeOptions) {
  const launch = options.launch ?? spawnDetached
  const platform = options.platform ?? process.platform

  return {
    async openInEditor(raw: unknown): Promise<DesktopShellResult> {
      const parsed = desktopOpenInEditorInput.safeParse(raw)
      if (!parsed.success) return { ok: false, code: 'invalid_input' }
      const target = resolveAllowedLocalPath(parsed.data, await options.allowedRoots())
      if (!target.ok) return target
      const table = EDITOR_CANDIDATES[platform] ?? EDITOR_CANDIDATES.default
      return runFirstCandidate(launch, table[parsed.data.editor], target.realPath, parsed.data.line, 'editor_not_installed')
    },

    async openInTerminal(raw: unknown): Promise<DesktopShellResult> {
      const parsed = desktopOpenPathInput.safeParse(raw)
      if (!parsed.success) return { ok: false, code: 'invalid_input' }
      const target = resolveAllowedLocalPath(parsed.data, await options.allowedRoots())
      if (!target.ok) return target
      const directory = target.isFile ? dirname(target.realPath) : target.realPath
      const key = platform === 'darwin' || platform === 'win32' ? platform : 'linux'
      return runFirstCandidate(launch, TERMINAL_CANDIDATES[key], directory, undefined, 'terminal_not_available')
    },

    async revealPath(raw: unknown): Promise<DesktopShellResult> {
      const parsed = desktopOpenPathInput.safeParse(raw)
      if (!parsed.success) return { ok: false, code: 'invalid_input' }
      const target = resolveAllowedLocalPath(parsed.data, await options.allowedRoots())
      if (!target.ok) return target
      try {
        await options.reveal(target.realPath)
        return { ok: true }
      } catch {
        return { ok: false, code: 'launch_failed' }
      }
    },
  }
}

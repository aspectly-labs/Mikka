// Local repository actions for the desktop shell. The renderer supplies only
// a path and, for an editor, one id from `repoEditors`; every executable and
// argument shape is fixed here. Paths are resolved to the real git worktree
// top level before anything opens.

import { execFile, spawn, type SpawnOptions } from 'node:child_process'
import { access, realpath, stat } from 'node:fs/promises'
import { constants, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, isAbsolute, join, sep } from 'node:path'
import { promisify } from 'node:util'
import type { RepoActionResult, RepoEditor, RepoInspectionResult } from '@mikka/protocol/bridge'

const exec = promisify(execFile)
const gitOptions = { timeout: 10_000, maxBuffer: 8192, windowsHide: true }
const MAX_PATH = 4_000

type Platform = NodeJS.Platform
type SpawnLike = (command: string, args: readonly string[], options: SpawnOptions) => { unref(): void }

export interface RepoToolDeps {
  platform?: Platform
  env?: NodeJS.ProcessEnv
  spawn?: SpawnLike
  showItemInFolder?: (path: string) => void
  home?: string
}

function validPathInput(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_PATH
    && isAbsolute(value)
    // oxlint-disable-next-line no-control-regex -- Local paths may not carry terminal control bytes.
    && !/[\x00-\x1f\x7f]/.test(value)
}

async function git(cwd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await exec('git', ['-C', cwd, ...args], {
      ...gitOptions,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    })
    return stdout.trim() || null
  } catch { return null }
}

async function repositoryRoot(value: unknown): Promise<{ root: string } | { error: 'invalid_path' | 'not_a_repo' }> {
  if (!validPathInput(value)) return { error: 'invalid_path' }
  let actual: string
  try {
    const info = await stat(value)
    if (!info.isDirectory()) return { error: 'not_a_repo' }
    actual = await realpath(value)
  } catch { return { error: 'invalid_path' } }
  const top = await git(actual, ['rev-parse', '--show-toplevel'])
  if (!top || !isAbsolute(top)) return { error: 'not_a_repo' }
  try {
    const root = await realpath(top)
    if (actual !== root && !actual.startsWith(`${root}${sep}`)) return { error: 'not_a_repo' }
    return { root }
  } catch { return { error: 'not_a_repo' } }
}

async function remoteUrl(root: string): Promise<string | null> {
  let remote = await git(root, ['remote', 'get-url', 'origin'])
  if (!remote) {
    const first = (await git(root, ['remote']))?.split('\n')[0]
    if (first && first !== 'origin') remote = await git(root, ['remote', 'get-url', '--', first])
  }
  if (remote && /^[a-z][a-z0-9+.-]*:\/\//i.test(remote)) {
    try {
      const url = new URL(remote)
      url.username = ''; url.password = ''; url.search = ''; url.hash = ''
      remote = url.href
    } catch { remote = null }
  }
  return remote
}

export async function inspectRepo(path: unknown): Promise<RepoInspectionResult> {
  const resolved = await repositoryRoot(path)
  if ('error' in resolved) return { status: resolved.error }
  return {
    status: 'ok',
    repo: { path: resolved.root, name: basename(resolved.root), remoteUrl: await remoteUrl(resolved.root) },
  }
}

export async function revealRepo(path: unknown, deps: RepoToolDeps = {}): Promise<RepoActionResult> {
  const resolved = await repositoryRoot(path)
  if ('error' in resolved) return { status: resolved.error }
  try {
    const show = deps.showItemInFolder ?? (await import('electron')).shell.showItemInFolder
    show(resolved.root)
    return { status: 'ok' }
  } catch { return { status: 'failed' } }
}

interface EditorDefinition {
  id: string
  name: string
  commands?: readonly string[]
  macApps?: readonly string[]
  windowsExeNames?: readonly string[]
}

const EDITORS: readonly EditorDefinition[] = [
  { id: 'vscode', name: 'Visual Studio Code', commands: ['code'], macApps: ['Visual Studio Code.app'], windowsExeNames: ['Code.exe'] },
  { id: 'cursor', name: 'Cursor', commands: ['cursor'], macApps: ['Cursor.app'], windowsExeNames: ['Cursor.exe'] },
  { id: 'windsurf', name: 'Windsurf', commands: ['windsurf'], macApps: ['Windsurf.app'], windowsExeNames: ['Windsurf.exe'] },
  { id: 'zed', name: 'Zed', commands: ['zed'], macApps: ['Zed.app'] },
  { id: 'sublime', name: 'Sublime Text', commands: ['subl'], macApps: ['Sublime Text.app'], windowsExeNames: ['sublime_text.exe'] },
]

async function executable(file: string): Promise<boolean> {
  try { await access(file, constants.X_OK); return true } catch { return false }
}

async function pathExecutables(names: readonly string[] | undefined, env: NodeJS.ProcessEnv, platform: Platform = process.platform): Promise<string[]> {
  if (!names?.length) return []
  const extensions = platform === 'win32' ? (env.PATHEXT ?? '.exe;.cmd;.bat').split(';').map(item => item.toLowerCase()) : ['']
  const found: string[] = []
  for (const directory of (env.PATH ?? '').split(delimiter).filter(Boolean)) {
    for (const name of names) {
      for (const extension of extensions) {
        const file = join(directory, platform === 'win32' && extension && !name.toLowerCase().endsWith(extension) ? `${name}${extension}` : name)
        if (await executable(file)) found.push(file)
      }
    }
  }
  return found
}

function windowsEditorPaths(names: readonly string[] | undefined, env: NodeJS.ProcessEnv): string[] {
  if (!names?.length) return []
  const roots = [env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Programs') : null, env['ProgramFiles'], env['ProgramFiles(x86)']].filter((value): value is string => Boolean(value))
  const vendors = ['Microsoft VS Code', 'Cursor', 'Windsurf', 'Sublime Text']
  const files: string[] = []
  for (const root of roots) for (const vendor of vendors) for (const name of names) {
    const file = join(root, vendor, name)
    if (existsSync(file)) files.push(file)
  }
  return files
}

/** GUI editors whose fixed launcher can open a folder without a shell command. */
interface RepoEditorLauncher extends RepoEditor { launcher: string }

async function repoEditorLaunchers(deps: RepoToolDeps = {}): Promise<RepoEditorLauncher[]> {
  const currentPlatform = deps.platform ?? process.platform
  const env = deps.env ?? process.env
  const home = deps.home ?? homedir()
  const editors: RepoEditorLauncher[] = []
  for (const definition of EDITORS) {
    if (currentPlatform === 'darwin') {
      for (const app of definition.macApps ?? []) {
        const path = join('/Applications', app)
        if (existsSync(path)) editors.push({ id: definition.id, name: definition.name, launcher: path })
      }
      continue
    }
    if (currentPlatform === 'win32') {
      const [launcher] = windowsEditorPaths(definition.windowsExeNames, env)
      if (launcher) editors.push({ id: definition.id, name: definition.name, launcher })
      continue
    }
    const [launcher] = await pathExecutables(definition.commands, { ...env, HOME: env.HOME ?? home }, currentPlatform)
    if (launcher) editors.push({ id: definition.id, name: definition.name, launcher })
  }
  return editors
}

/** GUI editors main can open with a fixed launcher; launcher paths stay in main. */
export async function repoEditors(deps: RepoToolDeps = {}): Promise<RepoEditor[]> {
  return (await repoEditorLaunchers(deps)).map(({ id, name }) => ({ id, name }))
}

function openProcess(spawnLike: SpawnLike, command: string, args: readonly string[], options: SpawnOptions): boolean {
  try {
    spawnLike(command, args, { ...options, detached: true, stdio: 'ignore', windowsHide: true }).unref()
    return true
  } catch { return false }
}

export async function openRepoEditor(path: unknown, editorId: unknown, deps: RepoToolDeps = {}): Promise<RepoActionResult> {
  if (typeof editorId !== 'string' || !/^[a-z][a-z0-9-]{0,40}$/.test(editorId)) return { status: 'invalid_input' }
  const resolved = await repositoryRoot(path)
  if ('error' in resolved) return { status: resolved.error }
  const editor = (await repoEditorLaunchers(deps)).find(item => item.id === editorId)
  if (!editor) return { status: 'unavailable' }
  const spawnLike = deps.spawn ?? spawn
  const currentPlatform = deps.platform ?? process.platform
  const opened = currentPlatform === 'darwin'
    ? openProcess(spawnLike, 'open', ['-a', editor.launcher, resolved.root], {})
    : openProcess(spawnLike, editor.launcher, [resolved.root], {})
  return { status: opened ? 'ok' : 'failed' }
}

async function terminalCommand(root: string, platform: Platform, env: NodeJS.ProcessEnv): Promise<{ command: string; args: readonly string[]; cwd?: string } | null> {
  if (platform === 'darwin') return { command: 'open', args: ['-a', 'Terminal', root] }
  if (platform === 'win32') return { command: 'cmd.exe', args: ['/c', 'start', '', '/D', root] }
  const candidates: readonly { command: string; args: (path: string) => readonly string[]; cwd?: boolean }[] = [
    { command: 'gnome-terminal', args: path => [`--working-directory=${path}`] },
    { command: 'kgx', args: path => [`--working-directory=${path}`] },
    { command: 'konsole', args: path => ['--workdir', path] },
    { command: 'alacritty', args: path => ['--working-directory', path] },
    { command: 'kitty', args: path => ['--directory', path] },
    { command: 'xterm', args: () => [], cwd: true },
  ]
  for (const candidate of candidates) {
    const [launcher] = await pathExecutables([candidate.command], env, platform)
    if (launcher) return { command: launcher, args: candidate.args(root), ...(candidate.cwd ? { cwd: root } : {}) }
  }
  return null
}

export async function openRepoTerminal(path: unknown, deps: RepoToolDeps = {}): Promise<RepoActionResult> {
  const resolved = await repositoryRoot(path)
  if ('error' in resolved) return { status: resolved.error }
  const currentPlatform = deps.platform ?? process.platform
  const target = await terminalCommand(resolved.root, currentPlatform, deps.env ?? process.env)
  if (!target) return { status: 'unavailable' }
  const opened = openProcess(deps.spawn ?? spawn, target.command, target.args, target.cwd ? { cwd: target.cwd } : {})
  return { status: opened ? 'ok' : 'failed' }
}

// Mirrors a run's shared Drive folders to `~/.mikka/drive/<scope>/<scopeId>/`
// (decision 2026-11-19-2200 §4). It is a client of the run's existing MCP
// endpoint and bearer, like the run mailbox: the server decides which folders
// the run may read or write, and every write is Drive's compare-and-swap.
// Pull before the agent starts; push after a checkpoint and at the end. A
// write that loses to a newer remote version never overwrites it: the local
// version is kept beside it as `<name>.conflict-<run><ext>`.
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, extname, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import type { RunAssignment } from '@mikka/protocol'
import { trustedServerEndpoint } from './trusted-endpoint'

const READ_LIMIT = 1024 * 1024
const WRITE_LIMIT = 4 * 1024 * 1024
const MAX_FILES = 2000
const STATE_DIR = '.state'

const scopeSchema = z.object({ scope: z.enum(['bot', 'thread', 'environment', 'workspace']), scopeId: z.uuid(), write: z.boolean() }).strict()
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/)
const receiptSchema = z.object({ volumeId: z.string().min(1), headDigest: digestSchema })
const listingSchema = z.object({
  volumes: z.array(z.object({ id: z.string().min(1), headDigest: digestSchema, entryCount: z.number().int().nonnegative() })),
  volume: z.object({ id: z.string().min(1), headDigest: digestSchema, entries: z.array(z.object({ path: z.string(), sizeBytes: z.number().int().nonnegative(), sha256: digestSchema })) }).nullable(),
}).passthrough()
const stateSchema = z.object({ volumeId: z.string().min(1).nullable(), headDigest: digestSchema.nullable(), files: z.record(z.string(), digestSchema) }).strict()
type DriveSyncScope = z.infer<typeof scopeSchema>
type ScopeState = z.infer<typeof stateSchema>

export interface RunDrive {
  /** The local folders, for the agent's brief. */
  folders: readonly { scope: string; path: string; write: boolean }[]
  /** False means some files were not synchronized; a worktree checkpoint is a separate receipt. */
  pull(): Promise<boolean>
  push(): Promise<boolean>
}

export type DriveCall = (name: string, args: Record<string, unknown>) => Promise<{ isError: boolean; value: Record<string, unknown> }>

const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')

/** A Drive path inside its folder, or null: never `..`, absolute or a separator escape. */
export function localDrivePath(folder: string, path: string): string | null {
  if (!path || path.startsWith('/') || path.includes('\\') || path.split('/').some(part => !part || part === '.' || part === '..')) return null
  const target = resolve(folder, ...path.split('/'))
  return target.startsWith(resolve(folder) + sep) ? target : null
}

/** `notes/plan.md` → `notes/plan.conflict-1a2b3c4d.md` */
export function conflictPath(path: string, runId: string): string {
  const ext = extname(path)
  return `${ext ? path.slice(0, -ext.length) : path}.conflict-${runId.slice(0, 8)}${ext}`
}

async function walk(folder: string): Promise<string[]> {
  const found: string[] = []
  if (!(await lstat(folder)).isDirectory()) throw new Error('drive folder unavailable')
  const visit = async (dir: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (found.length >= MAX_FILES) throw new Error('drive scan incomplete')
      const full = join(dir, entry.name)
      // Links are never followed or uploaded: they could name files outside the folder.
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) await visit(full)
      else if (entry.isFile()) found.push(relative(folder, full).split(sep).join('/'))
    }
  }
  await visit(folder)
  return found
}

// A non-regular file (including a link in any parent) is not a missing file.
async function localHash(folder: string, path: string): Promise<string | null | undefined> {
  let current = folder
  try {
    for (const part of path.split('/')) {
      if (!(await lstat(current)).isDirectory()) return undefined
      current = join(current, part)
    }
    const info = await lstat(current)
    if (!info.isFile() || info.size > WRITE_LIMIT) return undefined
    return sha(await readFile(current))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

/** The pure sync engine; `call` is the run's MCP tool call. */
export function createDriveMirror(options: { root: string; runId: string; scopes: readonly DriveSyncScope[]; call: DriveCall; warn?: (message: string, detail?: unknown) => void }): RunDrive {
  const { root, runId, call } = options
  const warn = options.warn ?? (() => {})
  // A persisted baseline is not evidence that this run can still read a scope.
  const prepared = new Map<string, { state: ScopeState; complete: boolean }>()
  const folderOf = (scope: DriveSyncScope) => join(root, scope.scope, scope.scopeId)
  const stateFile = (scope: DriveSyncScope) => join(root, STATE_DIR, `${scope.scope}-${scope.scopeId}.json`)
  const target = (scope: DriveSyncScope) => ({ scope: scope.scope, scopeId: scope.scopeId })
  const readState = async (scope: DriveSyncScope): Promise<ScopeState> => {
    try { return stateSchema.parse(JSON.parse(await readFile(stateFile(scope), 'utf8'))) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      return { volumeId: null, headDigest: null, files: {} }
    }
  }
  const saveState = async (scope: DriveSyncScope, state: ScopeState) => {
    await mkdir(join(root, STATE_DIR), { recursive: true, mode: 0o700 })
    const staged = stateFile(scope) + '.' + randomUUID()
    await writeFile(staged, JSON.stringify(state), { mode: 0o600 })
    await rename(staged, stateFile(scope))
  }
  const list = async (scope: DriveSyncScope, volumeId?: string | null) => {
    const result = await call('drive_list', { ...target(scope), ...(volumeId ? { volumeId } : {}) })
    if (result.isError) throw new Error(`drive_list ${String(result.value.error ?? 'failed')}`)
    const { volume, volumes } = listingSchema.parse(result.value)
    if (volumeId && volume?.id !== volumeId) throw new Error('drive scope changed')
    if (volume) {
      // drive_list caps entries. Its same-head summary proves whether this is the whole manifest.
      const summary = volumes.find(row => row.id === volume.id && row.headDigest === volume.headDigest)
      if (!summary || summary.entryCount !== volume.entries.length) throw new Error('drive listing incomplete')
    } else if (volumes.length) throw new Error('drive listing incomplete')
    return volume
  }
  const download = async (scope: DriveSyncScope, volumeId: string, path: string, file: string, expected: string) => {
    const result = await call('drive_read', { ...target(scope), volumeId, path, encoding: 'base64' })
    if (result.isError || typeof result.value.content !== 'string') throw new Error(`drive_read ${String(result.value.error ?? 'failed')}`)
    const bytes = Buffer.from(result.value.content, 'base64')
    if (sha(bytes) !== expected) throw new Error('drive_read digest mismatch')
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, bytes)
  }

  async function pullScope(scope: DriveSyncScope, delivered = new Map<string, string>()) {
    const folder = folderOf(scope)
    const previous = prepared.get(folder)?.state ?? await readState(scope)
    prepared.delete(folder)
    await mkdir(folder, { recursive: true, mode: 0o700 })
    const volume = await list(scope, previous.volumeId)
    const state: ScopeState = { volumeId: volume?.id ?? null, headDigest: volume?.headDigest ?? null, files: { ...previous.files } }
    const remote = new Set<string>()
    let complete = true
    for (const entry of volume?.entries ?? []) {
      remote.add(entry.path)
      const file = localDrivePath(folder, entry.path)
      if (!file || entry.sizeBytes > READ_LIMIT) {
        if (Object.hasOwn(previous.files, entry.path)) complete = false
        continue
      }
      const local = await localHash(folder, entry.path)
      // Preserve unsent local edits (including a conflict copy the server refused).
      if (local === undefined || (local !== null && local !== entry.sha256 &&
        local !== previous.files[entry.path] && local !== delivered.get(entry.path))) { complete = false; continue }
      if (local !== entry.sha256) await download(scope, volume!.id, entry.path, file, entry.sha256)
      state.files[entry.path] = entry.sha256
    }
    // Only a complete same-volume manifest can retire a clean local copy.
    for (const [path, synced] of Object.entries(previous.files)) {
      if (remote.has(path)) continue
      const file = localDrivePath(folder, path)
      if (!file) { complete = false; continue }
      const local = await localHash(folder, path)
      if (local !== null && (local === undefined || (local !== synced && local !== delivered.get(path)))) { complete = false; continue }
      if (local !== null) await rm(file, { force: true })
      delete state.files[path]
    }
    await saveState(scope, state)
    prepared.set(folder, { state, complete })
    return complete
  }

  async function pushScope(scope: DriveSyncScope) {
    if (!scope.write) return true
    const folder = folderOf(scope)
    const pulled = prepared.get(folder)
    if (!pulled) return false
    const state = { ...pulled.state, files: { ...pulled.state.files } }
    const observed = new Set<string>()
    const changes = new Map<string, Buffer>()
    let complete = true
    for (const path of await walk(folder)) {
      const file = localDrivePath(folder, path)
      if (!file) { complete = false; continue }
      const info = await lstat(file)
      if (!info.isFile() || info.size > WRITE_LIMIT) { complete = false; continue }
      const bytes = await readFile(file)
      observed.add(path)
      if (state.files[path] !== sha(bytes)) changes.set(path, bytes)
    }
    // An unlink, dismount, scan limit, unreadable or unsupported entry does not authorize deletion.
    // Explicit deletes use the existing scoped drive_write tool, with expectedDigest and mutationId.
    if (Object.keys(state.files).some(path => !observed.has(path))) complete = false
    if (!changes.size) return complete && pulled.complete

    const snapshot = async () => {
      const volume = await list(scope, state.volumeId)
      return { volumeId: volume?.id ?? null, head: volume?.headDigest ?? '0'.repeat(64),
        files: new Map(volume?.entries.map(entry => [entry.path, entry.sha256])) }
    }
    let remote = await snapshot()
    state.volumeId = remote.volumeId
    state.headDigest = remote.head
    // This writer accepts bytes only. A checkpoint cannot construct a deletion request.
    const put = async (path: string, bytes: Buffer, expected: string | undefined): Promise<boolean> => {
      const digest = sha(bytes)
      for (let attempt = 0; attempt < 3; attempt++) {
        if (remote.files.get(path) === digest) return true
        if (remote.files.get(path) !== expected) return false
        const fingerprint = sha(`${path}\0${remote.head}\0${digest}`).slice(0, 32)
        const result = await call('drive_write', { ...target(scope), ...(remote.volumeId ? { volumeId: remote.volumeId } : {}),
          path, content: bytes.toString('base64'), encoding: 'base64', expectedDigest: remote.head, mutationId: `sync:${runId}:${fingerprint}` })
        if (!result.isError) {
          const receipt = receiptSchema.parse(result.value)
          if (remote.volumeId !== null && receipt.volumeId !== remote.volumeId) throw new Error('drive receipt volume mismatch')
          remote.volumeId = receipt.volumeId
          remote.head = receipt.headDigest
          remote.files.set(path, digest)
          state.volumeId = remote.volumeId
          state.headDigest = remote.head
          return true
        }
        if (result.value.error !== 'interop_drive_conflict') throw new Error(`drive_write ${String(result.value.error ?? 'failed')}`)
        // Check the path, not just the new volume head, before retrying ANY remaining put.
        remote = await snapshot()
      }
      return false
    }
    const delivered = new Map<string, string>()
    let refused = false
    for (const [path, bytes] of changes) {
      const digest = sha(bytes)
      if (await put(path, bytes, state.files[path])) { state.files[path] = digest; continue }
      const copy = conflictPath(path, runId)
      // Never overwrite an existing distinct conflict copy or refresh away our unsent bytes.
      if (await put(copy, bytes, undefined)) {
        state.files[copy] = digest
        delivered.set(path, digest)
        warn('drive sync conflict kept as a copy', { scope: scope.scope, path })
      } else { complete = false; refused = true }
    }
    await saveState(scope, state)
    prepared.set(folder, { state, complete: pulled.complete })
    if (!refused && (delivered.size || !pulled.complete)) return (await pullScope(scope, delivered)) && complete
    return complete
  }

  const each = async (work: (scope: DriveSyncScope) => Promise<boolean>, label: string) => {
    let complete = true
    for (const scope of options.scopes) {
      try {
        if (!await work(scope)) { complete = false; warn(`drive ${label} incomplete`, { scope: scope.scope }) }
      } catch (error) {
        complete = false
        warn(`drive ${label} failed`, { scope: scope.scope, error: error instanceof Error ? error.name : 'Error' })
      }
    }
    return complete
  }
  let pushing: Promise<boolean> | undefined
  return {
    folders: options.scopes.map(scope => ({ scope: scope.scope, path: folderOf(scope), write: scope.write })),
    pull: () => each(pullScope, 'pull'),
    push: () => (pushing = (pushing ?? Promise.resolve()).then(() => each(pushScope, 'push'))),
  }
}

/** The run's Drive mirror over its MCP endpoint, or undefined when the run has none. */
export async function createRunDrive(host: {
  assignment: RunAssignment
  endpoint: URL
  root: string
  fetch: typeof fetch
  signal: AbortSignal
  headers?: Record<string, string>
  warn?: (message: string, detail?: unknown) => void
}): Promise<RunDrive | undefined> {
  const assigned = host.assignment.mcp
  if (!assigned) return undefined
  let endpoint: URL
  try { endpoint = new URL(assigned.url) } catch { return undefined }
  if (endpoint.href !== host.endpoint.href || !trustedServerEndpoint(endpoint) || !/^mkw_[A-Za-z0-9_-]{43}$/.test(assigned.token)) return undefined
  let nextId = 0, session: string | null = null, version = '2025-03-26'
  const rpc = async (method: string, params: unknown, notification = false) => {
    const id = ++nextId
    const response = await host.fetch(endpoint, { method: 'POST', redirect: 'error',
      headers: { ...host.headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${assigned.token}`,
        'MCP-Protocol-Version': version, ...(session ? { 'Mcp-Session-Id': session } : {}) },
      signal: AbortSignal.any([host.signal, AbortSignal.timeout(30_000)]),
      body: JSON.stringify({ jsonrpc: '2.0', ...(!notification ? { id } : {}), method, params }) })
    if (!response.ok) { await response.body?.cancel(); throw new Error(`drive rpc ${response.status}`) }
    const sid = response.headers.get('mcp-session-id')
    if (sid && sid.length <= 256 && !/[\r\n]/.test(sid)) session = sid
    if (notification) { await response.body?.cancel(); return null }
    const text = await response.text()
    if (text.length > 8 * 1024 * 1024) throw new Error('drive rpc too large')
    const packet = response.headers.get('content-type')?.split(';')[0] === 'text/event-stream'
      ? JSON.parse(text.split(/\r?\n/).find(line => line.startsWith('data:'))?.slice(5) ?? 'null') : JSON.parse(text)
    if (packet?.jsonrpc !== '2.0' || packet.id !== id || packet.error || !packet.result) throw new Error('drive rpc failed')
    return packet.result
  }
  const call: DriveCall = async (name, args) => {
    const result = await rpc('tools/call', { name, arguments: args }) as { isError?: boolean; content?: { type: string; text: string }[] }
    const text = result.content?.find(part => part.type === 'text')?.text
    if (typeof text !== 'string') throw new Error('drive tool result missing')
    return { isError: result.isError === true, value: JSON.parse(text) as Record<string, unknown> }
  }
  try {
    const initialized = await rpc('initialize', { protocolVersion: version, capabilities: {}, clientInfo: { name: 'mikka-run-drive', version: '1' } })
    if (['2025-03-26', '2025-06-18', '2025-11-25'].includes(initialized.protocolVersion)) version = initialized.protocolVersion
    await rpc('notifications/initialized', {}, true)
    const plan = await call('drive_sync_scopes', {})
    if (plan.isError) return undefined
    const scopes = z.array(scopeSchema).max(8).parse(plan.value.scopes)
    if (!scopes.length) return undefined
    return createDriveMirror({ root: host.root, runId: host.assignment.runId, scopes, call, warn: host.warn })
  } catch (error) {
    // An older server without the tool, or a refusal: the run goes on without a mirror.
    host.warn?.('drive mirror unavailable', { error: error instanceof Error ? error.name : 'Error' })
    return undefined
  }
}

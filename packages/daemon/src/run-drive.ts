// Mirrors a run's shared Drive folders to `~/.mikka/drive/<scope>/<scopeId>/`
// (decision 2026-11-19-2200 §4). It is a client of the run's existing MCP
// endpoint and bearer, like the run mailbox: the server decides which folders
// the run may read or write, and every write is Drive's compare-and-swap.
// Pull before the agent starts; push after a checkpoint and at the end. A
// write that loses to a newer remote version never overwrites it: the local
// version is kept beside it as `<name>.conflict-<run><ext>`.
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, extname, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import { MCP_DRIVE_LIMITS } from '@mikka/protocol/task-mcp'
import type { RunAssignment } from '@mikka/protocol'
import { writeJsonAtomic } from './fs-util'
import { trustedServerEndpoint } from './trusted-endpoint'

const MAX_FILES = 2000
const STATE_DIR = '.state'

const scopeSchema = z.object({ scope: z.enum(['bot', 'thread', 'environment', 'workspace']), scopeId: z.uuid(), write: z.boolean() }).strict()
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/)
const receiptSchema = z.object({ volumeId: z.string().min(1), headDigest: digestSchema })
const listingSchema = z.object({
  volumes: z.array(z.object({ id: z.string().min(1), headDigest: digestSchema, entryCount: z.number().int().nonnegative() })),
  volume: z.object({ id: z.string().min(1), headDigest: digestSchema, entries: z.array(z.object({ path: z.string(), sizeBytes: z.number().int().nonnegative(), sha256: digestSchema })) }).nullable(),
})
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

type DriveCall = (name: 'drive_list' | 'drive_read' | 'drive_write', args: Record<string, unknown>) => Promise<{ isError: boolean; value: Record<string, unknown> }>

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

async function walk(folder: string): Promise<Set<string>> {
  const found = new Set<string>()
  if (!(await lstat(folder)).isDirectory()) throw new Error('drive folder unavailable')
  const visit = async (dir: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (found.size >= MAX_FILES) throw new Error('drive scan incomplete')
      const full = join(dir, entry.name)
      // Links are never followed or uploaded: they could name files outside the folder.
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) await visit(full)
      else if (entry.isFile()) found.add(relative(folder, full).split(sep).join('/'))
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
    if (!info.isFile() || info.size > MCP_DRIVE_LIMITS.writeBytes) return undefined
    return sha(await readFile(current))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

type MirrorOptions = {
  root: string; runId: string; scopes: readonly DriveSyncScope[]; call: DriveCall
  warn?: (message: string, detail?: unknown) => void
}

async function listVolume(call: DriveCall, { scope, scopeId }: DriveSyncScope, volumeId: string | null) {
  const result = await call('drive_list', { scope, scopeId, ...(volumeId && { volumeId }) })
  if (result.isError) throw new Error('drive_list failed')
  const { volume, volumes } = listingSchema.parse(result.value)
  // The server caps listings. Only a summary for this exact head proves completeness.
  if (!volume) {
    if (volumeId || volumes.length) throw new Error('drive volume unavailable')
    return { id: null, headDigest: null, entries: [] }
  }
  const summary = volumes.find(v => v.id === volume.id && v.headDigest === volume.headDigest)
  if ((volumeId && volume.id !== volumeId) || summary?.entryCount !== volume.entries.length) throw new Error('incomplete Drive listing')
  return volume
}

function volumeWriter(call: DriveCall, grant: DriveSyncScope, state: ScopeState) {
  const { scope, scopeId } = grant
  let remote: Map<string, string> | undefined

  // A checkpoint can only put observed bytes. An intentional delete goes through drive_write.
  return async function put(path: string, bytes: Buffer, digest: string, expected?: string) {
    // Re-read the whole manifest after a head conflict, including paths yet to be uploaded.
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!remote) {
        const volume = await listVolume(call, grant, state.volumeId)
        remote = new Map(volume.entries.map(e => [e.path, e.sha256]))
        state.volumeId = volume.id
        state.headDigest = volume.headDigest
      }
      if (remote.get(path) === digest) return 'stored'
      if (remote.get(path) !== expected) return 'conflict'
      if (!remote.has(path) && remote.size >= MCP_DRIVE_LIMITS.entries) return 'full'
      const expectedDigest = state.headDigest ?? '0'.repeat(64)
      // The same path and digests can recur after a revert. Each new write needs its own receipt.
      const result = await call('drive_write', { scope, scopeId, ...(state.volumeId && { volumeId: state.volumeId }),
        path, content: bytes.toString('base64'), encoding: 'base64', expectedDigest, mutationId: randomUUID() })
      if (result.isError) {
        if (result.value.error !== 'interop_drive_conflict') throw new Error('drive_write failed')
        remote = undefined
        continue
      }
      const receipt = receiptSchema.parse(result.value)
      if (state.volumeId && receipt.volumeId !== state.volumeId) throw new Error('Drive volume changed')
      state.volumeId = receipt.volumeId
      state.headDigest = receipt.headDigest
      remote.set(path, digest)
      return 'stored'
    }
    throw new Error('Drive head moved during sync')
  }
}

function mirrorFolder({ root, call, runId, warn }: MirrorOptions, grant: DriveSyncScope) {
  const { scope, scopeId } = grant
  const folder = join(root, scope, scopeId)
  const file = join(root, STATE_DIR, `${scope}-${scopeId}.json`)
  let baseline: ScopeState | undefined
  let complete = false

  // Keep confirmed file versions in memory until their atomic write succeeds.
  let unsaved: ScopeState | undefined
  function persist(state: ScopeState) {
    unsaved = state
    writeJsonAtomic(file, state)
    unsaved = undefined
  }

  async function savedState(): Promise<ScopeState> {
    if (unsaved) return unsaved
    try { return stateSchema.parse(JSON.parse(await readFile(file, 'utf8'))) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      return { volumeId: null, headDigest: null, files: {} }
    }
  }

  async function download({ id, entries }: Awaited<ReturnType<typeof listVolume>>, files: ScopeState['files']) {
    const absent = new Set(Object.keys(files))
    let synced = true
    for (const entry of entries) {
      const { path, sizeBytes, sha256 } = entry
      absent.delete(path)
      const target = localDrivePath(folder, path)
      if (!target) { synced = false; continue }
      const local = await localHash(folder, path)
      if (local === sha256) { files[path] = sha256; continue }
      if (sizeBytes > MCP_DRIVE_LIMITS.readBytes || (local !== null && (local === undefined || local !== files[path]))) { synced = false; continue }
      const result = await call('drive_read', { scope, scopeId, volumeId: id, path, encoding: 'base64' })
      if (result.isError || typeof result.value.content !== 'string') throw new Error('drive_read failed')
      const bytes = Buffer.from(result.value.content, 'base64')
      if (sha(bytes) !== sha256) throw new Error('drive_read digest mismatch')
      await mkdir(dirname(target), { recursive: true })
      // The agent keeps working while Drive is downloading a remote winner.
      if (await localHash(folder, path) !== local) { synced = false; continue }
      await writeFile(target, bytes, { flag: local === null ? 'wx' : 'w' })
      files[path] = sha256
    }
    for (const path of absent) {
      const target = localDrivePath(folder, path)
      if (!target) { synced = false; continue }
      const local = await localHash(folder, path)
      if (local !== null && local !== files[path]) { synced = false; continue }
      if (local !== null) await rm(target)
      delete files[path]
    }
    return synced
  }

  async function pull() {
    baseline = undefined
    await mkdir(folder, { recursive: true, mode: 0o700 })
    const previous = await savedState()
    const volume = await listVolume(call, grant, previous.volumeId)
    const state = { volumeId: volume.id, headDigest: volume.headDigest, files: previous.files }
    // If a later read fails, a local edit to an earlier file must still win on retry.
    try { complete = await download(volume, state.files) }
    finally { persist(state) }
    baseline = state
    return state
  }

  async function push() {
    const state = baseline && !unsaved ? baseline : await pull()
    if (!grant.write) return complete
    const paths = await walk(folder)
    const { files } = state
    let synced = Object.keys(files).every(path => paths.has(path))
    let refresh = false
    const put = volumeWriter(call, grant, state)
    let changed = false

    try {
      for (const path of paths) {
        const target = localDrivePath(folder, path)
        if (!target || (await lstat(target)).size > MCP_DRIVE_LIMITS.writeBytes) { synced = false; continue }
        const bytes = await readFile(target)
        const digest = sha(bytes)
        if (digest === files[path]) continue
        const result = await put(path, bytes, digest, files[path])
        if (result === 'full') { synced = false; continue }
        if (result === 'conflict') {
          const copy = conflictPath(path, runId)
          if (paths.has(copy) || await put(copy, bytes, digest) !== 'stored') { synced = false; continue }
          files[copy] = digest
          refresh = true
          warn?.('drive sync conflict kept as a copy', { scope, path })
        }
        files[path] = digest
        changed = true
      }
    } finally {
      // A later failed write must not forget earlier receipts, even if the user reverts a file.
      if (changed) persist(state)
      if (refresh || (!complete && changed)) await pull()
    }
    return synced && complete
  }
  return {
    folder: { scope, path: folder, write: grant.write },
    pull: async () => { await pull(); return complete },
    push,
  }
}

export function createDriveMirror(options: MirrorOptions): RunDrive {
  const mirrors = options.scopes.map(scope => mirrorFolder(options, scope))
  async function sync(operation: 'pull' | 'push') {
    let complete = true
    for (const mirror of mirrors) {
      try {
        if (!await mirror[operation]()) complete = false
      } catch (error) {
        complete = false
        options.warn?.(`drive ${operation} failed`, { scope: mirror.folder.scope, error: error instanceof Error ? error.name : 'Error' })
      }
    }
    return complete
  }
  let pending = Promise.resolve(true)
  return {
    folders: mirrors.map(mirror => mirror.folder),
    pull: () => (pending = pending.then(() => sync('pull'))),
    push: () => (pending = pending.then(() => sync('push'))),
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
  const call = async (name: string, args: Record<string, unknown>) => {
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

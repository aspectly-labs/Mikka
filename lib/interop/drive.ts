import 'server-only'
import { WorkspaceStorageError } from '@/lib/workspace-storage/error'
import { createHash } from 'node:crypto'
import { and, eq, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { boundedBytes } from '@mikka/protocol/bounded-json'
import { MCP_DRIVE_LIMITS } from '@mikka/protocol/task-mcp'
import { db, pool } from '@/lib/db'
import { agentRuns, bots } from '@/lib/db/schema'
import { workspacePool } from '@/lib/workspace-db'
import { requireTaskWorkspace } from '@/lib/task-workspace'
import { ActionFailureError } from '@/lib/action-error'
import { agentDriveOwner, DRIVE_MAX_FILE_BYTES, isDrivePath, isVolumeId, type DriveScope } from '@/lib/drive/contract'
import { driveBytes, readDriveBlobObject, uploadDriveBlob } from '@/lib/drive/blobs'
import { applyDriveWrite, DriveError } from '@/lib/drive/store'
import { createDriveVolume, DriveVolumeError, findDriveVolume, listDriveHead, type DriveHeadListing } from '@/lib/drive/volumes'
import { checkContextScopeBoundary } from '@/lib/instructions/context-scope'
import { InteropError } from './errors'
import { admitPrincipal, interopAllowed, principalReader, type InteropPrincipal } from './principal'
import { authorizedThread } from './threads'

/**
 * Drive for Agents and Bots (decision 2026-11-19-2200 §4): one shared folder
 * per scope. `workspace` is the existing `team-workspace` scope.
 */
const INTEROP_DRIVE_SCOPES = ['bot', 'thread', 'environment', 'workspace'] as const
export type InteropDriveScope = typeof INTEROP_DRIVE_SCOPES[number]

/** The volume a scope's first write creates when it has none. */
const DEFAULT_SCOPE_VOLUME = 'Shared'

const uuid = z.uuid()
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

type DriveTarget = {
  /** What a caller named, echoed back. */
  scope: InteropDriveScope
  /** The stored scope and its id; a thread is always its root run. */
  driveScope: DriveScope
  scopeId: string
  workspaceId: string
  /** The storage namespace that owns the volumes and their bytes. */
  storageOwner: string
}

function denied(cause?: unknown): never {
  throw new InteropError('interop_not_found', cause === undefined ? {} : { cause })
}

/** Workspace membership of the owner, with the tenant's kind. A service has no membership. */
async function memberWorkspace(principal: InteropPrincipal) {
  const reader = principalReader(principal)
  if (!reader) denied()
  try { return await requireTaskWorkspace(reader, principal.workspaceId) }
  catch (error) { if (error instanceof ActionFailureError) denied(error); throw error }
}

/**
 * Who may read or write this scope's Drive, under the principal's tenant only.
 * Every refusal is `interop_not_found`, so ids of other people and tenants
 * cannot be probed.
 */
async function resolveDriveTarget(principal: InteropPrincipal, input: { scope: string; scopeId?: string; volumeId?: string }, access: 'read' | 'write'): Promise<DriveTarget> {
  const scope = z.enum(INTEROP_DRIVE_SCOPES).safeParse(input.scope)
  if (!scope.success) throw new InteropError('interop_invalid_request', { cause: scope.error })
  if (input.volumeId !== undefined && !isVolumeId(input.volumeId)) denied()
  const action = access === 'read' ? 'canReadContent' : 'canSteer'
  const { workspaceId } = principal
  switch (scope.data) {
    case 'workspace': {
      if (input.scopeId !== undefined && input.scopeId !== workspaceId) denied()
      const workspace = await memberWorkspace(principal)
      if (workspace.kind !== 'team') denied()
      return { scope: 'workspace', driveScope: 'team-workspace', scopeId: workspaceId, workspaceId, storageOwner: `drive-team:${workspaceId}` }
    }
    case 'environment': {
      if (!uuid.safeParse(input.scopeId).success) denied()
      await memberWorkspace(principal)
      const { rowCount } = await workspacePool.query(`SELECT 1 FROM workspace_environments WHERE id=$1 AND "workspaceId"=$2 AND "archivedAt" IS NULL
        AND (scope='workspace' OR "ownerId"=$3)`, [input.scopeId, workspaceId, principal.kind === 'bot' ? null : principalReader(principal)?.id])
      if (!rowCount) denied()
      return { scope: 'environment', driveScope: 'environment', scopeId: input.scopeId!, workspaceId, storageOwner: agentDriveOwner(workspaceId, 'environment', input.scopeId!) }
    }
    case 'bot': {
      if (!uuid.safeParse(input.scopeId).success) denied()
      await admitPrincipal(principal)
      const [bot] = await db.select({ workspaceId: bots.workspaceId }).from(bots)
        .where(and(eq(bots.id, input.scopeId!), isNull(bots.archivedAt)))
      if (bot?.workspaceId !== workspaceId) denied()
      // A Bot always reaches its own Drive; everyone else needs the ACL.
      const self = principal.kind === 'bot' && principal.botId === input.scopeId
      if (!self && !await interopAllowed(principal, { kind: 'bot', id: input.scopeId! }, action)) denied()
      return { scope: 'bot', driveScope: 'bot', scopeId: input.scopeId!, workspaceId, storageOwner: agentDriveOwner(workspaceId, 'bot', input.scopeId!) }
    }
    case 'thread': {
      const { chain } = await authorizedThread(principal, input.scopeId ?? '', action)
      return { scope: 'thread', driveScope: 'thread', scopeId: chain.rootRunId, workspaceId, storageOwner: agentDriveOwner(workspaceId, 'thread', chain.rootRunId) }
    }
  }
}

function volumeScope(target: DriveTarget) {
  return { ownerId: target.storageOwner, driveScope: target.driveScope, scopeId: target.scopeId, workspaceId: target.workspaceId }
}

export interface InteropDriveListing extends DriveHeadListing {
  scope: InteropDriveScope; scopeId: string
}

/** The scope's folders and the selected (default) folder's files at its head. */
export async function listInteropDrive(principal: InteropPrincipal, input: { scope: string; scopeId?: string; volumeId?: string; prefix?: string }): Promise<InteropDriveListing> {
  const target = await resolveDriveTarget(principal, input, 'read')
  const listing = await listDriveHead(pool, volumeScope(target), {
    volumeId: input.volumeId, prefix: input.prefix, limit: 100, entryLimit: MCP_DRIVE_LIMITS.entries,
  })
  if (!listing.volume && (input.volumeId !== undefined || listing.volumes.length)) denied()
  return { scope: target.scope, scopeId: target.scopeId, ...listing }
}

export interface InteropDriveFile { scope: InteropDriveScope; scopeId: string; volumeId: string; path: string; sha256: string; sizeBytes: number; headDigest: string; encoding: 'utf8' | 'base64'; content: string }

/** Read the current path and its head digest in the same PostgreSQL snapshot. */
export async function readInteropDriveFile(principal: InteropPrincipal, input: { scope: string; scopeId?: string; volumeId?: string; path: string; encoding?: 'utf8' | 'base64' }, signal?: AbortSignal): Promise<InteropDriveFile> {
  if (!isDrivePath(input.path)) throw new InteropError('interop_invalid_request')
  const target = await resolveDriveTarget(principal, input, 'read')
  const volume = await findDriveVolume(pool, volumeScope(target), input.volumeId)
  if (!volume) denied()
  const limit = MCP_DRIVE_LIMITS.readBytes
  const { rows: [entry] } = await pool.query<{
    path: string; sha256: string; sizeBytes: number; headDigest: string; inlineContent: Buffer | null
  }>(`SELECT e.path,e.sha256,e."sizeBytes",v."headDigest",
        CASE WHEN e."sizeBytes" <= $5 THEN b."inlineContent" END AS "inlineContent"
      FROM drive_volumes v JOIN drive_volume_entries e ON e."volumeId"=v.id AND e."ownerId"=v."ownerId"
      JOIN drive_blobs b ON b."ownerId"=e."ownerId" AND b.sha256=e.sha256 AND b."sizeBytes"=e."sizeBytes"
      WHERE v.id=$1 AND v."ownerId"=$2 AND v."workspaceId"=$3 AND v."archivedAt" IS NULL AND e.path=$4`,
    [volume.id, target.storageOwner, target.workspaceId, input.path, limit])
  if (!entry) denied()
  let bytes: Uint8Array | null = entry.inlineContent
  if (bytes === null && entry.sizeBytes <= limit) {
    const stream = await readDriveBlobObject(target.storageOwner, entry.sha256, signal ?? new AbortController().signal)
    bytes = await boundedBytes(stream, limit)
  }
  if (bytes === null) throw new InteropError('interop_drive_unavailable', { detail: 'file_too_large' })
  const encoding = input.encoding ?? 'utf8'
  return { scope: target.scope, scopeId: target.scopeId, volumeId: volume.id, path: entry.path, sha256: entry.sha256, sizeBytes: entry.sizeBytes,
    headDigest: entry.headDigest, encoding, content: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString(encoding) }
}

const interopDriveWriteInput = z.object({
  scope: z.enum(INTEROP_DRIVE_SCOPES),
  scopeId: z.string().max(64).optional(),
  volumeId: z.string().refine(isVolumeId).optional(),
  path: z.string().refine(isDrivePath),
  /** Omit to delete the path. */
  content: z.string().max(Math.ceil(MCP_DRIVE_LIMITS.writeBytes * 4 / 3) + 4).optional(),
  encoding: z.enum(['utf8', 'base64']).optional(),
  expectedDigest: z.string().regex(/^[a-f0-9]{64}$/),
  mutationId: z.string().regex(/^[A-Za-z0-9._:-]{8,128}$/),
}).strict()

export interface InteropDriveWriteResult { scope: InteropDriveScope; scopeId: string; volumeId: string; headVersionId: string; headDigest: string; replayed: boolean }

/**
 * Write one file with Drive's compare-and-swap: `expectedDigest` is the head
 * the writer read. A changed head is `interop_drive_conflict` naming the head
 * to re-read; nothing is overwritten silently.
 */
export async function writeInteropDriveFile(principal: InteropPrincipal, raw: unknown, authorName: string): Promise<InteropDriveWriteResult> {
  const parsed = interopDriveWriteInput.safeParse(raw)
  if (!parsed.success) throw new InteropError('interop_invalid_request', { cause: parsed.error })
  const input = parsed.data
  const target = await resolveDriveTarget(principal, input, 'write')
  const driveBoundary = checkContextScopeBoundary({
    store: 'drive',
    category: 'persistent_artifact',
    actorId: target.storageOwner,
    ownerId: target.storageOwner,
    sourceThreadId: target.driveScope === 'thread' ? target.scopeId : null,
    targetThreadId: target.driveScope === 'thread' ? target.scopeId : null,
  })
  if (!driveBoundary.ok) throw new InteropError('interop_invalid_request')
  let volume = await findDriveVolume(pool, volumeScope(target), input.volumeId)
  if (!volume) {
    if (input.volumeId !== undefined) denied()
    const actor = { ownerId: target.storageOwner, authorName }
    try { volume = await createDriveVolume(pool, actor, { ...volumeScope(target), name: DEFAULT_SCOPE_VOLUME }, sha256) }
    catch (error) {
      // A concurrent first write created it.
      if (!(error instanceof DriveVolumeError && error.code === 'drive_volume_exists')) throw error
      volume = await findDriveVolume(pool, volumeScope(target))
      if (!volume) throw error
    }
  }
  try {
    const changes = []
    if (input.content === undefined) changes.push({ op: 'delete' as const, path: input.path })
    else {
      const bytes = driveBytes(Buffer.from(input.content, input.encoding ?? 'utf8'))
      if (bytes.byteLength > Math.min(MCP_DRIVE_LIMITS.writeBytes, DRIVE_MAX_FILE_BYTES)) throw new InteropError('interop_drive_unavailable', { detail: 'file_too_large' })
      const blob = await uploadDriveBlob(pool, { ownerId: target.storageOwner,
        workspaceId: target.workspaceId, bytes, shared: { workspaceId: target.workspaceId } })
      changes.push({ op: 'put' as const, path: input.path, mode: 0o644 as const, sha256: blob.sha256, sizeBytes: blob.sizeBytes })
    }
    const result = await applyDriveWrite(pool, { ownerId: target.storageOwner, volumeId: volume.id, driveScope: target.driveScope },
      { ownerId: target.storageOwner, authorName, threadId: target.driveScope === 'thread' ? target.scopeId : null },
      { expectedDigest: input.expectedDigest, mutationId: input.mutationId, changes })
    return { scope: target.scope, scopeId: target.scopeId, volumeId: volume.id, headVersionId: result.headVersionId, headDigest: result.headDigest, replayed: result.replayed }
  } catch (error) {
    if (error instanceof WorkspaceStorageError)
      throw new InteropError('interop_drive_unavailable', { detail: error.code === 'storageFull' ? 'storage_full' : 'daily_quota_exceeded', cause: error })
    if (error instanceof DriveError) {
      if (error.code === 'drive_version_conflict') throw new InteropDriveConflict(error)
      if (error.code === 'drive_not_found') denied(error)
      if (error.code === 'drive_replay_mismatch') throw new InteropError('interop_invalid_request', { cause: error })
      if (error.code === 'drive_limit_exceeded') throw new InteropError('interop_drive_unavailable', { detail: 'file_too_large', cause: error })
      if (error.code === 'drive_manifest_invalid' || error.code === 'drive_write_invalid') throw new InteropError('interop_invalid_request', { cause: error })
    }
    throw error
  }
}

/** A CAS refusal that carries the head the writer must re-read. */
export class InteropDriveConflict extends InteropError {
  readonly headDigest: string
  readonly headVersionId: string
  readonly paths: string[]
  constructor(cause: DriveError) {
    super('interop_drive_conflict', { cause })
    this.headDigest = cause.detail?.headDigest ?? ''
    this.headVersionId = cause.detail?.headVersionId ?? ''
    this.paths = cause.detail?.paths ?? []
  }
}

export interface DriveSyncScope { scope: InteropDriveScope; scopeId: string; write: boolean }

/**
 * The folders a run mirrors to `~/.mikka/drive/` (decision 2026-11-19-2200 §4):
 * its thread, its Bot and its team Workspace, each only when the run may read
 * it, and marked writable only when it may also write. The server decides; the
 * machine never chooses scope ids.
 */
export async function driveSyncScopes(principal: InteropPrincipal): Promise<DriveSyncScope[]> {
  if (principal.kind !== 'run') throw new InteropError('interop_invalid_request')
  const [run] = await db.select({ botId: agentRuns.botId }).from(agentRuns).where(eq(agentRuns.id, principal.runId))
  const candidates: { scope: InteropDriveScope; scopeId?: string }[] = [{ scope: 'thread', scopeId: principal.runId }]
  if (run?.botId) candidates.push({ scope: 'bot', scopeId: run.botId })
  candidates.push({ scope: 'workspace' })
  const scopes: DriveSyncScope[] = []
  for (const candidate of candidates) {
    let target: DriveTarget
    try { target = await resolveDriveTarget(principal, candidate, 'read') }
    catch (error) { if (error instanceof InteropError) continue; throw error }
    let write = true
    try { await resolveDriveTarget(principal, candidate, 'write') }
    catch (error) { if (error instanceof InteropError) write = false; else throw error }
    scopes.push({ scope: target.scope, scopeId: target.scopeId, write })
  }
  return scopes
}

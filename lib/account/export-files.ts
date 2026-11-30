import 'server-only'
import { createHash } from 'node:crypto'
import type { Pool } from 'pg'
import { artifactFileName } from '@/lib/artifacts/limits'
import { getArtifactObjectStream } from '@/lib/artifacts/storage'
import { scopedAccountExportFileRows } from '@/lib/tenant-data/export-readers'
import { tenantScopeAllows, type TenantScope } from '@/lib/tenant-scope'

/** Rows stay within one page of memory however long the account's history is. */
export const ACCOUNT_EXPORT_PAGE_SIZE = 200

type FileKind = 'artifact' | 'capture' | 'checkpoint' | 'attachment'
export interface ExportFile {
  kind: FileKind; id: string; name: string; size: number | null; sha256: string | null
  contentType: string; unavailable?: string; artifactId?: string; version?: number; runId?: string
  baseCommit?: string; files?: number; takenAt?: string; updatedAt?: string
  /** The immutable tenant this file's bytes belong to; never serialized. */
  workspaceId: string | null
}
const CHUNK_BYTES = 64 * 1024
const RECHECK_BYTES = 1024 * 1024

async function ownedFile(database: Pool, userId: string, file: ExportFile, content: boolean, includeUnavailable = false) {
  if (file.kind === 'attachment') return (await database.query<{ storageKey?: string | null; inlineContent?: Buffer | null }>(`SELECT id${content ? ',"storageKey","inlineData" AS "inlineContent"' : ''} FROM chat_attachments WHERE id=$1 AND "userId"=$2 AND state='ready' AND "removedAt" IS NULL`, [file.id, userId])).rows[0]
  const projection = content ? ',v."storageKey",v."inlineContent"' : ''
  if (file.kind === 'artifact') return (await database.query<{ storageKey?: string; inlineContent?: string | null }>(`SELECT v.id${projection} FROM artifact_versions v JOIN artifacts a ON a.id=v."artifactId" WHERE v.id=$1 AND a."userId"=$2`, [file.id, userId])).rows[0]
  if (file.kind === 'capture') return (await database.query<{ storageKey?: string | null; inlineContent?: Buffer | null }>(`SELECT c.id${content ? ',c."storageKey",c."inlineContent"' : ''} FROM run_captures c JOIN agent_runs r ON r.id=c."runId" WHERE c.id=$1 AND c."userId"=$2 AND r."userId"=$2 ${includeUnavailable ? '' : "AND c.status='ready'"}`, [file.id, userId])).rows[0]
  return (await database.query<{ patch?: Buffer }>(`SELECT c."runId"${content ? ',c.patch' : ''} FROM run_checkpoints c JOIN agent_runs r ON r.id=c."runId" WHERE c."runId"=$1 AND c."userId"=$2 AND r."userId"=$2 ${includeUnavailable ? '' : 'AND c."unavailableReason" IS NULL'}`, [file.id, userId])).rows[0]
}
function inlineStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  let offset = 0
  return new ReadableStream({ pull(controller) {
    if (offset >= bytes.length) { controller.close(); return }
    controller.enqueue(bytes.subarray(offset, offset + CHUNK_BYTES)); offset += CHUNK_BYTES
  } })
}
async function openFile(database: Pool, userId: string, file: ExportFile, signal: AbortSignal) {
  const row = await ownedFile(database, userId, file, true)
  if (!row) throw new Error('Account export file is no longer available')
  if ('patch' in row && row.patch) return inlineStream(row.patch)
  if ('inlineContent' in row && row.inlineContent !== null && row.inlineContent !== undefined) return inlineStream(typeof row.inlineContent === 'string' ? Buffer.from(row.inlineContent, 'utf8') : row.inlineContent)
  if (!('storageKey' in row) || !row.storageKey) throw new Error('Account export file storage is missing')
  return getArtifactObjectStream(row.storageKey, signal)
}

/** The tenant check every protected byte is behind: live membership, never the export-start snapshot. */
async function assertFileTenant(scope: TenantScope, file: ExportFile): Promise<void> {
  if (!file.workspaceId || !await tenantScopeAllows(scope, file.workspaceId)) throw new Error('Account export workspace access revoked')
}

export interface ExportFileManifest { complete: boolean; files: number; exported: number; unavailable: number; bytes: number }

/**
 * The `"files"` array of the export, one file at a time, integrity-checked as
 * before. Every file's tenant is re-verified when it opens, at each 1 MiB of
 * its bytes and when it completes; a revocation fails the whole export with an
 * identifiable error rather than emitting one more protected byte or a false
 * completion manifest. Missing/changed files still abort; unavailable ones are
 * explicitly incomplete, never empty successful files.
 */
export async function* streamExportFiles(scope: TenantScope, database: Pool, options: {
  assertCurrent: () => Promise<void>; signal: AbortSignal
}): AsyncGenerator<Uint8Array, ExportFileManifest, unknown> {
  const userId = scope.userId
  const encoder = new TextEncoder()
  const checkpoint = async (file?: ExportFile) => {
    await options.assertCurrent(); options.signal.throwIfAborted()
    if (file) await assertFileTenant(scope, file)
  }
  let files = 0, exported = 0, unavailable = 0, bytes = 0, first = true
  for await (const file of scopedAccountExportFileRows(scope, database, options.signal)) {
    await checkpoint(file)
    if (!first) yield encoder.encode(',')
    first = false; files++
    const { workspaceId: _tenant, ...portable } = file
    const metadata = { ...portable, encoding: 'base64' }
    if (file.unavailable) {
      if (!await ownedFile(database, userId, file, false, true)) throw new Error('Account export file is no longer available')
      unavailable++
      yield encoder.encode(JSON.stringify({ ...metadata, content: null }))
      continue
    }
    if (file.size === null || !Number.isSafeInteger(file.size) || file.size < 0 || !file.sha256 || !/^[a-f0-9]{64}$/.test(file.sha256)) throw new Error('Account export file integrity metadata is missing')
    const reader = (await openFile(database, userId, file, options.signal)).getReader()
    const hash = createHash('sha256')
    let seen = 0, sinceCheck = 0, carry = Buffer.alloc(0), ended = false
    try {
      yield encoder.encode(`${JSON.stringify(metadata).slice(0, -1)},"content":"`)
      while (true) {
        options.signal.throwIfAborted()
        const next = await reader.read()
        if (next.done) { ended = true; break }
        for (let offset = 0; offset < next.value.length; offset += CHUNK_BYTES) {
          const chunk = next.value.subarray(offset, offset + CHUNK_BYTES)
          seen += chunk.length; sinceCheck += chunk.length
          if (seen > file.size) throw new Error('Account export file integrity mismatch')
          if (sinceCheck >= RECHECK_BYTES) {
            await checkpoint(file)
            if (!await ownedFile(database, userId, file, false)) throw new Error('Account export file ownership changed')
            sinceCheck = 0
          }
          options.signal.throwIfAborted(); hash.update(chunk)
          const joined = Buffer.concat([carry, chunk]), length = joined.length - joined.length % 3
          if (length) yield encoder.encode(joined.subarray(0, length).toString('base64'))
          carry = joined.subarray(length)
        }
      }
      if (seen !== file.size || hash.digest('hex') !== file.sha256) throw new Error('Account export file integrity mismatch')
      await checkpoint(file)
      if (!await ownedFile(database, userId, file, false)) throw new Error('Account export file ownership changed')
      options.signal.throwIfAborted()
      if (carry.length) yield encoder.encode(carry.toString('base64'))
      yield encoder.encode('"}')
      exported++; bytes += seen
    } finally {
      if (!ended) await reader.cancel().catch(() => {})
      reader.releaseLock()
    }
  }
  return { complete: unavailable === 0, files, exported, unavailable, bytes }
}

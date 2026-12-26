import 'server-only'
import { createHash } from 'node:crypto'
import type { Pool } from 'pg'
import { getArtifactObjectStream } from '@/lib/artifacts/storage'
import { readAccountExportFileState, scopedAccountExportFileRows, type ExportAuthorization } from '@/lib/tenant-data/export-readers'
import type { TenantScope } from '@/lib/tenant-scope'
import { ACCOUNT_EXPORT_PAGE_SIZE } from './export-page'

export { ACCOUNT_EXPORT_PAGE_SIZE }

type FileKind = 'artifact' | 'capture' | 'checkpoint' | 'attachment'
export interface ExportFile {
  kind: FileKind; id: string; name: string; size: number | null; sha256: string | null
  contentType: string; unavailable?: string; artifactId?: string; version?: number; runId?: string
  baseCommit?: string; files?: number; takenAt?: string; updatedAt?: string
  /** The immutable tenant and custody resource these bytes belong to; never serialized. */
  workspaceId: string | null
  resourceKind?: 'artifact' | 'thread' | 'chat' | 'group'
  resourceId?: string
  storageEtag?: string | null
}
const CHUNK_BYTES = 64 * 1024

function inlineStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  let offset = 0
  return new ReadableStream({ pull(controller) {
    if (offset >= bytes.length) { controller.close(); return }
    controller.enqueue(bytes.subarray(offset, offset + CHUNK_BYTES)); offset += CHUNK_BYTES
  } })
}
async function openFile(scope: TenantScope, database: Pool, file: ExportFile, signal: AbortSignal, authorization?: ExportAuthorization) {
  const row = await readAccountExportFileState(scope, database, file, true, false, authorization)
  if (!row) throw new Error('Account export file is no longer available')
  if ('patch' in row && row.patch) return inlineStream(row.patch as Uint8Array)
  if ('inlineContent' in row && row.inlineContent !== null && row.inlineContent !== undefined) return inlineStream(typeof row.inlineContent === 'string' ? Buffer.from(row.inlineContent, 'utf8') : row.inlineContent as Uint8Array)
  if (!('storageKey' in row) || !row.storageKey) throw new Error('Account export file storage is missing')
  return getArtifactObjectStream(row.storageKey as string, signal, undefined, file.storageEtag ?? undefined)
}

export interface ExportFileManifest { complete: boolean; files: number; exported: number; unavailable: number; bytes: number }

/**
 * The `"files"` array of the export, one file at a time. Every file reuses the
 * canonical enumeration predicate when it opens, before each protected
 * 64 KiB byte chunk and when it completes. Losing Workspace/Enterprise membership or resource access
 * after the export-start snapshot fails the export; unavailable content is the
 * only explicitly incomplete successful shape.
 */
export async function* streamExportFiles(scope: TenantScope, database: Pool, options: {
  authorization: ExportAuthorization; signal: AbortSignal
}): AsyncGenerator<Uint8Array, ExportFileManifest, unknown> {
  const encoder = new TextEncoder()
  const checkpoint = async (file?: ExportFile, includeUnavailable = false) => {
    await options.authorization.checkpoint(); options.signal.throwIfAborted()
    if (!file) return
    if (!file.workspaceId || !options.authorization.tenants.includes(file.workspaceId)) throw new Error('Account export workspace access revoked')
    if (!await readAccountExportFileState(scope, database, file, false, includeUnavailable, options.authorization)) throw new Error('Account export file authorization changed')
  }
  let files = 0, exported = 0, unavailable = 0, bytes = 0, first = true
  for await (const file of scopedAccountExportFileRows(scope, database, options.authorization)) {
    await checkpoint(file, Boolean(file.unavailable))
    if (!first) yield encoder.encode(',')
    first = false; files++
    const { workspaceId: _tenant, resourceKind: _resourceKind, resourceId: _resourceId, storageEtag: _storageEtag, sha256, ...portable } = file
    const metadata = { ...portable, encoding: 'base64' }
    if (file.unavailable) {
      unavailable++
      yield encoder.encode(JSON.stringify({ ...metadata, sha256, content: null }))
      continue
    }
    const versionedAttachment = file.kind === 'attachment' && file.storageEtag && /^"[a-f0-9]+(?:-\d+)?"$/i.test(file.storageEtag)
    if (file.size === null || !Number.isSafeInteger(file.size) || file.size < 0 ||
        (sha256 === null ? !versionedAttachment : !/^[a-f0-9]{64}$/.test(sha256)))
      throw new Error('Account export file integrity metadata is missing')
    const reader = (await openFile(scope, database, file, options.signal, options.authorization)).getReader()
    const hash = createHash('sha256')
    let seen = 0, carry = Buffer.alloc(0), ended = false
    try {
      yield encoder.encode(`${JSON.stringify(sha256 ? { ...metadata, sha256 } : metadata).slice(0, -1)},"content":"`)
      while (true) {
        options.signal.throwIfAborted()
        const next = await reader.read()
        if (next.done) { ended = true; break }
        for (let offset = 0; offset < next.value.length; offset += CHUNK_BYTES) {
          const chunk = next.value.subarray(offset, offset + CHUNK_BYTES)
          seen += chunk.length
          if (seen > file.size) throw new Error('Account export file integrity mismatch')
          // Re-authorize immediately before encoding and yielding this protected
          // byte range. A 64 KiB output chunk must never sit behind a 1 MiB
          // authorization interval.
          await checkpoint(file)
          options.signal.throwIfAborted(); hash.update(chunk)
          const joined = Buffer.concat([carry, chunk]), length = joined.length - joined.length % 3
          if (length) yield encoder.encode(joined.subarray(0, length).toString('base64'))
          carry = joined.subarray(length)
        }
      }
      const checksum = hash.digest('hex')
      if (seen !== file.size || (sha256 && checksum !== sha256)) throw new Error('Account export file integrity mismatch')
      await checkpoint(file)
      options.signal.throwIfAborted()
      if (carry.length) yield encoder.encode(carry.toString('base64'))
      yield encoder.encode(sha256 ? '"}' : `","sha256":"${checksum}"}`)
      exported++; bytes += seen
    } finally {
      if (!ended) {
        await reader.cancel().catch(() => {
          // boundary-fallback: preserve primary stream or authorization error if upstream reader cancel also rejects
        })
      }
      reader.releaseLock()
    }
  }
  return { complete: unavailable === 0, files, exported, unavailable, bytes }
}

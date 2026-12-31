import 'server-only'
import { createHash } from 'node:crypto'
import type { Pool } from 'pg'
import { CAPTURE_EXTENSIONS, CAPTURE_MAX_BYTES, type CaptureContentType, type CaptureSource } from '@mikka/protocol/capture'
import { pool } from '../db'
import { getArtifactObjectBytes, presignArtifactGet } from '../artifacts/storage'
import { ownedReadyCapture } from '../tenant-data/captures'
import { captureFileResponse } from './serve'

interface CaptureDownload {
  id: string; kind: 'image' | 'video'; contentType: CaptureContentType; title: string; source: CaptureSource
  durationMs: number | null; size: number; sha256: string; createdAt: Date | string; storageKey: string | null; inlineContent: Buffer | null
}

/** The caller authorizes the Factory task before and after the read. Keep
 * images on the selected server. Large videos seek directly in private storage. */
export function createCaptureDownloads(database: Pick<Pool,'query'>, sign: typeof presignArtifactGet = presignArtifactGet) {
  return async (request: Request, userId: string, captureId: string): Promise<Response | null> => {
    const { rows: [row] } = await database.query<CaptureDownload>(...ownedReadyCapture({ userId, captureId }))
    if (!row) return null
    const headers = { 'cache-control':'private, no-store', 'referrer-policy':'no-referrer', 'x-content-type-options':'nosniff' }
    const serve = (bytes: Uint8Array<ArrayBuffer>) =>
      captureFileResponse(request, { ...row, createdAt: new Date(row.createdAt).toISOString(), bytes }, headers)
    if (row.inlineContent) return serve(new Uint8Array(row.inlineContent))
    if (!row.storageKey) return null
    if (row.kind === 'image') {
      if (row.size < 1 || row.size > CAPTURE_MAX_BYTES.image) throw new Error('captureImageSizeInvalid')
      const bytes = await getArtifactObjectBytes(row.storageKey, CAPTURE_MAX_BYTES.image)
      if (bytes.length !== row.size || createHash('sha256').update(bytes).digest('hex') !== row.sha256)
        throw new Error('captureImageIntegrityMismatch')
      return serve(bytes)
    }
    const location = await sign(row.storageKey,row.contentType,`inline; filename="capture.${CAPTURE_EXTENSIONS[row.contentType]}"`,60)
    return new Response(null,{ status:307,headers:{...headers,location} })
  }
}

export const privateCaptureDownload = createCaptureDownloads(pool)

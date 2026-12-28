import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { Pool } from 'pg'

/** A historical share retained in storage, not an owner-facing mint endpoint. */
export async function insertHistoricalCaptureShare(pool: Pick<Pool, 'query'>, captureId: string, creator: string) {
  const token = `mkc_${randomBytes(24).toString('base64url')}`
  await pool.query('INSERT INTO run_capture_shares(id,"captureId","tokenHash","createdBy") VALUES($1,$2,$3,$4)',
    [randomUUID(), captureId, createHash('sha256').update(token).digest('hex'), creator])
  return token
}

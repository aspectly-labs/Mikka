import { createHash } from 'node:crypto'

/** The token identifies ordered membership, not permission. Readers always
 * authorize and select the current attempts before comparing it. */
export function threadHistoryScopeKey(runIds: readonly string[]): string {
  const ids = runIds.join(',')
  // Keep existing short cursors valid. A 109th UUID exceeds the wire limit.
  return ids.length <= 4000 ? ids : 'v1:' + createHash('sha256').update(ids).digest('base64url')
}

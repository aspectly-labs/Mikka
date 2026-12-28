import { createHash } from 'node:crypto'

/** Bump when chatItems or chat snapshot projection (such as factoryFlow) changes.
 * Both the known version and continuation proofs must reject earlier cached snapshots. */
const COORDINATOR_CHAT_PROJECTION_VERSION = 6

/** Keep the existing 32-hex wire shape while binding opaque database hashes
 * (or the version's aggregate input) to the same chat projection contract. */
export function chatProjectionHash(value: string): string {
  return createHash('sha256').update(`coordinator-chat:${COORDINATOR_CHAT_PROJECTION_VERSION}|${value}`).digest('hex').slice(0, 32)
}

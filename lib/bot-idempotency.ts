import { createHash } from 'node:crypto'

const IDEMPOTENCY_KEY_HEADER = 'Idempotency-Key'
const IDEMPOTENCY_KEY_PATTERN = /^[\x20-\x7e]{1,255}$/

/** Read and validate an optional Stripe-style Idempotency-Key header.
 * Returns `undefined` when absent, `null` when present but malformed, or the valid key. */
export function readOptionalBotIdempotencyKey(headers: Pick<Headers, 'get'>): string | null | undefined {
  const raw = headers.get(IDEMPOTENCY_KEY_HEADER)
  if (raw === null) return undefined
  return raw.trim().length > 0 && IDEMPOTENCY_KEY_PATTERN.test(raw) ? raw : null
}

/** Deterministic RFC 4122 UUID scoped to (userId, workspaceId, idempotencyKey) for durable Postgres ON CONFLICT idempotency. */
export function deriveScopedBotRequestUuid(userId: string, workspaceId: string, key: string): string {
  const bytes = createHash('sha256')
    .update(`mikka:bot-create:v1\0${userId}\0${workspaceId.toLowerCase()}\0${key}`, 'utf8')
    .digest()
    .subarray(0, 16)
  bytes[6] = (bytes[6] & 0x0f) | 0x50
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

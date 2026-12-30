import { boundedBytes } from '@mikka/protocol/bounded-json'
import { z } from 'zod'
import { readEnv } from '@/lib/env/server'

const MAX_BODY_BYTES = 1_000_000
const payloadSchema = z.object({
  action: z.string().min(1).max(32),
  type: z.string().min(1).max(100),
  organizationId: z.string().min(1).max(128),
  webhookTimestamp: z.number().finite(),
  data: z.record(z.string(), z.unknown()),
}).passthrough()

const encoder = new TextEncoder()

async function verifyLinearSignature(rawBody: string, signature: string, secret: string) {
  if (!/^[a-f\d]{64}$/i.test(signature) || !secret) return false
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify'])
  const signatureBytes = Uint8Array.from({ length: 32 }, (_, index) => Number.parseInt(signature.slice(index * 2, index * 2 + 2), 16))
  return crypto.subtle.verify('HMAC', key, signatureBytes, encoder.encode(rawBody))
}

/** Null means the signature was valid but this event type is not consumed. */
export type LinearDelivery = { deliveryId: string; event: z.infer<typeof payloadSchema> } | null

export function isLinearOAuthRevocation(event: { type?: unknown; action?: unknown }) {
  return (event.type === 'OAuthAuthorization' || event.type === 'OAuthApp') &&
    typeof event.action === 'string' && ['remove', 'revoke', 'revoked'].includes(event.action)
}

const reject = (status: number, error: string) => Response.json({ error }, { status })

export async function verifyLinearWebhook(request: Request, secret = readEnv('LINEAR_WEBHOOK_SECRET')): Promise<{ ok: true; payload: LinearDelivery } | Response> {
  if (!secret) return reject(503, 'Webhook is not configured')
  const deliveryId = request.headers.get('linear-delivery')
  const eventHeader = request.headers.get('linear-event')
  const signature = request.headers.get('linear-signature')
  if (!deliveryId || deliveryId.length > 200 || !eventHeader || eventHeader.length > 100 || !signature) {
    return reject(400, 'Invalid Linear webhook headers')
  }
  const declaredSize = Number(request.headers.get('content-length'))
  if (Number.isFinite(declaredSize) && declaredSize > MAX_BODY_BYTES) {
    return reject(413, 'Webhook payload is too large')
  }
  if (!request.body) return reject(400, 'Invalid webhook JSON')
  const bytes = await boundedBytes(request.body, MAX_BODY_BYTES)
  if (!bytes) return reject(413, 'Webhook payload is too large')
  const rawBody = new TextDecoder().decode(bytes)
  if (!await verifyLinearSignature(rawBody, signature, secret)) {
    return reject(401, 'Invalid Linear webhook signature')
  }
  let body: unknown
  try { body = JSON.parse(rawBody) }
  catch { return reject(400, 'Invalid webhook JSON') }
  const parsed = payloadSchema.safeParse(body)
  if (!parsed.success || parsed.data.type !== eventHeader || Math.abs(Date.now() - parsed.data.webhookTimestamp) > 60_000) {
    return reject(401, 'Invalid or expired Linear webhook')
  }
  const supported = ['Issue', 'Comment', 'OAuthAuthorization', 'OAuthApp'].includes(parsed.data.type)
  return { ok: true, payload: supported ? { deliveryId, event: parsed.data } : null }
}

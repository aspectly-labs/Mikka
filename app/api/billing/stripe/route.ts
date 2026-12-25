import { RouteResponse } from '@/lib/server-runtime/server'
import { z, ZodError } from 'zod'
import { applyStripeEvent } from '@/lib/billing/service'
import { stripeConfig, verifyStripeSignature } from '@/lib/billing/stripe'
import {
  defineRoute,
  NO_STORE_PUBLIC_HEADERS,
  REQUEST_ID_HEADER,
  routeError,
} from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'
import * as requestLog from '@/lib/request-log'

const MAX_STRIPE_WEBHOOK_BYTES = 1_048_576
const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

const stripeEventSchema = z.object({
  id: z.string().min(1).max(255),
  type: z.string().min(1).max(255),
  data: z.object({
    object: z.record(z.string(), z.unknown()),
  }).loose(),
}).loose()

function webhookRequestId(request: Request): string {
  const active = typeof requestLog.currentRequestId === 'function' ? requestLog.currentRequestId() : undefined
  if (active) return active
  const incoming = request.headers.get(REQUEST_ID_HEADER)?.trim()
  if (incoming && SAFE_REQUEST_ID_RE.test(incoming)) return incoming
  return `req_${globalThis.crypto.randomUUID()}`
}

async function readBoundedWebhookText(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; reason: 'too_large' | 'invalid' }> {
  const contentLength = request.headers.get('content-length')
  if (contentLength !== null) {
    const parsed = Number(contentLength)
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      return { ok: false, reason: 'too_large' }
    }
  }
  if (!request.body) return { ok: true, text: '' }
  if (request.bodyUsed || request.body.locked) {
    return { ok: false, reason: 'invalid' }
  }
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    reader = request.body.getReader()
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      total += chunk.value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {
          // boundary-fallback: best-effort stream cancel after Stripe webhook payload exceeds maxBytes before returning 413
        })
        return { ok: false, reason: 'too_large' }
      }
      chunks.push(chunk.value)
    }
    const merged = new Uint8Array(new ArrayBuffer(total))
    let offset = 0
    for (const chunk of chunks) {
      merged.set(chunk, offset)
      offset += chunk.byteLength
    }
    return { ok: true, text: new TextDecoder('utf-8', { fatal: true }).decode(merged) }
  } catch {
    return { ok: false, reason: 'invalid' }
  } finally {
    try {
      reader?.releaseLock()
    } catch {
      // boundary-fallback: stream reader lock cleanup in finally must not mask webhook read result
    }
  }
}

/** Stripe webhook: subscription state, purchased points and refunds. Signature-checked. */
export const POST = defineRoute(
  {
    route: '/api/billing/stripe',
    auth: 'webhook-signature',
    origin: 'any',
    workspace: 'none',
    verifyWebhook: async request => {
      const requestId = webhookRequestId(request)
      const secret = stripeConfig()?.webhookSecret
      if (!secret) {
        return routeError(toMikkaErrorContract('RESOURCE_NOT_FOUND'), {
          requestId,
          headers: NO_STORE_PUBLIC_HEADERS,
        })
      }
      const raw = await readBoundedWebhookText(request, MAX_STRIPE_WEBHOOK_BYTES)
      if (!raw.ok) {
        return raw.reason === 'too_large'
          ? routeError(toMikkaErrorContract('MESSAGE_TOO_LONG'), {
              requestId,
              param: 'body',
              headers: NO_STORE_PUBLIC_HEADERS,
            })
          : routeError(toMikkaErrorContract('VALIDATION_ERROR'), {
              requestId,
              param: 'body',
              headers: NO_STORE_PUBLIC_HEADERS,
            })
      }
      if (!verifyStripeSignature(raw.text, request.headers.get('stripe-signature'), secret)) {
        return routeError(toMikkaErrorContract('VALIDATION_ERROR'), {
          requestId,
          param: 'stripe-signature',
          headers: NO_STORE_PUBLIC_HEADERS,
        })
      }
      return { ok: true, payload: raw.text }
    },
  },
  async ({ webhook, requestId }) => {
    try {
      const event = stripeEventSchema.parse(JSON.parse(webhook!))
      if (event.type === 'setup_intent.succeeded') {
        await (await import('@/lib/abuse/card')).applyCardSetup(event.data.object)
      } else if (event.type === 'checkout.session.completed' && event.data.object.mode === 'setup') {
        await (await import('@/lib/abuse/card')).applyCardCheckout(event.data.object)
      } else {
        await applyStripeEvent(event)
      }
    } catch (error) {
      // A malformed event is refused for good; anything else (the database) is a 500 so Stripe retries.
      if (!(error instanceof ZodError || error instanceof SyntaxError)) throw error
      console.error('[billing] webhook event rejected', { name: error.name, requestId })
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), {
        requestId,
        param: 'body',
        headers: NO_STORE_PUBLIC_HEADERS,
      })
    }
    return RouteResponse.json({ received: true }, { headers: NO_STORE_PUBLIC_HEADERS })
  },
)


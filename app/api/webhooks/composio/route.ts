import { afterJob } from '@/lib/background'
import { verifyComposioWebhook } from '@/lib/composio-webhook'
import { fireComposioAutomations } from '@/lib/schedules/runtime'
import { composioNotification } from '@/lib/suggestions/notification'
import { ingestNotifications } from '@/lib/suggestions/store'
import { defineRoute } from '@/lib/primitives/define-route'
import { readEnv } from '@/lib/env/server'

const noStore = { 'Cache-Control': 'no-store' }
type VerifiedComposio = Awaited<ReturnType<typeof verifyComposioWebhook>>

function composioDeliveryId(request: Request, verified: VerifiedComposio): string | null {
  const headerId = request.headers.get('webhook-id')?.trim()
  if (headerId) return headerId.slice(0, 256)
  const raw = verified.rawPayload as Record<string, unknown> | undefined
  const rawId = typeof raw?.id === 'string' && raw.id.trim()
    ? raw.id.trim()
    : typeof raw?.log_id === 'string' && raw.log_id.trim()
      ? raw.log_id.trim()
      : null
  return rawId ? rawId.slice(0, 256) : null
}

async function verify(request: Request) {
  const apiKey = readEnv('COMPOSIO_API_KEY')
  const verifySecret = readEnv('COMPOSIO_WEBHOOK_SECRET')
  if (!apiKey || !verifySecret) return new Response('Webhook is not configured.', { status: 503, headers: noStore })
  try {
    return { ok: true as const, payload: await verifyComposioWebhook(request, apiKey, verifySecret) }
  } catch {
    return new Response('Invalid webhook.', { status: 401, headers: noStore })
  }
}

export const POST = defineRoute<'webhook-signature', 'none', Record<string, string>, VerifiedComposio>(
  {
    route: '/api/webhooks/composio',
    auth: 'webhook-signature',
    origin: 'any',
    workspace: 'none',
    verifyWebhook: verify,
  },
  async ({ request, webhook: verified }) => {
    if (!verified) return new Response('Invalid webhook.', { status: 401, headers: noStore })
    const deliveryId = composioDeliveryId(request, verified)
    if (deliveryId) {
      try {
        await fireComposioAutomations(deliveryId, verified.payload)
      } catch (error) {
        console.error('Composio automation dispatch failed', error instanceof Error ? error.message : error)
        return new Response('Automation dispatch unavailable.', { status: 503, headers: noStore })
      }
    }
    // Trigger events from Gmail, Slack and Notion become suggestions; anything else is acknowledged.
    const notification = verified.payload.userId ? composioNotification(verified.payload) : null
    if (notification) {
      afterJob('after:composio-webhook', async () => {
        try { await ingestNotifications([notification]) }
        catch (error) { console.error('Composio suggestion ingest failed', error instanceof Error ? error.message : error) }
      })
    }
    return new Response(null, { status: 204, headers: noStore })
  },
)

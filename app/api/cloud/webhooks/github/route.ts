import { pool } from '@/lib/db'
import { cloudClient } from '@/lib/cloud-services/runtime'
import { createCloudGitHubReceiver, verifyCloudGitHubSignature } from '@/lib/github/cloud-webhook'
import { dispatchVerifiedGitHubWebhook, readGitHubWebhookBody } from '@/lib/github/webhook-dispatch'
import { defineRoute } from '@/lib/primitives/define-route'

const noStore = { 'Cache-Control': 'no-store' } as const

function webhookFailure(error: unknown) {
  console.error(JSON.stringify({ event: 'cloud_github_webhook_failed', causeName: error instanceof Error ? error.name : 'unknown' }))
  return new Response(null, { status: 503, headers: noStore })
}

export const POST = defineRoute(
  {
    auth: 'webhook-signature',
    origin: 'any',
    workspace: 'none',
    route: '/api/cloud/webhooks/github',
    verifyWebhook: async request => {
      try {
        const registration = await cloudClient.registration()
        if (!registration) return new Response(null, { status: 401, headers: noStore })
        const body = await readGitHubWebhookBody(request)
        if (body === null) return new Response(null, { status: 413, headers: noStore })
        const verifiedAt = Date.now()
        if (!verifyCloudGitHubSignature(body, request.headers.get('Mikka-Cloud-Signature'), registration.serverSecret, verifiedAt)) {
          return new Response(null, { status: 401, headers: noStore })
        }
        return { ok: true, payload: { registration, body, verifiedAt } }
      } catch (error) {
        return webhookFailure(error)
      }
    },
  },
  async ({ request, webhook }) => {
    const receive = createCloudGitHubReceiver({
      database: pool,
      registration: async () => webhook!.registration,
      readBody: async () => webhook!.body,
      async dispatch(event, rawBody, options) {
        const { emitCloudGitHubEvent } = await import('@/lib/github/eve-cloud-webhook')
        const eveSubscribed = options?.deliveryId ? await emitCloudGitHubEvent(event, rawBody, options.deliveryId) : false
        return dispatchVerifiedGitHubWebhook(event, rawBody, { ...options, eveSubscribed })
      },
      now: () => webhook!.verifiedAt,
    })
    try { return await receive(request) }
    catch (error) { return webhookFailure(error) }
  },
)

import { handleAutomationWebhook } from '@/lib/schedules/webhook-route'
import { DEFAULT_MAX_BODY_BYTES, defineRoute } from '@/lib/primitives/define-route'

/** An automation's webhook URL; lib/schedules/webhook-route.ts verifies the secret key before acting. */
export const POST = defineRoute<'public', 'none', { key: string }, unknown, undefined, 'optional'>(
  {
    route: '/api/webhooks/automations/[key]',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
    idempotency: 'optional',
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
  },
  async ({ request, params }) => handleAutomationWebhook(request, params.key),
)

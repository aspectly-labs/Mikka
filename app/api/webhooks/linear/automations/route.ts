import { defineRoute } from '@/lib/primitives/define-route'
import { verifyLinearWebhook, type LinearDelivery } from '@/lib/linear-sync/webhook'
import { deliverLinearWebhook } from '@/lib/linear-sync/webhook-delivery'

export const POST = defineRoute<'webhook-signature', 'none', Record<string, string>, LinearDelivery>(
  {
    route: '/api/webhooks/linear/automations',
    auth: 'webhook-signature',
    origin: 'any',
    workspace: 'none',
    verifyWebhook: verifyLinearWebhook,
  },
  ({ webhook }) => deliverLinearWebhook(webhook, 'forwarded'),
)

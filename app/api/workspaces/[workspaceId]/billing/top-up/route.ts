import { startNativePointsCheckout } from '@/lib/billing/native-points-checkout'
import { resolveStripeTopUpPrice } from '@/lib/billing/top-up-catalog'
import { billingTopUpCheckoutSelectionSchema } from '@/lib/billing/top-up-checkout-client'
import { defineRoute } from '@/lib/primitives/define-route'
import { readRequiredJsonBody, requireDeviceApiSession, wsGJsonResponse } from '@/lib/settings/device-policy-http'
import { WorkspaceError } from '@/lib/workspace-error'

/** Hosted top-up for an explicitly chosen native Stripe Price. Billing custody stays in the starter. */
export const POST = defineRoute<'human-session-only', 'admin', { workspaceId: string }>(
  {
    route: '/api/workspaces/[workspaceId]/billing/top-up',
    auth: 'human-session-only',
    workspace: 'admin',
    origin: 'same-origin-or-desktop',
    freshSession: true,
    workspaceId: ({ params }) => params.workspaceId,
  },
  ({ request, params, session, workspace }) => wsGJsonResponse(async () => {
    if (params.workspaceId?.toLowerCase() !== workspace.id.toLowerCase()) {
      throw new WorkspaceError('workspaceAccessDenied')
    }
    const actor = await requireDeviceApiSession(request, true, session)
    const selection = billingTopUpCheckoutSelectionSchema.parse(await readRequiredJsonBody(request))
    return startNativePointsCheckout(actor.user.id, workspace.id, selection, { resolvePrice: resolveStripeTopUpPrice })
  }),
)

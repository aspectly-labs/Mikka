import { z } from 'zod'
import { readNativePointsCheckoutStatus, startNativePointsCheckout } from '@/lib/billing/native-points-checkout'
import { resolveStripeTopUpPrice } from '@/lib/billing/top-up-catalog'
import { billingTopUpCheckoutStartSchema } from '@/lib/billing/top-up-checkout-client'
import { enterprisePrincipal } from '@/lib/enterprise/principal'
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
    existingWorkspaceOnly: true,
    workspaceId: ({ params }) => params.workspaceId,
  },
  ({ request, params, session, workspace }) => wsGJsonResponse(async () => {
    if (params.workspaceId?.toLowerCase() !== workspace.id.toLowerCase()) {
      throw new WorkspaceError('workspaceAccessDenied')
    }
    const actor = await requireDeviceApiSession(request, true, session)
    const { expectedActorId, ...selection } = billingTopUpCheckoutStartSchema.parse(await readRequiredJsonBody(request))
    if (expectedActorId !== actor.user.id) throw new WorkspaceError('workspaceAccessDenied')
    return startNativePointsCheckout(actor.user.id, workspace.id, selection, { resolvePrice: resolveStripeTopUpPrice })
  }),
)

const statusQuery = z.tuple([z.tuple([z.literal('requestId'), z.uuid()])])

/** Inspect one owned attempt without starting, binding or settling Checkout. */
export const GET = defineRoute<'human-session-only', 'admin', { workspaceId: string }>(
  {
    route: '/api/workspaces/[workspaceId]/billing/top-up',
    auth: 'human-session-only',
    workspace: 'admin',
    origin: 'same-origin-or-desktop',
    freshSession: true,
    disableRefresh: true,
    existingWorkspaceOnly: true,
    workspaceId: ({ params }) => params.workspaceId,
  },
  ({ request, params, session, workspace }) => wsGJsonResponse(async () => {
    if (params.workspaceId?.toLowerCase() !== workspace.id.toLowerCase()) {
      throw new WorkspaceError('workspaceAccessDenied')
    }
    const actor = await requireDeviceApiSession(request, false, session)
    const [[, requestId]] = statusQuery.parse([...new URL(request.url).searchParams])
    const principal = actor.user[enterprisePrincipal]
    if (principal?.kind !== 'session' || principal.sessionId !== actor.session.id) {
      throw new WorkspaceError('workspaceAccessDenied')
    }
    return readNativePointsCheckoutStatus(actor.user.id, workspace.id, { requestId, expectedActorId: actor.user.id }, { principal })
  }),
)

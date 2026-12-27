import { defineRoute } from '@/lib/primitives/define-route'
import { subscriptionAuthRequired, subscriptionUsage } from '@/lib/subscription-http'
import { subscriptionHTTPDependencies } from '@/lib/subscription-http-runtime'

export const maxDuration = 30
export const GET = defineRoute(
  { auth: 'session', origin: 'any', workspace: 'none', onAuthFailure: subscriptionAuthRequired },
  ({ request, session }) => subscriptionUsage(request, {
    ...subscriptionHTTPDependencies,
    session: async () => ({ userId: session.user.id, sessionId: session.session.id, tokenWorkspaceId: session.tokenWorkspaceId }),
  }),
)

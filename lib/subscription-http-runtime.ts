import 'server-only'
import { getApiSession } from './api-auth'
import type { SubscriptionHTTPDependencies } from './subscription-http'
import { authorizeSubscriptionWorkspace, subscriptionRuntime } from './subscription-runtime'

export const subscriptionHTTPDependencies: SubscriptionHTTPDependencies = {
  session: async request => {
    const session = await getApiSession({ headers: request.headers })
    return session ? { userId: session.user.id, sessionId: session.session.id, tokenWorkspaceId: session.tokenWorkspaceId } : null
  },
  workspace: authorizeSubscriptionWorkspace,
  service: custodyOnly => subscriptionRuntime(false, custodyOnly)
}

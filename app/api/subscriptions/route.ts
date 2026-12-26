import type { z } from 'zod'
import { freshSessionRoute } from '@/lib/fresh-session'
import { defineRoute, routeError } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'
import {
  SUBSCRIPTION_MAX_BODY_BYTES,
  subscriptionActionBodySchema,
  subscriptionAuthRequired,
  subscriptionHeaders,
  subscriptionHTTP,
  subscriptionList,
} from '@/lib/subscription-http'
import { subscriptionHTTPDependencies } from '@/lib/subscription-http-runtime'
import { selectedWorkspaceId } from '@/lib/workspace-selection'

export const maxDuration = 60

const subscriptionOriginRefused = () => Response.json({ error: 'request_refused' }, { status: 403, headers: subscriptionHeaders })
const subscriptionWorkspaceDenied = () => Response.json({ error: 'workspaceAccessDenied' }, { status: 403, headers: subscriptionHeaders })

type SubscriptionActionBody = z.infer<typeof subscriptionActionBodySchema>

function extractWorkspaceQuery({ request }: { request: Request }): string | undefined {
  const all = new URL(request.url).searchParams.getAll('workspace')
  if (all.length !== 1) return undefined
  return selectedWorkspaceId(all[0]) ?? undefined
}

const POSTBody = defineRoute<'session', 'pat-scoped', Record<string, string>, unknown, SubscriptionActionBody>(
  {
    route: '/api/subscriptions',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'pat-scoped',
    freshSession: true,
    write: true,
    maxBodyBytes: SUBSCRIPTION_MAX_BODY_BYTES,
    bodySchema: subscriptionActionBodySchema,
    onOriginFailure: subscriptionOriginRefused,
    onAuthFailure: subscriptionAuthRequired,
    onWorkspaceError: subscriptionWorkspaceDenied,
  },
  ({ request, session, body, assertWorkspaceAllowed }) => {
    if ('workspaceId' in body) {
      assertWorkspaceAllowed(body.workspaceId)
    }
    return subscriptionHTTP({
      ...subscriptionHTTPDependencies,
      session: async () => ({ userId: session.user.id, sessionId: session.session.id, tokenWorkspaceId: session.tokenWorkspaceId }),
    })(request, body)
  },
)

export const GET = defineRoute<'session', 'pat-scoped'>(
  {
    route: '/api/subscriptions',
    auth: 'session',
    origin: 'any',
    workspace: 'pat-scoped',
    workspaceId: extractWorkspaceQuery,
    onAuthFailure: subscriptionAuthRequired,
    onWorkspaceError: subscriptionWorkspaceDenied,
  },
  ({ request, session, requestId }) => {
    const all = new URL(request.url).searchParams.getAll('workspace')
    if (all.length !== 1 || !selectedWorkspaceId(all[0])) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), {
        requestId,
        param: 'workspace',
        headers: subscriptionHeaders,
      })
    }
    return subscriptionList(request, {
      ...subscriptionHTTPDependencies,
      session: async () => ({ userId: session.user.id, sessionId: session.session.id, tokenWorkspaceId: session.tokenWorkspaceId }),
    })
  },
)

// Credentials, permissions, money and deletion: the session is read from the database, not the cookie cache.
export const POST = freshSessionRoute(POSTBody)

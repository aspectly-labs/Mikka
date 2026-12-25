import { z } from 'zod'
import { subscriptionRouteSchema } from '@mikka/protocol/subscription'
import { freshSessionRoute } from '@/lib/fresh-session'
import { defineRoute, routeError } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'
import { subscriptionHTTP, subscriptionList } from '@/lib/subscription-http'
import { subscriptionHTTPDependencies } from '@/lib/subscription-http-runtime'
import { selectedWorkspaceId } from '@/lib/workspace-selection'

export const maxDuration = 60

const subscriptionHeaders = { 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' } as const
const subscriptionAuthRequired = () => Response.json({ error: 'auth_required' }, { status: 401, headers: subscriptionHeaders })
const subscriptionOriginRefused = () => Response.json({ error: 'request_refused' }, { status: 403, headers: subscriptionHeaders })
const subscriptionWorkspaceDenied = () => Response.json({ error: 'workspaceAccessDenied' }, { status: 403, headers: subscriptionHeaders })

const uuid = z.uuid()
const oauthState = z.string().regex(/^[A-Za-z0-9_-]{43}$/)

const subscriptionActionBodySchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('connect'), workspaceId: uuid, provider: z.enum(['codex', 'claude']), redirect: z.literal('code').optional() }).strict(),
  z.object({ action: z.literal('reconnect'), connectionId: uuid, revision: z.number().int().positive(), redirect: z.literal('code').optional() }).strict(),
  z.object({ action: z.literal('resume'), connectionId: uuid }).strict(),
  z.object({ action: z.literal('poll'), connectionId: uuid, state: oauthState }).strict(),
  z.object({ action: z.literal('callback'), connectionId: uuid, state: oauthState, callbackUrl: z.string().min(1).max(8192) }).strict(),
  z.object({ action: z.enum(['status', 'disconnect', 'recover']), connectionId: uuid, revision: z.number().int().positive().optional() }).strict(),
  z.object({ action: z.literal('remove'), connectionId: uuid, revision: z.number().int().positive() }).strict(),
  z.object({ action: z.literal('pause'), connectionId: uuid, paused: z.boolean() }).strict(),
  z.object({ action: z.literal('clone'), connectionId: uuid, ownerId: z.string().min(1).max(128), workspaceId: uuid }).strict(),
  z.object({ action: z.literal('bind'), connectionId: uuid, revision: z.number().int().positive(), consumerId: z.string().min(1).max(128), route: subscriptionRouteSchema.exclude(['openai_siwc']), modelId: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/) }).strict(),
])

type SubscriptionActionBody = z.infer<typeof subscriptionActionBodySchema>

function extractWorkspaceQuery({ request }: { request: Request }): string | undefined {
  const all = new URL(request.url).searchParams.getAll('workspace')
  if (all.length !== 1) return undefined
  return selectedWorkspaceId(all[0]) ?? undefined
}

function replayValidatedJsonRequest(request: Request, body: SubscriptionActionBody): Request {
  const headers = new Headers(request.headers)
  headers.delete('content-length')
  return new Request(request.url, {
    method: request.method,
    headers,
    body: JSON.stringify(body),
    signal: request.signal,
  })
}

const POSTBody = defineRoute<'session', 'pat-scoped', Record<string, string>, unknown, SubscriptionActionBody>(
  {
    route: '/api/subscriptions',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'pat-scoped',
    freshSession: true,
    write: true,
    maxBodyBytes: 12_000,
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
    })(replayValidatedJsonRequest(request, body))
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

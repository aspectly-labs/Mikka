import { pool } from '@/lib/db'
import { createConnectIntent, loopbackStart, readConnectIntent } from '@/lib/github/connect-intent'
import { connectIntentDenial, hasPatAuthorizationHeader, isPatSession } from '@/lib/http-security'
import { defineRoute, routeJson } from '@/lib/primitives/define-route'

/** The desktop app's Link GitHub: a one-time token naming the app's own account, for the browser it opens. */
export const POST = defineRoute(
  {
    route: '/api/integrations/github/connect/intent',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
  },
  async ({ request, session }) => {
    const error = connectIntentDenial(request, session)
    if (error) return routeJson({ error }, 403)
    // A desktop app with a loopback return sends where to return and S256 of its own verifier; an older one sends nothing.
    const body = await request.json().catch(() => null) as { loopback?: unknown } | null
    return routeJson(await createConnectIntent(pool, session.user.id, new Date(), loopbackStart(body?.loopback)))
  },
)

/** Where that link stands, for the app that started it or for a browser signed in as another account. */
export const GET = defineRoute(
  {
    route: '/api/integrations/github/connect/intent',
    auth: 'session',
    origin: 'any',
    workspace: 'none',
  },
  async ({ request, session }) => {
    if (hasPatAuthorizationHeader(request) || isPatSession(session)) return routeJson({ error: 'sessionRequired' }, 403)
    const token = new URL(request.url).searchParams.get('token') ?? ''
    return routeJson(await readConnectIntent(pool, token, session.user.id))
  },
)

import { pool } from '@/lib/db'
import { createConnectIntent, loopbackStart, readConnectIntent } from '@/lib/github/connect-intent'
import { sameOriginMutationAllowed } from '@/lib/http-security'
import { githubSessionRequired } from '../../repositories/request'
import { DEFAULT_MAX_BODY_BYTES, defineRoute, routeJson } from '@/lib/primitives/define-route'
import { readJsonBodyResult } from '@/lib/primitives/http-body'

/** The desktop app's Link GitHub: a one-time token naming the app's own account, for the browser it opens. */
export const POST = defineRoute(
  {
    route: '/api/integrations/github/connect/intent',
    auth: 'human-session-only',
    onAuthFailure: githubSessionRequired,
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
  },
  async ({ request, session }) => {
    if (!sameOriginMutationAllowed(request, { allowNativeWithoutOrigin: true })) return routeJson({ error: 'originNotAllowed' }, 403)
    // A desktop app with a loopback return sends where to return and S256 of its own verifier; an older one sends nothing.
    const rawBody = await readJsonBodyResult(request)
    const body = rawBody.ok && rawBody.value && typeof rawBody.value === 'object'
      ? rawBody.value as { loopback?: unknown }
      : null
    return routeJson(await createConnectIntent(pool, session.user.id, new Date(), loopbackStart(body?.loopback)))
  },
)

/** Where that link stands, for the app that started it or for a browser signed in as another account. */
export const GET = defineRoute(
  {
    route: '/api/integrations/github/connect/intent',
    auth: 'human-session-only',
    onAuthFailure: githubSessionRequired,
    origin: 'any',
    workspace: 'none',
  },
  async ({ request, session }) => {
    const token = new URL(request.url).searchParams.get('token') ?? ''
    return routeJson(await readConnectIntent(pool, token, session.user.id))
  },
)

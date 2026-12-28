import { RouteResponse } from '@/lib/server-runtime/server'
import { z } from 'zod'
import { authBaseURL } from '@/lib/auth'
import { BASE_PATH } from '@/lib/base-path'
import { pool } from '@/lib/db'
import { getComposio } from '@/lib/composio'
import { isComposioCallbackVerifierConfigured } from '@/lib/composio-config'
import { isToolkitSlug, TOOLKIT_SLUG } from '@/lib/composio-accounts'
import { composioLoopback, createComposioConnectIntent } from '@/lib/composio-connect-intent'
import { isCredentialScheme } from '@/lib/plugins/connect-kind'
import { composioAppDetailSource, readAppDetail } from '@/lib/plugins/app-detail'
import { listComposioPages } from '@/lib/composio-pagination'
import { assertCatalogToolkit, composioToolkitLister, composioToolkitRetriever } from '@/lib/plugins/catalog'
import { PluginError } from '@/lib/plugins/contracts'
import { defineRoute } from '@/lib/primitives/define-route'

/** Web and native clients request one provider connection for the signed-in account.
 * The system browser must authenticate as that same person before a provider link is created. */
const scope = { loopback: z.unknown().optional(), scheme: z.string().refine(isCredentialScheme).optional() }
const intentSchema = z.union([
  z.object({ ...scope, toolkit: z.string().regex(TOOLKIT_SLUG) }).strict(),
  z.object({ ...scope, accountId: z.string().trim().min(1).max(255) }).strict(),
])

// A credential flow: the session is read from the database, not the cookie cache.
export const POST = defineRoute(
  {
    route: '/api/integrations/composio/connect/intent',
    auth: 'human-session-only',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
  },
  async ({ request, session }) => {
    if (request.headers.get('origin') !== new URL(request.url).origin) {
      return RouteResponse.json({ error: 'originNotAllowed' }, { status: 403 })
    }
    let raw: unknown
    try {
      raw = await request.json()
    } catch {
      return RouteResponse.json({ error: 'invalidIntegration' }, { status: 400 })
    }
    const parsed = intentSchema.safeParse(raw)
    if (!parsed.success) return RouteResponse.json({ error: 'invalidIntegration' }, { status: 400 })
    const body = parsed.data
    const loopback = body.loopback === undefined && body.scheme ? { returnTo: '/settings?section=integrations', returnState: null } : composioLoopback(body.loopback)
    if (!loopback) return RouteResponse.json({ error: 'invalidIntegration' }, { status: 400 })
    const composio = getComposio()
    if (!composio) return RouteResponse.json({ error: 'composioNotConfigured' }, { status: 503 })
    if (!isComposioCallbackVerifierConfigured(authBaseURL, BASE_PATH)) return RouteResponse.json({ error: 'callbackVerifierNotConfigured' }, { status: 503 })
    try {
      // Reconnect names the account it replaces, verified as the person's own.
      const replacing = 'accountId' in body
        ? (await listComposioPages(cursor => composio.connectedAccounts.list({ userIds: [session.user.id], cursor }))).find(item => item.id === body.accountId && isToolkitSlug(item.toolkit.slug))
        : undefined
      if ('accountId' in body && !replacing) return RouteResponse.json({ error: 'integrationNotFound' }, { status: 404 })
      const toolkit = 'toolkit' in body ? body.toolkit : replacing!.toolkit.slug
      let authConfigId: string | undefined
      if (body.scheme && isCredentialScheme(body.scheme)) {
        const { credentialAuthConfig } = await import('@/lib/plugins/credential-connect-server')
        const detail = await readAppDetail(composioAppDetailSource(composio), toolkit)
        if (detail.auth.kind !== 'credentials' || !detail.auth.schemes.includes(body.scheme)) throw new PluginError('integrationToolkitNotSupported', 400)
        authConfigId = await credentialAuthConfig(composio, toolkit, body.scheme)
      } else if ('toolkit' in body) await assertCatalogToolkit(composioToolkitLister(composio), toolkit, 'managed', composioToolkitRetriever(composio))
      const intent = await createComposioConnectIntent(pool, {
        userId: session.user.id, toolkit, replaceAccountId: replacing?.id ?? null, ...loopback, ...(authConfigId ? { authConfigId } : {}),
      })
      return RouteResponse.json(intent, { headers: { 'Cache-Control': 'no-store' } })
    } catch (error) {
      if (error instanceof PluginError) return RouteResponse.json({ error: error.code }, { status: error.status })
      return RouteResponse.json({ error: 'integrationStartFailed' }, { status: 502 })
    }
  },
)

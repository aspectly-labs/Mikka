import { getComposio } from '@/lib/composio'
import { isComposioToolkitSlug } from '@/lib/composio-accounts'
import { listActiveComposioAccounts, listComposioTriggerTypes } from '@/lib/composio-triggers'
import { readEnv } from '@/lib/env/server'
import { pluginActor } from '@/lib/plugins/actor'
import { defineRoute, routeError } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'

const NO_STORE_HEADERS = { 'Cache-Control': 'private, no-store' }
const MAX_REQUESTED_TOOLKITS = 20

function parseToolkitsQuery(request: Request): { ok: true; toolkits: string[] | null } | { ok: false } {
  const raw = new URL(request.url).searchParams.get('toolkits')
  if (raw === null || raw.trim() === '') return { ok: true, toolkits: null }
  const parts = raw.split(',').map(part => part.trim())
  if (parts.some(part => !isComposioToolkitSlug(part))) return { ok: false }
  const unique = [...new Set(parts)]
  if (unique.length > MAX_REQUESTED_TOOLKITS) return { ok: false }
  return { ok: true, toolkits: unique }
}

/** Trigger types available for the automation trigger picker, scoped to requested or connected Composio toolkits. */
export const GET = defineRoute(
  {
    route: '/api/integrations/composio/triggers',
    auth: 'session',
    origin: 'any',
    workspace: 'none',
  },
  async ({ request, session, requestId }) => {
    const userId = await pluginActor(request, {}, session)
    const parsed = parseToolkitsQuery(request)
    if (!parsed.ok) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), {
        requestId,
        param: 'toolkits',
        headers: NO_STORE_HEADERS,
      })
    }
    const composio = getComposio()
    const webhookConfigured = Boolean(composio && readEnv('COMPOSIO_WEBHOOK_SECRET'))
    if (!composio) {
      return Response.json({ configured: false, webhookConfigured: false, triggers: [] }, { headers: NO_STORE_HEADERS })
    }
    try {
      const toolkits = parsed.toolkits
        ?? [...new Set((await listActiveComposioAccounts(composio, userId)).map(account => account.toolkit))]
      if (!toolkits.length) {
        return Response.json({ configured: true, webhookConfigured, triggers: [] }, { headers: NO_STORE_HEADERS })
      }
      const triggers = await listComposioTriggerTypes(composio, toolkits)
      return Response.json({ configured: true, webhookConfigured, triggers }, { headers: NO_STORE_HEADERS })
    } catch (error) {
      console.error('Composio triggers lookup failed', error instanceof Error ? error.message : error)
      return routeError(toMikkaErrorContract('UPSTREAM_UNAVAILABLE'), { requestId, headers: NO_STORE_HEADERS })
    }
  },
)

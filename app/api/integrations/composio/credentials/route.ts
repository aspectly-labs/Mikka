import { getComposio } from '@/lib/composio'
import { pluginActor } from '@/lib/plugins/actor'
import { pluginBody, pluginResponse } from '@/lib/plugins/http'
import { PluginError } from '@/lib/plugins/contracts'
import { connectWithCredentials, credentialConnectInput } from '@/lib/plugins/credential-connect'
import { credentialConnectDeps } from '@/lib/plugins/credential-connect-server'
import { defineRoute } from '@/lib/primitives/define-route'
import { pool } from '@/lib/db'
import { ownerIntegrationSettingsChanged } from '@/lib/live/lists'

/**
 * Connects an app with the person's own credentials (an API key, a token, a
 * login). The values go to Composio only; the response is the new account id,
 * never the values, and nothing about them is logged.
 */
export const POST = defineRoute(
  {
    route: '/api/integrations/composio/credentials',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, session }) => pluginResponse(async () => {
    const userId = await pluginActor(request, {}, session)
    const body = await pluginBody(request, credentialConnectInput)
    const client = getComposio()
    if (!client) throw new PluginError('composioNotConfigured', 503)
    const result = await connectWithCredentials(credentialConnectDeps(client), userId, body)
    await ownerIntegrationSettingsChanged(pool, userId)
    return result
  }, 201),
)

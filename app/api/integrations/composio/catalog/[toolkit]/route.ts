import { getComposio } from '@/lib/composio'
import { pluginActor } from '@/lib/plugins/actor'
import { pluginResponse } from '@/lib/plugins/http'
import { composioAppDetailSource, readAppDetail } from '@/lib/plugins/app-detail'
import { PluginError } from '@/lib/plugins/contracts'
import { defineRoute } from '@/lib/primitives/define-route'

/** One store app's page: Composio's description, tools and facts. Needs a signed-in person, not a connected account. */
export const GET = defineRoute<'session','none',{ toolkit: string }>(
  {
    route: '/api/integrations/composio/catalog/[toolkit]',
    auth: 'session',
    origin: 'any',
    workspace: 'none',
  },
  ({ request, params: { toolkit }, session }) => pluginResponse(async () => {
    await pluginActor(request, {}, session)
    const client = getComposio()
    if (!client) throw new PluginError('composioNotConfigured', 503)
    return readAppDetail(composioAppDetailSource(client), toolkit)
  }),
)

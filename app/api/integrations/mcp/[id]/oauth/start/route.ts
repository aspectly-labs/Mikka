import { pluginActor } from '@/lib/plugins/actor'
import { pluginBody, pluginResponse, pluginUuidParam } from '@/lib/plugins/http'
import { mcpOAuthStart } from '@/lib/plugins/connection-contracts'
import { mcpConnections } from '@/lib/plugins/runtime'
import { defineRoute } from '@/lib/primitives/define-route'

export const POST = defineRoute<'session','none',{ id: string }>(
  {
    route: '/api/integrations/mcp/[id]/oauth/start',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, params, session }) => pluginResponse(async () => {
    const userId = await pluginActor(request, { humanOnly: true }, session)
    await pluginBody(request, mcpOAuthStart)
    const id = pluginUuidParam(params, 'id')
    const result = await mcpConnections.oauth.start(userId, id)
    return result.authorizationUrl ? result : mcpConnections.check(userId, id)
  }),
)

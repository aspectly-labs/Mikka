import { z } from 'zod'
import { pluginActor } from '@/lib/plugins/actor'
import { pluginResponse, pluginUuidParam } from '@/lib/plugins/http'
import { mcpConnections } from '@/lib/plugins/runtime'
import { PluginError } from '@/lib/plugins/contracts'
import { defineRoute } from '@/lib/primitives/define-route'

export const GET = defineRoute<'session','none',{ id: string }>(
  {
    route: '/api/integrations/mcp/[id]/oauth/callback',
    auth: 'session',
    origin: 'any',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, params, session }) => pluginResponse(async () => {
    const userId = await pluginActor(request, { humanOnly: true }, session)
    const query = new URL(request.url).searchParams
    const input = z.object({ code: z.string().min(1).max(4096), state: z.string().min(1).max(256), issuer: z.string().max(2048).optional() }).safeParse({
      code: query.get('code'), state: query.get('state'), issuer: query.get('iss') ?? undefined,
    })
    if (!input.success) throw new PluginError('mcpOAuthStateInvalid', 400)
    const id = pluginUuidParam(params, 'id')
    await mcpConnections.oauth.callback(userId, id, input.data)
    return mcpConnections.check(userId, id)
  }),
)

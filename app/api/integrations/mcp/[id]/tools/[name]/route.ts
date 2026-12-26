import { pluginActor } from '@/lib/plugins/actor'
import { pluginBody, pluginResponse, pluginUuidParam } from '@/lib/plugins/http'
import { mcpToolName, mcpToolSetting } from '@/lib/plugins/connection-contracts'
import { mcpConnections } from '@/lib/plugins/runtime'
import { PluginError } from '@/lib/plugins/contracts'
import { defineRoute } from '@/lib/primitives/define-route'

export const PATCH = defineRoute<'session','none',{ id: string; name: string }>(
  {
    route: '/api/integrations/mcp/[id]/tools/[name]',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, params, session }) => pluginResponse(async () => {
    const userId = await pluginActor(request, { humanOnly: true }, session)
    const name = mcpToolName.safeParse(params.name)
    if (!name.success) throw new PluginError('invalidPluginInput', 400)
    const { enabled, ...options } = await pluginBody(request, mcpToolSetting)
    return mcpConnections.setTool(userId, pluginUuidParam(params, 'id'), name.data, enabled, options)
  }),
)

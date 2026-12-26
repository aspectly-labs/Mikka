import { pluginActor } from '@/lib/plugins/actor'
import { pluginBody, pluginResponse, pluginUuidParam } from '@/lib/plugins/http'
import { mcpToolName, mcpToolSetting } from '@/lib/plugins/connection-contracts'
import { PluginError } from '@/lib/plugins/contracts'
import { workspaceMcpServers } from '@/lib/plugins/runtime'
import { defineRoute } from '@/lib/primitives/define-route'

type Params = { workspaceId: string; serverId: string; name: string }

// One switch for every member's threads; any member may change it (Capy).
export const PATCH = defineRoute<'session','none',Params>(
  { route: '/api/workspaces/[workspaceId]/mcp-servers/[serverId]/tools/[name]', auth: 'session', origin: 'same-origin-or-desktop', workspace: 'none', freshSession: true },
  ({ request, params, session }) => pluginResponse(async () => {
    const userId = await pluginActor(request, { humanOnly: true }, session)
    const name = mcpToolName.safeParse(params.name)
    if (!name.success) throw new PluginError('invalidPluginInput', 400)
    const { enabled, ...options } = await pluginBody(request, mcpToolSetting)
    return workspaceMcpServers.setTool(userId, pluginUuidParam(params, 'workspaceId'), pluginUuidParam(params, 'serverId'), name.data, enabled, options)
  }),
)

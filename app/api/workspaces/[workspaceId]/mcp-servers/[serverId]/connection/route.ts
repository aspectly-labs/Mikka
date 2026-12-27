import { pluginActor } from '@/lib/plugins/actor'
import { pluginBody, pluginResponse, pluginUuidParam } from '@/lib/plugins/http'
import { mcpOAuthStart } from '@/lib/plugins/connection-contracts'
import { workspaceMcpServers } from '@/lib/plugins/runtime'
import { defineRoute } from '@/lib/primitives/define-route'

type Params = { workspaceId: string; serverId: string }

const route = '/api/workspaces/[workspaceId]/mcp-servers/[serverId]/connection'
// Capy's Connect: signs in the workspace's one account ("shared") or the caller's own ("member").
export const POST = defineRoute<'session','none',Params>(
  { route, auth: 'session', origin: 'same-origin-or-desktop', workspace: 'none', freshSession: true },
  ({ request, params, session }) => pluginResponse(async () => {
    const userId = await pluginActor(request, { humanOnly: true }, session)
    await pluginBody(request, mcpOAuthStart)
    return workspaceMcpServers.connect(userId, pluginUuidParam(params, 'workspaceId'), pluginUuidParam(params, 'serverId'))
  }),
)
// Disconnect: the caller's own account ("member"), or the workspace's ("shared").
export const DELETE = defineRoute<'session','none',Params>(
  { route, auth: 'session', origin: 'same-origin-or-desktop', workspace: 'none', freshSession: true },
  ({ request, params, session }) => pluginResponse(async () => {
    const userId = await pluginActor(request, { humanOnly: true }, session)
    return workspaceMcpServers.disconnect(userId, pluginUuidParam(params, 'workspaceId'), pluginUuidParam(params, 'serverId'))
  }),
)

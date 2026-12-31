import { z } from 'zod'
import { pluginActor } from '@/lib/plugins/actor'
import { pluginResponse } from '@/lib/plugins/http'
import { parseUiResourceUri } from '@/lib/plugins/mcp-apps'
import { workspaceMcpServers } from '@/lib/plugins/runtime'
import { defineRoute, routeError } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'

type Params = { workspaceId: string; serverId: string }

/** Fetch a SEP-1865 `ui://` resource from a Workspace MCP server for an active member (never reads Personal servers). */
export const GET = defineRoute<'human-session-only', 'none', Params>(
  {
    route: '/api/workspaces/[workspaceId]/mcp-servers/[serverId]/resources',
    auth: 'human-session-only',
    origin: 'any',
    workspace: 'none',
    freshSession: true,
  },
  async ({ request, params, session, requestId }) => {
    const workspaceId = z.uuid().safeParse(params.workspaceId)
    if (!workspaceId.success) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'workspaceId' })
    }
    const serverId = z.uuid().safeParse(params.serverId)
    if (!serverId.success) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'serverId' })
    }
    return pluginResponse(async () => {
      const userId = await pluginActor(request, { humanOnly: true }, session)
      const uri = parseUiResourceUri(new URL(request.url).searchParams.get('uri'))
      return workspaceMcpServers.readResource(userId, workspaceId.data, serverId.data, uri)
    })
  },
)

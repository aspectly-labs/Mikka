import { pluginActor } from '@/lib/plugins/actor'
import { pluginResponse, pluginUuidParam } from '@/lib/plugins/http'
import { parseUiResourceUri } from '@/lib/plugins/mcp-apps'
import { mcpConnections } from '@/lib/plugins/runtime'
import { defineRoute } from '@/lib/primitives/define-route'

/** Fetch a SEP-1865 `ui://` resource from the authenticated owner's Personal MCP server only (ADR 2026-11-27-1700). */
export const GET = defineRoute<'human-session-only', 'none', { id: string }>(
  {
    route: '/api/integrations/mcp/[id]/resources',
    auth: 'human-session-only',
    origin: 'any',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, params, session }) => pluginResponse(async () => {
    const userId = await pluginActor(request, { humanOnly: true }, session)
    const serverId = pluginUuidParam(params, 'id')
    const uri = parseUiResourceUri(new URL(request.url).searchParams.get('uri'))
    return mcpConnections.readResource(userId, serverId, uri)
  }),
)

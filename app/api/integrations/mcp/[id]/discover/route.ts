import { z } from 'zod'
import { pluginActor } from '@/lib/plugins/actor'
import { pluginResponse } from '@/lib/plugins/http'
import { discoverMcpToolsSchema, type DiscoverMcpToolsInput } from '@/lib/plugins/mcp-schema'
import { mcpDiscovery } from '@/lib/plugins/runtime'
import { defineRoute, routeError } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'

type Params = { id: string }

/** Discovers tools from a connected personal or workspace MCP server with timeout and safe schema normalization. */
export const POST = defineRoute<'human-session-only', 'none', Params, unknown, DiscoverMcpToolsInput, 'optional'>(
  {
    route: '/api/integrations/mcp/[id]/discover',
    auth: 'human-session-only',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
    idempotency: 'optional',
    maxBodyBytes: 16_000,
    bodySchema: discoverMcpToolsSchema,
  },
  async ({ request, params, session, requestId, body }) => {
    const serverId = z.uuid().safeParse(params.id)
    if (!serverId.success) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'id' })
    }
    return pluginResponse(async () => {
      const userId = await pluginActor(request, { humanOnly: true }, session)
      return mcpDiscovery.discoverTools(userId, serverId.data, body)
    })
  },
)

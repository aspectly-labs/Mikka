import { z } from 'zod'
import { pluginActor } from '@/lib/plugins/actor'
import { pluginResponse } from '@/lib/plugins/http'
import { importWorkspaceMcpJson, mcpJsonImportBodySchema, type McpJsonImportInput } from '@/lib/plugins/mcp-import'
import { workspaceMcpServers } from '@/lib/plugins/runtime'
import { defineRoute, routeError } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'

type Params = { workspaceId: string }

/** Imports `.mcp.json` (`{ mcpServers }`) remote entries into a shared Workspace's MCP server list. */
export const POST = defineRoute<'human-session-only', 'none', Params, unknown, McpJsonImportInput, 'optional'>(
  {
    route: '/api/workspaces/[workspaceId]/mcp-servers/import',
    auth: 'human-session-only',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
    idempotency: 'optional',
    maxBodyBytes: 64_000,
    bodySchema: mcpJsonImportBodySchema,
  },
  async ({ request, params, session, requestId, body }) => {
    const workspaceId = z.uuid().safeParse(params.workspaceId)
    if (!workspaceId.success) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'workspaceId' })
    }
    return pluginResponse(async () => {
      const userId = await pluginActor(request, { humanOnly: true }, session)
      return importWorkspaceMcpJson(userId, workspaceId.data, body, workspaceMcpServers)
    })
  },
)

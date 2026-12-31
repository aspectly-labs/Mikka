import { pluginActor } from '@/lib/plugins/actor'
import { pluginResponse } from '@/lib/plugins/http'
import { importPersonalMcpJson, mcpJsonImportBodySchema, type McpJsonImportInput } from '@/lib/plugins/mcp-import'
import { personalPlugins } from '@/lib/plugins/runtime'
import { defineRoute } from '@/lib/primitives/define-route'

/** Imports `.mcp.json` (`{ mcpServers }`) entries into the signed-in user's account-wide Personal MCP list. */
export const POST = defineRoute<'human-session-only', 'none', Record<string, never>, unknown, McpJsonImportInput, 'optional'>(
  {
    route: '/api/integrations/mcp/import',
    auth: 'human-session-only',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
    idempotency: 'optional',
    maxBodyBytes: 64_000,
    bodySchema: mcpJsonImportBodySchema,
  },
  async ({ request, session, body }) => pluginResponse(async () => {
    const userId = await pluginActor(request, { humanOnly: true }, session)
    return importPersonalMcpJson(userId, body, personalPlugins)
  }),
)

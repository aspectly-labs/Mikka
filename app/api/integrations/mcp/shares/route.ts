import { pluginActor } from '@/lib/plugins/actor'
import { PluginError } from '@/lib/plugins/contracts'
import { pluginResponse } from '@/lib/plugins/http'
import { defineRoute } from '@/lib/primitives/define-route'

// Personal MCP servers are not shareable (decision 2026-11-27-1700). One-release shim for clients
// built before sharing was retired: the same human-session guard, then 410 without touching storage.
// Remove once hosted UI no longer calls PATCH /api/integrations/mcp/shares.
export const PATCH = defineRoute(
  {
    route: '/api/integrations/mcp/shares',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, session }) => pluginResponse(async () => {
    await pluginActor(request, { humanOnly: true }, session)
    throw new PluginError('mcpSharingRetired', 410)
  }),
)

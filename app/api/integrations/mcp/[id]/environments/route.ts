import { z } from 'zod'
import { pluginActor } from '@/lib/plugins/actor'
import { pluginResponse } from '@/lib/plugins/http'
import { mcpEnvironmentSettings } from '@/lib/plugins/connection-contracts'
import { mcpConnections } from '@/lib/plugins/runtime'
import { defineRoute, routeError } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'

type McpEnvironmentBody = z.infer<typeof mcpEnvironmentSettings>

export const PATCH = defineRoute<'human-session-only', 'none', { id: string }, unknown, McpEnvironmentBody, 'optional'>(
  {
    route: '/api/integrations/mcp/[id]/environments',
    auth: 'human-session-only',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
    write: true,
    idempotency: 'optional',
    maxBodyBytes: 16_000,
    bodySchema: mcpEnvironmentSettings,
  },
  async ({ request, params, session, requestId, body }) => {
    const serverId = z.uuid().safeParse(params.id)
    if (!serverId.success) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'id' })
    }
    return pluginResponse(async () => {
      const userId = await pluginActor(request, { humanOnly: true }, session)
      return mcpConnections.setEnvironments(userId, serverId.data, body)
    })
  },
)

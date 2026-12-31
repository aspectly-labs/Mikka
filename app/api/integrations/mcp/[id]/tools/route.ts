import { z } from 'zod'
import { pluginActor } from '@/lib/plugins/actor'
import { pluginResponse } from '@/lib/plugins/http'
import { batchUpdateMcpToolsSchema, type BatchUpdateMcpToolsInput } from '@/lib/plugins/mcp-schema'
import { mcpDiscovery } from '@/lib/plugins/runtime'
import { defineRoute, routeError } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'

const route = '/api/integrations/mcp/[id]/tools'
type Params = { id: string }

const scopeSchema = z.enum(['personal', 'workspace'])

/** Lists discovered tools and per-tool enabled toggles for a personal or workspace MCP server. */
export const GET = defineRoute<'human-session-only', 'none', Params>(
  {
    route,
    auth: 'human-session-only',
    origin: 'any',
    workspace: 'none',
    freshSession: true,
  },
  async ({ request, params, session, requestId }) => {
    const serverId = z.uuid().safeParse(params.id)
    if (!serverId.success) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'id' })
    }
    const searchParams = new URL(request.url).searchParams
    const rawScope = searchParams.get('scope') ?? 'personal'
    const scope = scopeSchema.safeParse(rawScope)
    if (!scope.success) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'scope' })
    }
    const rawWorkspaceId = searchParams.get('workspaceId') ?? undefined
    const workspaceId = rawWorkspaceId === undefined ? undefined : z.uuid().safeParse(rawWorkspaceId)
    if (workspaceId && !workspaceId.success) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'workspaceId' })
    }
    if (scope.data === 'workspace' && !workspaceId?.data) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'workspaceId' })
    }
    return pluginResponse(async () => {
      const userId = await pluginActor(request, { humanOnly: true }, session)
      return mcpDiscovery.listTools(userId, serverId.data, scope.data, workspaceId?.data)
    })
  },
)

/** Atomically configures per-tool enabled/disabled state on a personal or workspace MCP server. */
export const PATCH = defineRoute<'human-session-only', 'none', Params, unknown, BatchUpdateMcpToolsInput, 'optional'>(
  {
    route,
    auth: 'human-session-only',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
    idempotency: 'optional',
    maxBodyBytes: 32_000,
    bodySchema: batchUpdateMcpToolsSchema,
  },
  async ({ request, params, session, requestId, body }) => {
    const serverId = z.uuid().safeParse(params.id)
    if (!serverId.success) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'id' })
    }
    return pluginResponse(async () => {
      const userId = await pluginActor(request, { humanOnly: true }, session)
      return mcpDiscovery.setTools(userId, serverId.data, body)
    })
  },
)

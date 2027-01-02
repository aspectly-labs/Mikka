import { z } from 'zod'
import { pluginActor } from '@/lib/plugins/actor'
import { createWorkspaceMcpSchema } from '@/lib/plugins/contracts'
import { pluginResponse } from '@/lib/plugins/http'
import { workspaceMcpServers } from '@/lib/plugins/runtime'
import { defineRoute, routeError } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'

// Workspace (organization) MCP servers, as Capy's: any active member lists, adds, edits,
// connects or removes one. Membership is checked live on every request.
type Params = { workspaceId: string }
type CreateWorkspaceMcpBody = z.infer<typeof createWorkspaceMcpSchema>

export const GET = defineRoute<'human-session-only', 'none', Params>(
  {
    route: '/api/workspaces/[workspaceId]/mcp-servers',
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
    return pluginResponse(async () => {
      const userId = await pluginActor(request, { humanOnly: true }, session)
      return workspaceMcpServers.list(userId, workspaceId.data)
    })
  },
)

export const POST = defineRoute<'human-session-only', 'none', Params, unknown, CreateWorkspaceMcpBody>(
  {
    route: '/api/workspaces/[workspaceId]/mcp-servers',
    auth: 'human-session-only',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
    maxBodyBytes: 16_000,
    bodySchema: createWorkspaceMcpSchema.safeExtend({ environmentId: z.null().optional() })
      .transform(({ environmentId: _unused, ...server }) => server),
  },
  async ({ request, params, session, requestId, body }) => {
    const workspaceId = z.uuid().safeParse(params.workspaceId)
    if (!workspaceId.success) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'workspaceId' })
    }
    return pluginResponse(async () => {
      const userId = await pluginActor(request, { humanOnly: true }, session)
      return { server: await workspaceMcpServers.create(userId, workspaceId.data, body) }
    }, 201)
  },
)

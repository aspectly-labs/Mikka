import { z } from 'zod'
import { pluginActor } from '@/lib/plugins/actor'
import { updateWorkspaceMcpSchema } from '@/lib/plugins/contracts'
import { pluginResponse } from '@/lib/plugins/http'
import { workspaceMcpServers } from '@/lib/plugins/runtime'
import { defineRoute, routeError } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'

const route = '/api/workspaces/[workspaceId]/mcp-servers/[serverId]'

type Params = { workspaceId: string; serverId: string }
type UpdateWorkspaceMcpBody = z.infer<typeof updateWorkspaceMcpSchema>

function validateIds(params: Params, requestId: string): { ok: true; workspaceId: string; serverId: string } | { ok: false; response: Response } {
  const workspaceId = z.uuid().safeParse(params.workspaceId)
  if (!workspaceId.success) {
    return { ok: false, response: routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'workspaceId' }) }
  }
  const serverId = z.uuid().safeParse(params.serverId)
  if (!serverId.success) {
    return { ok: false, response: routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'serverId' }) }
  }
  return { ok: true, workspaceId: workspaceId.data, serverId: serverId.data }
}

export const GET = defineRoute<'human-session-only', 'none', Params>(
  {
    route,
    auth: 'human-session-only',
    origin: 'any',
    workspace: 'none',
    freshSession: true,
  },
  async ({ request, params, session, requestId }) => {
    const ids = validateIds(params, requestId)
    if (!ids.ok) return ids.response
    return pluginResponse(async () => {
      const userId = await pluginActor(request, { humanOnly: true }, session)
      return workspaceMcpServers.detail(userId, ids.workspaceId, ids.serverId)
    })
  },
)

// Name, endpoint, key, credential, environment, Enabled and the connection mode (any member, as Capy).
export const PATCH = defineRoute<'human-session-only', 'none', Params, unknown, UpdateWorkspaceMcpBody>(
  {
    route,
    auth: 'human-session-only',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
    write: true,
    maxBodyBytes: 16_000,
    bodySchema: updateWorkspaceMcpSchema,
  },
  async ({ request, params, session, requestId, body }) => {
    const ids = validateIds(params, requestId)
    if (!ids.ok) return ids.response
    return pluginResponse(async () => {
      const userId = await pluginActor(request, { humanOnly: true }, session)
      return workspaceMcpServers.update(userId, ids.workspaceId, ids.serverId, body)
    })
  },
)

export const DELETE = defineRoute<'human-session-only', 'none', Params>(
  {
    route,
    auth: 'human-session-only',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
    write: true,
  },
  async ({ request, params, session, requestId }) => {
    const ids = validateIds(params, requestId)
    if (!ids.ok) return ids.response
    return pluginResponse(async () => {
      const userId = await pluginActor(request, { humanOnly: true }, session)
      return workspaceMcpServers.remove(userId, ids.workspaceId, ids.serverId)
    })
  },
)

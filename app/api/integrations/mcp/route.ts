import { z } from 'zod'
import { freshSessionRoute } from '@/lib/fresh-session'
import { pluginActor } from '@/lib/plugins/actor'
import { createMcpSchema, deletePluginSchema, updateMcpSchema } from '@/lib/plugins/contracts'
import { pluginResponse } from '@/lib/plugins/http'
import { personalPlugins } from '@/lib/plugins/runtime'
import { defineRoute, routeError } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'
import { selectedWorkspaceId } from '@/lib/workspace-selection'

type CreateMcpBody = z.infer<typeof createMcpSchema>
type UpdateMcpBody = z.infer<typeof updateMcpSchema>
type DeleteMcpBody = z.infer<typeof deletePluginSchema>

function extractWorkspaceId({ request }: { request: Request }): string | undefined {
  const all = new URL(request.url).searchParams.getAll('workspaceId')
  if (all.length !== 1) return undefined
  return selectedWorkspaceId(all[0]) ?? undefined
}

export const GET = defineRoute<'session', 'pat-scoped'>(
  {
    route: '/api/integrations/mcp',
    auth: 'session',
    origin: 'any',
    workspace: 'pat-scoped',
    workspaceId: extractWorkspaceId,
    freshSession: true,
  },
  async ({ request, session, requestId }) => {
    const all = new URL(request.url).searchParams.getAll('workspaceId')
    let workspaceId: string | null = null
    if (all.length > 0) {
      if (all.length > 1 || !z.uuid().safeParse(all[0]).success) {
        return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'workspaceId' })
      }
      workspaceId = all[0].toLowerCase()
    }
    return pluginResponse(async () => {
      const userId = await pluginActor(request, {}, session)
      if (workspaceId !== null) {
        return (await import('@/lib/plugins/runtime')).workspaceMcp.list(userId, workspaceId)
      }
      const servers = await personalPlugins.listMcp(userId)
      return { servers, count: servers.length }
    })
  },
)

const POSTBody = defineRoute<'session', 'pat-scoped', Record<string, string>, unknown, CreateMcpBody>(
  {
    route: '/api/integrations/mcp',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'pat-scoped',
    freshSession: true,
    write: true,
    maxBodyBytes: 16_000,
    bodySchema: createMcpSchema,
  },
  ({ request, session, body }) => pluginResponse(async () => {
    const userId = await pluginActor(request, {}, session)
    return { server: await personalPlugins.createMcp(userId, body) }
  }, 201),
)

const PATCHBody = defineRoute<'session', 'pat-scoped', Record<string, string>, unknown, UpdateMcpBody, 'optional'>(
  {
    route: '/api/integrations/mcp',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'pat-scoped',
    freshSession: true,
    write: true,
    idempotency: 'optional',
    maxBodyBytes: 16_000,
    bodySchema: updateMcpSchema,
  },
  ({ request, session, body }) => pluginResponse(async () => {
    const userId = await pluginActor(request, {}, session)
    return { server: await personalPlugins.updateMcp(userId, body) }
  }),
)

const DELETEBody = defineRoute<'session', 'pat-scoped', Record<string, string>, unknown, DeleteMcpBody>(
  {
    route: '/api/integrations/mcp',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'pat-scoped',
    freshSession: true,
    write: true,
    maxBodyBytes: 16_000,
    bodySchema: deletePluginSchema,
  },
  ({ request, session, body }) => pluginResponse(async () => {
    const userId = await pluginActor(request, {}, session)
    await personalPlugins.deleteMcp(userId, body.id)
    return { deleted: true }
  }),
)

// Credentials, permissions, money and deletion: the session is read from the database, not the cookie cache.
export const POST = freshSessionRoute(POSTBody)
export const PATCH = freshSessionRoute(PATCHBody)
export const DELETE = freshSessionRoute(DELETEBody)

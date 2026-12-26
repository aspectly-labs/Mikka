import { z } from 'zod'
import { pluginActor } from '@/lib/plugins/actor'
import { pluginResponse } from '@/lib/plugins/http'
import { mcpConnections } from '@/lib/plugins/runtime'
import { defineRoute, routeError } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'
import { selectedWorkspaceId } from '@/lib/workspace-selection'

const searchQuerySchema = z.strictObject({
  workspaceId: z.uuid().optional(),
  environmentId: z.uuid().optional(),
  query: z.string().max(200).optional(),
})

function extractWorkspaceId({ request }: { request: Request }): string | undefined {
  const all = new URL(request.url).searchParams.getAll('workspaceId')
  if (all.length !== 1) return undefined
  return selectedWorkspaceId(all[0]) ?? undefined
}

export const GET = defineRoute<'session', 'pat-scoped'>(
  {
    route: '/api/integrations/mcp/search',
    auth: 'session',
    origin: 'any',
    workspace: 'pat-scoped',
    workspaceId: extractWorkspaceId,
  },
  async ({ request, session, requestId }) => {
    const query = new URL(request.url).searchParams
    const workspaceIds = query.getAll('workspaceId')
    const environmentIds = query.getAll('environmentId')
    const queries = query.getAll('q')
    if (workspaceIds.length > 1) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'workspaceId' })
    }
    if (environmentIds.length > 1) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'environmentId' })
    }
    if (queries.length > 1) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'q' })
    }
    const parsed = searchQuerySchema.safeParse({
      workspaceId: workspaceIds[0],
      environmentId: environmentIds[0],
      query: queries[0],
    })
    if (!parsed.success) {
      const first = String(parsed.error.issues[0]?.path[0] ?? 'query')
      const param = first === 'query' ? 'q' : first
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param })
    }
    return pluginResponse(async () => {
      const userId = await pluginActor(request, {}, session)
      return mcpConnections.search(userId, parsed.data)
    })
  },
)

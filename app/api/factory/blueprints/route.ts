import { pool } from '@/lib/db'
import { formatBlueprintsError, readWorkspaceBlueprints } from '@/lib/factory/blueprint-http'
import { defineRoute, routeJson } from '@/lib/primitives/define-route'

const queryWorkspaceId = ({ request }: { request: Request }) =>
  new URL(request.url).searchParams.get('workspaceId')

export const GET = defineRoute(
  {
    route: '/api/factory/blueprints',
    auth: 'session',
    origin: 'any',
    workspace: 'member',
    freshSession: true,
    workspaceId: queryWorkspaceId,
  },
  async ({ user, workspace, request, requestId }) => {
    const botId = new URL(request.url).searchParams.get('botId') ?? undefined
    try {
      return routeJson(await readWorkspaceBlueprints(pool, { ownerId: user.id, workspaceId: workspace.id, botId }), 200)
    } catch (error) {
      return formatBlueprintsError(error, requestId)
    }
  },
)

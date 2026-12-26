import { RouteResponse } from '@/lib/server-runtime/server'
import { readCoordinatorOverview } from '@/lib/coordinator/overview'
import { NO_STORE_PRIVATE_HEADERS, defineRoute, routeError } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'
import { WorkspaceError } from '@/lib/workspace-error'
import { selectedWorkspaceId } from '@/lib/workspace-selection'

function extractOverviewWorkspaceId({ request }: { request: Request }): string | undefined {
  const values = new URL(request.url).searchParams.getAll('workspaceId')
  if (values.length === 0) return undefined
  if (values.length > 1 || values[0] === '') return 'invalid-workspace-id'
  return values[0]
}

/** The Coordinator's overview: needs-you, in-flight runs and published PRs (#2935). */
export const GET = defineRoute<'session', 'pat-scoped'>(
  {
    route: '/api/coordinator/overview',
    auth: 'session',
    origin: 'any',
    workspace: 'pat-scoped',
    workspaceId: extractOverviewWorkspaceId,
  },
  async ({ request, user, requestId }) => {
    const searchParams = new URL(request.url).searchParams
    for (const key of searchParams.keys()) {
      if (key !== 'workspaceId') {
        return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: key })
      }
    }
    const rawWorkspaceId = searchParams.get('workspaceId')
    const workspaceId = rawWorkspaceId !== null ? (selectedWorkspaceId(rawWorkspaceId) ?? undefined) : undefined
    try {
      return RouteResponse.json(await readCoordinatorOverview(user, workspaceId), {
        headers: {
          ...NO_STORE_PRIVATE_HEADERS,
          'X-Mikka-Observed-At': new Date().toISOString(),
          'X-Mikka-Viewer': user.id,
        },
      })
    } catch (error) {
      if (error instanceof WorkspaceError) throw error
      return routeError(toMikkaErrorContract('UPSTREAM_UNAVAILABLE', { status: 503 }), { requestId })
    }
  },
)

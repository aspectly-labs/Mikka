import { z } from 'zod'
import { RouteResponse } from '@/lib/server-runtime/server'
import { resolveBillingCatalog } from '@/lib/billing/catalog'
import { defineRoute, NO_STORE_PRIVATE_HEADERS, routeError } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'
import { loadWorkspaceContext } from '@/lib/workspace-access'
import { WorkspaceError } from '@/lib/workspace-error'

const ALLOWED_QUERY_KEYS = new Set(['workspace', 'include'])
const includeQuerySchema = z.enum(['e2b'])

/** Authenticated workspace-scoped read of the server-side billing catalog. */
export const GET = defineRoute<'session', 'pat-scoped'>(
  {
    route: '/api/billing/catalog',
    auth: 'session',
    origin: 'any',
    workspace: 'pat-scoped',
    workspaceId: ({ request }) => {
      const values = new URL(request.url).searchParams.getAll('workspace')
      return values.length === 1 ? values[0] : undefined
    },
  },
  async ({ session, request, requestId, requestedWorkspaceId, assertWorkspaceAllowed }) => {
    const searchParams = new URL(request.url).searchParams
    for (const key of searchParams.keys()) {
      if (!ALLOWED_QUERY_KEYS.has(key)) {
        return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: key })
      }
    }
    if (searchParams.getAll('workspace').length > 1) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'workspace' })
    }
    const includeValues = searchParams.getAll('include')
    if (includeValues.length > 1) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'include' })
    }
    let includeE2BMachineSkus = false
    if (includeValues.length === 1) {
      const parsedInclude = includeQuerySchema.safeParse(includeValues[0])
      if (!parsedInclude.success) {
        return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: 'include' })
      }
      includeE2BMachineSkus = parsedInclude.data === 'e2b'
    }

    const context = await loadWorkspaceContext(requestedWorkspaceId ?? undefined, session.user)
    assertWorkspaceAllowed(context.workspace.id)
    try {
      const catalog = await resolveBillingCatalog({
        workspaceId: context.workspace.id,
        includeE2BMachineSkus,
      })
      return RouteResponse.json(catalog, { headers: NO_STORE_PRIVATE_HEADERS })
    } catch (error) {
      if (error instanceof WorkspaceError) throw error
      console.error('[billing] catalog resolution failed', {
        name: error instanceof Error ? error.name : 'UnknownError',
        requestId,
      })
      return routeError(toMikkaErrorContract('UPSTREAM_UNAVAILABLE', { status: 503 }), { requestId })
    }
  },
)


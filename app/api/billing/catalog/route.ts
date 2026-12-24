import { RouteResponse } from '@/lib/server-runtime/server'
import { resolveBillingCatalog } from '@/lib/billing/catalog'
import { BILLING_CATALOG_TOP_UP_INCLUDE } from '@/lib/billing/catalog-client'
import { defineRoute, NO_STORE_PRIVATE_HEADERS } from '@/lib/primitives/define-route'
import { loadWorkspaceContext } from '@/lib/workspace-access'

/** Authenticated workspace-scoped read of the server-side billing catalog. */
export const GET = defineRoute<'session', 'pat-scoped'>(
  {
    route: '/api/billing/catalog',
    auth: 'session',
    origin: 'any',
    workspace: 'pat-scoped',
    workspaceId: ({ request }) => new URL(request.url).searchParams.get('workspace'),
  },
  async ({ session, request, requestedWorkspaceId, assertWorkspaceAllowed }) => {
    const context = await loadWorkspaceContext(requestedWorkspaceId ?? undefined, session.user)
    assertWorkspaceAllowed(context.workspace.id)
    const include = new URL(request.url).searchParams.getAll('include')
    const catalog = await resolveBillingCatalog({
      workspaceId: context.workspace.id,
      includeE2BMachineSkus: include.includes('e2b'),
      includeTopUpPrices: include.includes(BILLING_CATALOG_TOP_UP_INCLUDE),
    })
    return RouteResponse.json(catalog, { headers: NO_STORE_PRIVATE_HEADERS })
  },
)

import { HOSTED_API_VERSION } from '@mikka/protocol/version'
import { authenticateInterop, interopJson } from '@/lib/interop/http'
import { defineRoute } from '@/lib/primitives/define-route'

/** Verify a `/api/v1` bearer credential (`mkp_` PAT or `mksvc_` service key) and return its principal metadata. */
export const GET = defineRoute(
  {
    route: '/api/v1/me',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
  },
  async ({ request }) => {
    const principal = await authenticateInterop(request)
    if (principal instanceof Response) return principal
    if (principal.principalKind === 'service') {
      return interopJson({
        principalKind: 'service',
        workspaceId: principal.workspaceId,
        serviceIdentityId: principal.serviceIdentityId,
        scopes: [],
        apiVersion: HOSTED_API_VERSION,
      })
    }
    return interopJson({
      principalKind: 'account',
      workspaceId: principal.workspaceId,
      userId: principal.userId,
      scopes: [...principal.scopes],
      apiVersion: HOSTED_API_VERSION,
    })
  },
)

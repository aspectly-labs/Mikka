import { governanceResponse } from '@/lib/governance/http'
import { readServiceCredentialProjects } from '@/lib/governance/service-credentials'
import { LEGACY_PROJECT_API_DEPRECATION, defineRoute } from '@/lib/primitives/define-route'

export const GET = defineRoute<'public', 'none', { projectId: string }>(
  {
    route: '/api/service-identity/projects/[projectId]',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
    deprecated: LEGACY_PROJECT_API_DEPRECATION,
  },
  ({ request, params }) => governanceResponse(async () => {
    const result = await readServiceCredentialProjects(request.headers.get('authorization'), params)
    return result ?? Response.json({ error: 'authRequired' }, { status: 401, headers: { 'cache-control': 'private, no-store' } })
  }),
)

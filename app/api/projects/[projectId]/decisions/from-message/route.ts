import { decisionsHttp } from '@/lib/project-map/http'
import { LEGACY_PROJECT_API_DEPRECATION, defineRoute } from '@/lib/primitives/define-route'

export const POST = defineRoute(
  {
    route: '/api/projects/[projectId]/decisions/from-message',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
    deprecated: LEGACY_PROJECT_API_DEPRECATION,
  },
  ({ request, params }) => decisionsHttp(request, params.projectId, true),
)

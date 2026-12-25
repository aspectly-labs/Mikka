import { projectMapHttp } from '@/lib/project-map/read-http'
import { LEGACY_PROJECT_API_DEPRECATION, defineRoute } from '@/lib/primitives/define-route'

export const GET = defineRoute(
  {
    route: '/api/projects/[projectId]/map/sources/[sourceRef]',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
    deprecated: LEGACY_PROJECT_API_DEPRECATION,
  },
  ({ request, params }) => projectMapHttp(request, params.projectId, 'source', params.sourceRef),
)

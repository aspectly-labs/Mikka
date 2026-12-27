import { decisionsHttp } from '@/lib/project-map/http'
import { LEGACY_PROJECT_API_DEPRECATION, defineRoute } from '@/lib/primitives/define-route'

const spec = {
  route: '/api/projects/[projectId]/decisions',
  auth: 'public',
  origin: 'any',
  workspace: 'none',
  deprecated: LEGACY_PROJECT_API_DEPRECATION,
} as const

export const GET = defineRoute(spec, ({ request, params }) => decisionsHttp(request, params.projectId))
export const POST = defineRoute(spec, ({ request, params }) => decisionsHttp(request, params.projectId))

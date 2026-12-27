import { githubAppManifestRoutes } from '@/lib/github/manifest-runtime'
import { defineRoute } from '@/lib/primitives/define-route'

const spec = { route: '/api/github/manifest', auth: 'public', origin: 'any', workspace: 'none', freshSession: true } as const

export const GET = defineRoute(
  spec,
  ({ request }) => githubAppManifestRoutes.GET(request),
)
export const POST = defineRoute(
  spec,
  ({ request }) => githubAppManifestRoutes.POST(request),
)

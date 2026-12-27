import { githubAppManifestRoutes } from '@/lib/github/manifest-runtime'
import { defineRoute } from '@/lib/primitives/define-route'

export const GET = defineRoute(
  { route: '/api/github/manifest/callback', auth: 'public', origin: 'any', workspace: 'none', freshSession: true },
  ({ request }) => githubAppManifestRoutes.callback(request),
)

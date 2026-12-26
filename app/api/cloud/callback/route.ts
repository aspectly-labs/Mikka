import { cloudEndpoint } from '@/lib/cloud-services/endpoint'
import { defineRoute } from '@/lib/primitives/define-route'
import { freshSessionRoute } from '@/lib/fresh-session'

// Self-hosted-only edition gate (403 on Cloud) and fresh browser session (readServerSession) run fail-closed.
// Top-level OAuth redirects arrive cross-site; CSRF protection is enforced by the single-use session-bound state token.
const GETBody = defineRoute<'public', 'none'>(
  {
    route: '/api/cloud/callback',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
    freshSession: true,
  },
  context => cloudEndpoint('callback', context),
)

export const GET = freshSessionRoute(GETBody)


import { cloudEndpoint } from '@/lib/cloud-services/endpoint'
import { defineRoute } from '@/lib/primitives/define-route'
import { freshSessionRoute } from '@/lib/fresh-session'

// Self-hosted edition gate, fresh browser session (readServerSession), and selfHostedAddress origin check run fail-closed.
// Intentionally omits `idempotency: 'optional'`: `action: 'bind'` mints fresh single-use OAuth state and `action: 'key'` exchanges credentials live.
const POSTBody = defineRoute<'public', 'none'>(
  {
    route: '/api/cloud/connect',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
    freshSession: true,
    maxBodyBytes: 4096,
  },
  context => cloudEndpoint('connect', context),
)

// Credentials, permissions, money and deletion: the session is read from the database, not the cookie cache.
export const POST = freshSessionRoute(POSTBody)


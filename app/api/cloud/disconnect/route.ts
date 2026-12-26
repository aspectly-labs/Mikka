import { cloudEndpoint } from '@/lib/cloud-services/endpoint'
import { defineRoute } from '@/lib/primitives/define-route'
import { freshSessionRoute } from '@/lib/fresh-session'

// Self-hosted edition gate, fresh browser session (readServerSession), and selfHostedAddress origin check run fail-closed.
// Naturally idempotent in Postgres across all 3 actions (`personal`, `key`, `server`): repeated disconnects safely no-op and return the current view.
const POSTBody = defineRoute<'public', 'none', Record<string, string>, unknown, undefined, 'optional'>(
  {
    route: '/api/cloud/disconnect',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
    freshSession: true,
    idempotency: 'optional',
    maxBodyBytes: 4096,
  },
  context => cloudEndpoint('disconnect', context),
)

// Credentials, permissions, money and deletion: the session is read from the database, not the cookie cache.
export const POST = freshSessionRoute(POSTBody)


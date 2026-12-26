import { handleCloudRequest } from '@/lib/cloud-services/endpoint'
import { defineRoute } from '@/lib/primitives/define-route'

// Self-hosted edition gate, fresh browser session (readServerSession), and selfHostedAddress origin check run fail-closed.
// Naturally idempotent in Postgres across all 3 actions (`personal`, `key`, `server`): repeated disconnects safely no-op and return the current view.
export const POST = defineRoute<'public', 'none', Record<string, string>, unknown, undefined, 'optional'>(
  {
    route: '/api/cloud/disconnect',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
    freshSession: true,
    idempotency: 'optional',
    maxBodyBytes: 4096,
  },
  context => handleCloudRequest('disconnect', context),
)

import { handleCloudRequest } from '@/lib/cloud-services/endpoint'
import { defineRoute } from '@/lib/primitives/define-route'

// Self-hosted edition gate, fresh browser session (readServerSession), and selfHostedAddress origin check run fail-closed.
// Intentionally omits `idempotency: 'optional'`: `action: 'bind'` mints fresh single-use OAuth state and `action: 'key'` exchanges credentials live.
export const POST = defineRoute<'public', 'none'>(
  {
    route: '/api/cloud/connect',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
    freshSession: true,
    maxBodyBytes: 4096,
  },
  context => handleCloudRequest('connect', context),
)

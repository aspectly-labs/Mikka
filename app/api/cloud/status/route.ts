import { handleCloudRequest } from '@/lib/cloud-services/endpoint'
import { defineRoute } from '@/lib/primitives/define-route'

// Self-hosted-only edition gate (403 on Cloud) and fresh browser session (readServerSession) run inside handleCloudRequest.
export const GET = defineRoute<'public', 'none'>(
  {
    route: '/api/cloud/status',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
    freshSession: true,
  },
  context => handleCloudRequest('status', context),
)

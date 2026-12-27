import { driveResponse } from '@/lib/drive/server'
import { governanceResponse } from '@/lib/governance/http'
import { defineRoute, type RouteContext } from '@/lib/primitives/define-route'

const volumeShares = ({ request, params }: RouteContext<'public', 'none', { organizationId: string; volumeId: string }>) =>
  governanceResponse(() => driveResponse(request, 'links', params))

export const GET = defineRoute<'public', 'none', { organizationId: string; volumeId: string }>(
  {
    route: '/api/organizations/[organizationId]/drive/[volumeId]/shares',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
    freshSession: true,
  },
  volumeShares,
)

export const POST = defineRoute<'public', 'none', { organizationId: string; volumeId: string }>(
  {
    route: '/api/organizations/[organizationId]/drive/[volumeId]/shares',
    auth: 'public',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
  },
  volumeShares,
)

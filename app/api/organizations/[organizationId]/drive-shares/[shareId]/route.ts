import { driveResponse } from '@/lib/drive/server'
import { governanceResponse } from '@/lib/governance/http'
import { defineRoute, type RouteContext } from '@/lib/primitives/define-route'

const manage = ({ request, params }: RouteContext<'public', 'none', { organizationId: string; shareId: string }>) =>
  governanceResponse(() => driveResponse(request, 'shareView', params))

export const PATCH = defineRoute<'public', 'none', { organizationId: string; shareId: string }>(
  {
    route: '/api/organizations/[organizationId]/drive-shares/[shareId]',
    auth: 'public',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
  },
  manage,
)

export const DELETE = defineRoute<'public', 'none', { organizationId: string; shareId: string }>(
  {
    route: '/api/organizations/[organizationId]/drive-shares/[shareId]',
    auth: 'public',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
  },
  manage,
)

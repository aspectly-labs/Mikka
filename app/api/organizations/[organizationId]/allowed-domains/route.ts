import { organizationSession } from '@/lib/enterprise/http'
import { governanceJson, governanceResponse } from '@/lib/governance/http'
import { addAllowedDomain, listAllowedDomains } from '@/lib/governance/organization-join-domains'
import { defineRoute } from '@/lib/primitives/define-route'

export const GET = defineRoute<'public', 'none', { organizationId: string }>(
  {
    route: '/api/organizations/[organizationId]/allowed-domains',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, params: { organizationId } }) => governanceResponse(async () => {
    const session = await organizationSession(request, organizationId)
    return listAllowedDomains(organizationId, session.user.id)
  }),
)

export const POST = defineRoute<'public', 'none', { organizationId: string }>(
  {
    route: '/api/organizations/[organizationId]/allowed-domains',
    auth: 'public',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, params: { organizationId } }) => governanceResponse(async () => {
    const session = await organizationSession(request, organizationId)
    return addAllowedDomain(organizationId, session.user, await governanceJson(request))
  }),
)

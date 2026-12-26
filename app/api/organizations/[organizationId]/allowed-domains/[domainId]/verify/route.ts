import { organizationSession } from '@/lib/enterprise/http'
import { governanceResponse } from '@/lib/governance/http'
import { verifyAllowedDomain } from '@/lib/governance/organization-join-domains'
import { defineRoute } from '@/lib/primitives/define-route'

export const POST = defineRoute<'public', 'none', { organizationId: string; domainId: string }>(
  {
    route: '/api/organizations/[organizationId]/allowed-domains/[domainId]/verify',
    auth: 'public',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, params: { organizationId, domainId } }) => governanceResponse(async () => {
    const session = await organizationSession(request, organizationId)
    return verifyAllowedDomain(organizationId, domainId, session.user.id)
  }),
)

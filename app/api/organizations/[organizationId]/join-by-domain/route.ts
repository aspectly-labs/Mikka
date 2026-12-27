import { z } from 'zod'
import { organizationAccountSession } from '@/lib/enterprise/http'
import { governanceResponse } from '@/lib/governance/http'
import { joinOrganizationByDomain } from '@/lib/governance/organization-join-domains'
import { defineRoute } from '@/lib/primitives/define-route'

export const POST = defineRoute<'public', 'none', { organizationId: string }>(
  {
    route: '/api/organizations/[organizationId]/join-by-domain',
    auth: 'public',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, params: { organizationId } }) => governanceResponse(async () => {
    const session = await organizationAccountSession(request)
    return joinOrganizationByDomain(z.uuid().parse(organizationId), session.user, session.session.id)
  }),
)

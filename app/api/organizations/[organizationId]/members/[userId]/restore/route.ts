import { organizationSession } from '@/lib/enterprise/http'
import { governanceJson, governanceResponse } from '@/lib/governance/http'
import { restoreOrganizationMember } from '@/lib/governance/organizations'
import { defineRoute } from '@/lib/primitives/define-route'

export const POST = defineRoute<'public', 'none', { organizationId: string; userId: string }>(
  {
    route: '/api/organizations/[organizationId]/members/[userId]/restore',
    auth: 'public',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, params: { organizationId, userId } }) => governanceResponse(async () => {
    const session = await organizationSession(request, organizationId)
    return restoreOrganizationMember(organizationId, session.user.id, userId, await governanceJson(request))
  }),
)

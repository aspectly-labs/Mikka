import { governanceJson, governanceResponse } from '@/lib/governance/http'
import { requestOrganizationResourceApproval, decideOrganizationResourceApproval } from '@/lib/governance/resource-policy'
import { organizationSession } from '@/lib/enterprise/http'
import { defineRoute } from '@/lib/primitives/define-route'

export const POST = defineRoute<'public', 'none', { organizationId: string }>(
  {
    route: '/api/organizations/[organizationId]/approvals',
    auth: 'public',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, params: { organizationId } }) => governanceResponse(async () => {
    const session = await organizationSession(request, organizationId)
    return requestOrganizationResourceApproval(organizationId, session.user.id, await governanceJson(request))
  }),
)

export const PATCH = defineRoute<'public', 'none', { organizationId: string }>(
  {
    route: '/api/organizations/[organizationId]/approvals',
    auth: 'public',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, params: { organizationId } }) => governanceResponse(async () => {
    const session = await organizationSession(request, organizationId)
    await decideOrganizationResourceApproval(organizationId, session.user.id, await governanceJson(request))
    return { decided: true }
  }),
)

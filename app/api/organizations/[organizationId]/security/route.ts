import { organizationSession } from '@/lib/enterprise/http'
import { governanceJson, governanceResponse } from '@/lib/governance/http'
import { configureOrganizationSecurity, readOrganizationSecurity } from '@/lib/governance/organization-security'
import { defineRoute } from '@/lib/primitives/define-route'

export const GET = defineRoute<'public', 'none', { organizationId: string }>(
  {
    route: '/api/organizations/[organizationId]/security',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, params: { organizationId } }) => governanceResponse(async () => {
    const session = await organizationSession(request, organizationId)
    return readOrganizationSecurity(organizationId, session.user.id)
  }),
)

export const PATCH = defineRoute<'public', 'none', { organizationId: string }>(
  {
    route: '/api/organizations/[organizationId]/security',
    auth: 'public',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, params: { organizationId } }) => governanceResponse(async () => {
    const session = await organizationSession(request, organizationId)
    return configureOrganizationSecurity(organizationId, session.user.id, session.session.id, await governanceJson(request))
  }),
)

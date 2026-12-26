import { listOrganizationDriveSkills } from '@/lib/drive/organization-volumes'
import { organizationSession } from '@/lib/enterprise/http'
import { governanceResponse } from '@/lib/governance/http'
import { defineRoute } from '@/lib/primitives/define-route'

export const GET = defineRoute<'public', 'none', { organizationId: string }>(
  {
    route: '/api/organizations/[organizationId]/drive-skills',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, params: { organizationId } }) => governanceResponse(async () => {
    const session = await organizationSession(request, organizationId)
    return listOrganizationDriveSkills(organizationId, session.user.id, session.session.id, new URL(request.url).searchParams, request.signal)
  }),
)

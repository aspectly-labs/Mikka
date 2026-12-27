import { organizationAccountSession } from '@/lib/enterprise/http'
import { governanceResponse } from '@/lib/governance/http'
import { listArchivedOrganizations } from '@/lib/governance/organizations'
import { defineRoute } from '@/lib/primitives/define-route'

export const GET = defineRoute<'public', 'none'>(
  {
    route: '/api/organizations/deleted',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
    freshSession: true,
  },
  ({ request }) => governanceResponse(async () => {
    const session = await organizationAccountSession(request)
    return listArchivedOrganizations(session.user.id)
  }),
)

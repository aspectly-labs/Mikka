import { organizationSession } from '@/lib/enterprise/http'
import { governanceJson, governanceResponse } from '@/lib/governance/http'
import { renameOrganizationApiKey } from '@/lib/governance/organization-api-keys'
import { defineRoute } from '@/lib/primitives/define-route'

export const PATCH = defineRoute<'public', 'none', { organizationId: string; keyId: string }>(
  {
    route: '/api/organizations/[organizationId]/api-keys/[keyId]',
    auth: 'public',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, params: { organizationId, keyId } }) => governanceResponse(async () => {
    const session = await organizationSession(request, organizationId)
    return renameOrganizationApiKey(organizationId, session.user, keyId, await governanceJson(request))
  }),
)

import { governanceJson, governanceResponse } from '@/lib/governance/http'
import { GovernanceError } from '@/lib/governance/errors'
import { identitySummary, manageIdentity } from '@/lib/enterprise/management'
import { organizationSession, organizationAccountSession } from '@/lib/enterprise/http'
import { defineRoute } from '@/lib/primitives/define-route'

export const GET = defineRoute<'public', 'none', { organizationId: string }>(
  {
    route: '/api/organizations/[organizationId]/identity',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, params }) => governanceResponse(async () => {
    const session = await organizationSession(request, params.organizationId)
    return identitySummary(params.organizationId, session.user.id)
  }),
)

export const POST = defineRoute<'public', 'none', { organizationId: string }>(
  {
    route: '/api/organizations/[organizationId]/identity',
    auth: 'public',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, params }) => governanceResponse(async () => {
    const origin = new URL(request.url).origin
    if (request.headers.get('origin') !== origin) throw new GovernanceError('access_denied')
    const session = await organizationAccountSession(request)
    return manageIdentity(params.organizationId, session, await governanceJson(request), origin)
  }),
)

import { z } from 'zod'
import { listOrganizationFileLinks } from '@/lib/drive/organization-file-links'
import { organizationSession } from '@/lib/enterprise/http'
import { governanceResponse } from '@/lib/governance/http'
import { defineRoute } from '@/lib/primitives/define-route'

export const GET = defineRoute<'public', 'none', { organizationId: string }>(
  {
    route: '/api/organizations/[organizationId]/drive-shares',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, params: { organizationId } }) => governanceResponse(async () => {
    const session = await organizationSession(request, organizationId)
    const page = z.coerce.number().int().min(1).max(2_147_483_647).parse(new URL(request.url).searchParams.get('page') ?? '1')
    return listOrganizationFileLinks(organizationId, session.user.id, session.session.id, page)
  }),
)

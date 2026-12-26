import { createOrganization, listArchivedOrganizations, listOrganizations } from '@/lib/governance/organizations'
import { readOrganizationDirectory } from '@/lib/governance/organization-directory-read'
import { governanceJson, governanceResponse } from '@/lib/governance/http'
import { organizationAccountSession } from '@/lib/enterprise/http'
import { defineRoute } from '@/lib/primitives/define-route'

export const GET = defineRoute<'public', 'none'>(
  {
    route: '/api/organizations',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
    freshSession: true,
  },
  ({ request }) => governanceResponse(async () => {
    const budget = { deadline: Date.now() + 10000, signal: request.signal }
    const session = await organizationAccountSession(request)
    const archived = new URL(request.url).searchParams.get('archived') === 'true'
    const userId = session.user.id
    const organizations = await readOrganizationDirectory(budget, async db =>
      archived ? await listArchivedOrganizations(userId, db) : await listOrganizations(userId, undefined, db))
    return { organizations }
  }),
)

export const POST = defineRoute<'public', 'none'>(
  {
    route: '/api/organizations',
    auth: 'public',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
  },
  ({ request }) => governanceResponse(async () => {
    const session = await organizationAccountSession(request)
    return createOrganization(session.user, await governanceJson(request))
  }),
)

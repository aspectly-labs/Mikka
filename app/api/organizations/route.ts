import { freshSessionRoute } from '@/lib/fresh-session'
import { createOrganization, listOrganizationDirectory } from '@/lib/governance/organizations'
import { governanceJson, governanceResponse } from '@/lib/governance/http'
import { organizationAccountSession } from '@/lib/enterprise/http'
import { defineRoute } from '@/lib/primitives/define-route'

const GETBody = freshSessionRoute(async (request: Request) => governanceResponse(async () => {
  const budget = { deadline: Date.now() + 10000, signal: request.signal }
  const session = await organizationAccountSession(request)
  const archived = new URL(request.url).searchParams.get('archived') === 'true'
  return { organizations: await listOrganizationDirectory(session.user.id, archived, budget) }
}))
const POSTBody = freshSessionRoute(async (request: Request) => governanceResponse(async () => {
  const session = await organizationAccountSession(request)
  return createOrganization(session.user, await governanceJson(request))
}))

export const GET = defineRoute<'public', 'none'>(
  {
    route: '/api/organizations',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
    freshSession: true,
  },
  ({ request }) => GETBody(request),
)

export const POST = defineRoute<'public', 'none'>(
  {
    route: '/api/organizations',
    auth: 'public',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
  },
  ({ request }) => POSTBody(request),
)

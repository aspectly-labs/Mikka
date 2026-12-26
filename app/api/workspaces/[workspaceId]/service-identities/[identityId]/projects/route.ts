import { governanceJson, governanceMutationSession, governanceResponse, governanceSession } from '@/lib/governance/http'
import { serviceProjectAccess, serviceProjectChoices } from '@/lib/governance/service-project-access'
import { LEGACY_PROJECT_API_DEPRECATION, defineRoute } from '@/lib/primitives/define-route'

export const GET = defineRoute<'public', 'none', { workspaceId: string; identityId: string }>(
  {
    route: '/api/workspaces/[workspaceId]/service-identities/[identityId]/projects',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
    freshSession: true,
    deprecated: LEGACY_PROJECT_API_DEPRECATION,
  },
  ({ request, params: { workspaceId, identityId } }) => governanceResponse(async () => {
    const session = await governanceSession(request, workspaceId)
    const query = new URL(request.url).searchParams
    if (query.get('view') === 'choices') return serviceProjectChoices(workspaceId, session.user, identityId, query.get('after'))
    return serviceProjectAccess(workspaceId, session.user, identityId)
  }),
)

export const PUT = defineRoute<'public', 'none', { workspaceId: string; identityId: string }>(
  {
    route: '/api/workspaces/[workspaceId]/service-identities/[identityId]/projects',
    auth: 'public',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
    deprecated: LEGACY_PROJECT_API_DEPRECATION,
  },
  ({ request, params: { workspaceId, identityId } }) => governanceResponse(async () => {
    const session = await governanceMutationSession(request, workspaceId)
    return serviceProjectAccess(workspaceId, session.user, identityId, await governanceJson(request))
  }),
)

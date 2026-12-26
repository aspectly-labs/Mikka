import { governanceJson, governanceMutationSession, governanceResponse, governanceSession } from '@/lib/governance/http'
import { getServiceIdentity, updateServiceIdentity } from '@/lib/governance/service-identities'
import { defineRoute } from '@/lib/primitives/define-route'

export const GET = defineRoute<'public', 'none', { workspaceId: string; identityId: string }>(
  {
    route: '/api/workspaces/[workspaceId]/service-identities/[identityId]',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, params: { workspaceId, identityId } }) => governanceResponse(async () => {
    const session = await governanceSession(request, workspaceId)
    return getServiceIdentity(workspaceId, session.user, identityId)
  }),
)

export const PATCH = defineRoute<'public', 'none', { workspaceId: string; identityId: string }>(
  {
    route: '/api/workspaces/[workspaceId]/service-identities/[identityId]',
    auth: 'public',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, params: { workspaceId, identityId } }) => governanceResponse(async () => {
    const session = await governanceMutationSession(request, workspaceId)
    return updateServiceIdentity(workspaceId, session.user, identityId, await governanceJson(request))
  }),
)

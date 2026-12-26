import { governanceJson, governanceMutationSession, governanceResponse, governanceSession } from '@/lib/governance/http'
import { manageServiceCredential } from '@/lib/governance/service-credentials'
import { defineRoute } from '@/lib/primitives/define-route'

export const GET = defineRoute<'public', 'none', { workspaceId: string; identityId: string }>(
  {
    route: '/api/workspaces/[workspaceId]/service-identities/[identityId]/credential',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, params: { workspaceId, identityId } }) => governanceResponse(async () => {
    const session = await governanceSession(request, workspaceId)
    return manageServiceCredential(workspaceId, session.user, identityId)
  }),
)

export const POST = defineRoute<'public', 'none', { workspaceId: string; identityId: string }>(
  {
    route: '/api/workspaces/[workspaceId]/service-identities/[identityId]/credential',
    auth: 'public',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, params: { workspaceId, identityId } }) => governanceResponse(async () => {
    const session = await governanceMutationSession(request, workspaceId)
    return manageServiceCredential(workspaceId, session.user, identityId, await governanceJson(request))
  }),
)

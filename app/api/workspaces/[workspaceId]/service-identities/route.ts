import { governanceJson, governanceMutationSession, governanceResponse, governanceSession } from '@/lib/governance/http'
import { createServiceIdentity, listServiceIdentities } from '@/lib/governance/service-identities'
import { defineRoute } from '@/lib/primitives/define-route'

export const GET = defineRoute<'public', 'none', { workspaceId: string }>(
  {
    route: '/api/workspaces/[workspaceId]/service-identities',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, params: { workspaceId } }) => governanceResponse(async () => {
    const session = await governanceSession(request, workspaceId)
    return listServiceIdentities(workspaceId, session.user, new URL(request.url).searchParams.get('after'))
  }),
)

export const POST = defineRoute<'public', 'none', { workspaceId: string }>(
  {
    route: '/api/workspaces/[workspaceId]/service-identities',
    auth: 'public',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, params: { workspaceId } }) => governanceResponse(async () => {
    const session = await governanceMutationSession(request, workspaceId)
    return createServiceIdentity(workspaceId, session.user, await governanceJson(request))
  }),
)

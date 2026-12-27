import { apiWorkspaceAllowed } from '@/lib/api-auth'
import { enterprisePrincipal } from '@/lib/enterprise/principal'
import { WorkspaceError } from '@/lib/workspace-access'
import { readWorkspaceBillingSettings, writeWorkspaceAutoRecharge, writeWorkspaceOveragePolicy } from '@/lib/billing/settings'
import { assertCookieMutationOrigin, readRequiredJsonBody, wsGJsonResponse } from '@/lib/settings/device-policy-http'
import { defineRoute } from '@/lib/primitives/define-route'

export const GET = defineRoute<'session', 'pat-scoped', { workspaceId: string }>(
  {
    route: '/api/workspaces/[workspaceId]/billing/settings',
    auth: 'session',
    origin: 'any',
    workspace: 'pat-scoped',
    workspaceId: ({ params }) => params.workspaceId,
    freshSession: true,
  },
  ({ params, session }) =>
    wsGJsonResponse(async () => {
      if (!apiWorkspaceAllowed(session, params.workspaceId)) throw new WorkspaceError('workspaceAccessDenied')
      return readWorkspaceBillingSettings(session.user.id, params.workspaceId, session.user[enterprisePrincipal])
    }),
)

const mutateSpec = {
  route: '/api/workspaces/[workspaceId]/billing/settings',
  auth: 'session',
  origin: 'same-origin-or-desktop',
  workspace: 'pat-scoped',
  workspaceId: ({ params }: { params: { workspaceId: string } }) => params.workspaceId,
  freshSession: true,
} as const

const mutateHandler = ({ request, params, session }: { request: Request; params: { workspaceId: string }; session: Parameters<typeof apiWorkspaceAllowed>[0] }) =>
  wsGJsonResponse(async () => {
    assertCookieMutationOrigin(request, session.tokenId)
    if (!apiWorkspaceAllowed(session, params.workspaceId)) throw new WorkspaceError('workspaceAccessDenied')
    const body = await readRequiredJsonBody(request)
    if (body && typeof body === 'object' && !Array.isArray(body) && 'overage' in body && Object.keys(body).length === 1) {
      return writeWorkspaceOveragePolicy(session.user.id, params.workspaceId, (body as { overage: unknown }).overage, session.user[enterprisePrincipal])
    }
    return writeWorkspaceAutoRecharge(session.user.id, params.workspaceId, body, session.user[enterprisePrincipal])
  })

export const PUT = defineRoute<'session', 'pat-scoped', { workspaceId: string }>(mutateSpec, mutateHandler)

export const PATCH = defineRoute<'session', 'pat-scoped', { workspaceId: string }>(mutateSpec, mutateHandler)

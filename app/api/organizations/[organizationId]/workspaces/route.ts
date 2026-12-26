import { z } from 'zod'
import { attachOrganizationWorkspace, detachOrganizationWorkspace } from '@/lib/governance/organizations'
import { governanceJson, governanceResponse } from '@/lib/governance/http'
import { organizationSession } from '@/lib/enterprise/http'
import { defineRoute } from '@/lib/primitives/define-route'
const input = z.object({ workspaceId: z.uuid() }).strict()

export const POST = defineRoute<'public', 'none', { organizationId: string }>(
  {
    route: '/api/organizations/[organizationId]/workspaces',
    auth: 'public',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, params }) => governanceResponse(async () => {
    const session = await organizationSession(request, params.organizationId)
    const { workspaceId } = input.parse(await governanceJson(request))
    await attachOrganizationWorkspace(params.organizationId, workspaceId, session.user.id)
    return { attached: true }
  }),
)

export const DELETE = defineRoute<'public', 'none', { organizationId: string }>(
  {
    route: '/api/organizations/[organizationId]/workspaces',
    auth: 'public',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, params }) => governanceResponse(async () => {
    const session = await organizationSession(request, params.organizationId)
    const { workspaceId } = input.parse(await governanceJson(request))
    await detachOrganizationWorkspace(params.organizationId, workspaceId, session.user.id)
    return { detached: true }
  }),
)

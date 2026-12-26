import { governanceJson, governanceMutationSession, governanceSession } from '@/lib/governance/http'
import { taskLabelsResponse } from '@/lib/task-labels/http'
import { createWorkspaceTaskLabel, readWorkspaceTaskLabels } from '@/lib/task-labels/store'
import { defineRoute } from '@/lib/primitives/define-route'

export const GET = defineRoute<'public', 'none', { workspaceId: string }>(
  {
    route: '/api/workspaces/[workspaceId]/task-labels',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, params: { workspaceId } }) => taskLabelsResponse(async () => {
    return readWorkspaceTaskLabels((await governanceSession(request, workspaceId)).user, workspaceId)
  }),
)

export const POST = defineRoute<'public', 'none', { workspaceId: string }>(
  {
    route: '/api/workspaces/[workspaceId]/task-labels',
    auth: 'public',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, params: { workspaceId } }) => taskLabelsResponse(async () => {
    const session = await governanceMutationSession(request, workspaceId)
    return createWorkspaceTaskLabel(session.user, workspaceId, await governanceJson(request))
  }),
)

import { z } from 'zod'
import { GovernanceError } from '@/lib/governance/errors'
import { governanceJson, governanceMutationSession, governanceSession } from '@/lib/governance/http'
import { taskLabelsResponse } from '@/lib/task-labels/http'
import { deleteWorkspaceTaskLabel, readWorkspaceTaskLabels, updateWorkspaceTaskLabel } from '@/lib/task-labels/store'
import { defineRoute } from '@/lib/primitives/define-route'

export const GET = defineRoute<'public', 'none', { workspaceId: string; labelId: string }>(
  {
    route: '/api/workspaces/[workspaceId]/task-labels/[labelId]',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, params: { workspaceId, labelId } }) => taskLabelsResponse(async () => {
    z.uuid().parse(labelId)
    const view = await readWorkspaceTaskLabels((await governanceSession(request, workspaceId)).user, workspaceId)
    const label = view.labels.find(item => item.id === labelId)
    if (!label) throw new GovernanceError('not_found')
    return { workspaceId, source: view.source, canManage: view.canManage, label }
  }),
)

export const PATCH = defineRoute<'public', 'none', { workspaceId: string; labelId: string }>(
  {
    route: '/api/workspaces/[workspaceId]/task-labels/[labelId]',
    auth: 'public',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, params: { workspaceId, labelId } }) => taskLabelsResponse(async () => {
    const session = await governanceMutationSession(request, workspaceId)
    return updateWorkspaceTaskLabel(session.user, workspaceId, labelId, await governanceJson(request))
  }),
)

export const DELETE = defineRoute<'public', 'none', { workspaceId: string; labelId: string }>(
  {
    route: '/api/workspaces/[workspaceId]/task-labels/[labelId]',
    auth: 'public',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
  },
  ({ request, params: { workspaceId, labelId } }) => taskLabelsResponse(async () => {
    const session = await governanceMutationSession(request, workspaceId)
    return deleteWorkspaceTaskLabel(session.user, workspaceId, labelId)
  }),
)

'use server'

import type { ActionResult } from '@/lib/action-result'
import { activityActor } from '@/lib/activity-actor'
import { db } from '@/lib/db'
import { workspaceAction } from '@/lib/workspace-admin/action'
import { currentWorkspaceActor } from '@/lib/workspace-admin/current'
import { WorkspaceError } from '@/lib/workspace-error'
import type { CreateIssueStateInput, DeleteIssueStateInput, IssueStateView, ReorderIssueStatesInput, SetDefaultIssueStateInput, UpdateIssueStateInput } from '@/lib/issue-states'
import { createIssueState, deleteIssueState, listIssueStates, reorderIssueStates, setDefaultIssueState, updateIssueState } from '@/lib/issue-states-store'

export interface IssueStatesView { states: IssueStateView[]; canEdit: boolean }

/** 任务状态: every member reads them (board, picker); admins edit them. */
export async function getIssueStates(workspaceId?: string): Promise<ActionResult<IssueStatesView>> {
  return workspaceAction(async () => {
    const actor = await currentWorkspaceActor(workspaceId)
    return { states: await listIssueStates(db, actor.workspaceId), canEdit: actor.role === 'admin' }
  })
}

/** Admins only. The workspace in the input is checked against the actor's membership and role. */
function asAdmin<T>(workspaceId: string, write: (userId: string) => Promise<T>) {
  return workspaceAction(async () => {
    const actor = await currentWorkspaceActor(workspaceId)
    if (actor.role !== 'admin' || actor.workspaceId !== workspaceId) throw new WorkspaceError('workspaceAccessDenied')
    return write(actor.userId)
  })
}

export async function createWorkspaceIssueState(input: CreateIssueStateInput): Promise<ActionResult<{ id: string }>> {
  return asAdmin(input.workspaceId, () => createIssueState(input))
}

export async function updateWorkspaceIssueState(input: UpdateIssueStateInput): Promise<ActionResult<{ ok: true }>> {
  return asAdmin(input.workspaceId, async () => {
    await updateIssueState(input)
    return { ok: true as const }
  })
}

export async function reorderWorkspaceIssueStates(input: ReorderIssueStatesInput): Promise<ActionResult<{ ok: true }>> {
  return asAdmin(input.workspaceId, async () => {
    await reorderIssueStates(input)
    return { ok: true as const }
  })
}

export async function setDefaultWorkspaceIssueState(input: SetDefaultIssueStateInput): Promise<ActionResult<{ ok: true }>> {
  return asAdmin(input.workspaceId, async () => {
    await setDefaultIssueState(input)
    return { ok: true as const }
  })
}

/** Deleting a state moves its tasks to `moveTo` first, as Capy does. */
export async function deleteWorkspaceIssueState(input: DeleteIssueStateInput): Promise<ActionResult<{ moved: number }>> {
  return asAdmin(input.workspaceId, userId => deleteIssueState(input, activityActor(userId)))
}

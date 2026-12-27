import 'server-only'
import type { RunCompleteRequest } from '@mikka/protocol/run'
import type { agentRuns, issues } from '@/lib/db/schema'
import { readIssueMetadata } from '@/lib/issue-metadata'
import { requireTaskWorkspace, withTaskWorkspace } from '@/lib/task-workspace'
import { ActionFailureError } from '@/lib/action-error'
import { standaloneRunBound } from './tenant-data/thread-bindings'

type Issue = typeof issues.$inferSelect

export async function mayCompleteIssue(issue: Pick<Issue, 'workspaceId' | 'ownershipState' | 'content'>, userId: string, runWorkspaceId?: string | null) {
  if (issue.ownershipState !== 'bound' || !issue.workspaceId || readIssueMetadata(issue.content).deletedAt
    || (runWorkspaceId !== undefined && runWorkspaceId !== issue.workspaceId)) return false
  try { await requireTaskWorkspace(userId, issue.workspaceId); return true }
  catch (error) {
    if (error instanceof ActionFailureError && error.code === 'workspaceAccessDenied') return false
    throw error
  }
}

/** Lock the persisted tenant before application rows. Creation, completion,
 * claim and publication must all serialize with membership suspension. */
export async function withRunWorkspace<T>(userId: string, workspaceId: string | null, work: () => Promise<T>): Promise<T | null> {
  if (!workspaceId) return null
  try { return await withTaskWorkspace(userId, workspaceId, work) }
  catch (error) {
    if (error instanceof ActionFailureError && error.code === 'workspaceAccessDenied') return null
    throw error
  }
}

/** A standalone worker can submit without a Task build. A detached Task,
 * missing report or failed verification never qualifies. */
export async function submittedStandalone(client: Parameters<typeof standaloneRunBound>[0], run: typeof agentRuns.$inferSelect, report: RunCompleteRequest['report']) {
  return !run.issueId && !!run.threadId && !!run.workspaceId && report?.verify.status === 'not_run' &&
    await standaloneRunBound(client, run.userId, run.workspaceId, run.id) === run.threadId
}

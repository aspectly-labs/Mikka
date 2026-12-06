import 'server-only'
import { eq, isNull } from 'drizzle-orm'
import { db, withDatabaseTransaction } from '@/lib/db'
import { agentRuns } from '@/lib/db/schema'
import { withIssueWorkspace } from '@/lib/issue-scope-authorization'
import type { IssueReader } from '@/lib/issue-visibility'
import { withTaskWorkspace, type TaskWorkspace } from '@/lib/task-workspace'

export type ThreadGoalTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

/**
 * Holds workspace membership before entering the APP transaction for Goal mutations.
 * - Linked Thread (`issueId !== null`): locks Task `canSteer` via `withIssueWorkspace`
 *   to preserve Task ACL semantics.
 * - Standalone Thread (`issueId === null`): holds workspace membership directly via
 *   `withTaskWorkspace` so Goal pause/clear work without a mandatory Task (#4073).
 */
export async function withThreadGoalWorkspace<T>(
  reader: IssueReader,
  workspaceId: string,
  issueId: string | null,
  work: (workspace: TaskWorkspace, tx: ThreadGoalTransaction) => Promise<T>,
): Promise<T> {
  if (issueId !== null) {
    return withIssueWorkspace(reader, workspaceId, { issueId, action: 'canSteer' }, work)
  }
  return withTaskWorkspace(reader, workspaceId, workspace =>
    db.transaction(tx => withDatabaseTransaction(tx, () => work(workspace, tx))),
  )
}

/** Matches either a Task-linked Thread (`issueId = $1`) or a standalone Thread (`issueId IS NULL`). */
export function threadGoalIssueScope(issueId: string | null) {
  return issueId !== null ? eq(agentRuns.issueId, issueId) : isNull(agentRuns.issueId)
}

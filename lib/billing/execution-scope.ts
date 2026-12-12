import type { Pool } from 'pg'
import { readExecutionThreadId } from '../thread-lifecycle-owner'
import type { BillingAttribution } from './resource-budgets'

/** A credit hold must carry every resource used by budget admission. The
 * project is the frozen execution snapshot, even after a task is moved. */
export async function executionBillingScope(
  query: Pick<Pool, 'query'>,
  { ownerId, workspaceId, runId }: { ownerId: string; workspaceId: string; runId: string },
): Promise<BillingAttribution | null> {
  const { rows: [run] } = await query.query<{ projectId: string | null }>(
    `SELECT "agentDefinition"#>>'{projectExecution,projectId}' AS "projectId"
     FROM agent_runs WHERE id=$1 AND "userId"=$2 AND "workspaceId"=$3 AND "stopRequestedAt" IS NULL`,
    [runId, ownerId, workspaceId],
  )
  if (!run) return null
  const threadId = await readExecutionThreadId(query, { ownerId, workspaceId, runId })
  if (!threadId) return null
  return { workspaceId, ownerId, actorId: ownerId, runId, threadId, projectId: run.projectId,
    billingSource: 'credits', attributionComplete: true }
}

import type { Pool } from 'pg'
import { billableExecution } from '../tenant-data/thread-bindings'
import type { BillingAttribution } from './resource-budgets'

/** A credit hold must carry every resource used by budget admission. The
 * project is the frozen execution snapshot, even after a task is moved. */
export async function executionBillingScope(
  query: Pick<Pool, 'query'>,
  { ownerId, workspaceId, runId }: { ownerId: string; workspaceId: string; runId: string },
): Promise<BillingAttribution | null> {
  const actor = { ownerId, workspaceId, runId }
  const run = await billableExecution(query, actor, runId)
  if (typeof run?.thread_id !== 'string') return null
  const projectId = typeof run.projectId === 'string' ? run.projectId : null
  return { workspaceId, ownerId, actorId: ownerId, runId, threadId: run.thread_id, projectId,
    billingSource: 'credits', attributionComplete: true }
}

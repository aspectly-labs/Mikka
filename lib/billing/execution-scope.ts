import type { Pool } from 'pg'
import { billableExecution } from '../tenant-data/thread-bindings'
import { readOwnedThread } from '../thread-lifecycle-owner'
import type { BillingAttribution } from './resource-budgets'

/** A credit hold must carry every resource used by budget admission. The
 * project is the frozen execution snapshot, even after a task is moved. */
export async function executionBillingScope(
  query: Pick<Pool, 'query'>,
  { ownerId, workspaceId, runId }: { ownerId: string; workspaceId: string; runId: string },
): Promise<BillingAttribution | null> {
  const actor = { ownerId, workspaceId, runId }
  const run = await billableExecution(query, actor, runId)
  if (!run) return null
  const threadId = typeof run.thread_id === 'string' ? run.thread_id : (await readOwnedThread(query, actor))?.threadId
  if (!threadId) return null
  const projectId = typeof run.projectId === 'string' ? run.projectId : null
  return { workspaceId, ownerId, actorId: ownerId, runId, threadId, projectId,
    billingSource: 'credits', attributionComplete: true }
}

import 'server-only'
import type { PoolClient } from 'pg'
import { afterDatabaseCommit } from '@/lib/db/commit-effects'
import { issueListChanged } from '@/lib/live/lists'
import { advanceIssueStatus } from '@/lib/task-status-advance'
import { readStartedTaskRun, type TaskRunScope } from '@/lib/tenant-data/factory-progress'
import { safeErrorSummary } from './primitives/cleanup'

/** 进行中 for the task of a run that has started (lib/task-status-advance.ts); true when the task moved. */
export async function advanceTaskForStartedRun(database: Pick<PoolClient, 'query'>, claim: TaskRunScope): Promise<string | null> {
  const run = await readStartedTaskRun(database, claim)
  if (!run) return null
  return await advanceIssueStatus(database, { issueId: run.issueId, to: 'doing', since: run.createdAt, source: 'run-started' }) ? run.issueId : null
}

/**
 * Called where a run is claimed, inside the claim's transaction. The task moves after that transaction commits, in
 * its own statement that locks only the task: the claim keeps its lock order (run first), and a claim never fails or
 * waits because of the task. An executor without commit tracking is skipped; the next event moves the task.
 */
export function advanceTaskAfterRunStart(executor: object, claim: TaskRunScope) {
  try {
    afterDatabaseCommit(executor, `task-status:run-started:${claim.id}`, async () => {
      try {
        // The application's own pool, outside the claim's client: one short statement that locks only the task.
        const { pool, withoutDatabaseClient } = await import('@/lib/db/request-scope')
        await withoutDatabaseClient(async () => {
          const moved = await advanceTaskForStartedRun(pool, claim)
          if (moved) await issueListChanged(pool, moved)
        })
      } catch (error) { console.error('task status advance failed', safeErrorSummary(error)) }
    })
  } catch (error) {
    console.warn('[task-status] Commit hook registration skipped on unobserved executor', safeErrorSummary(error))
  }
}

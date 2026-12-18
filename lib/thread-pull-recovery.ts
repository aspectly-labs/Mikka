import type { Pool } from 'pg'
import { withoutRequestScope } from '@/apps/api/src/context'
import { withWorkspaceFactorJob } from './enterprise/workspace-factor-job'

export type MergeWake = { mergeRun: string | null; ownerId: string | null; workspaceId: string | null }

function canStartTransaction(database: Pick<Pool, 'query'>): database is Pick<Pool, 'query' | 'connect'> {
  return 'connect' in database && typeof database.connect === 'function' && !('release' in database)
}

export async function resumeMerges(database: Pick<Pool, 'query'>, rows: MergeWake[], budget = { deadline: Date.now() + 20_000 }) {
  // A caller holding an uncommitted publication cannot submit to GitHub.
  // The sweep revisits the intent after commit on its own connection.
  if (!canStartTransaction(database)) return
  for (const { mergeRun, ownerId, workspaceId } of rows) {
    if (Date.now() >= budget.deadline) break
    if (!mergeRun || !ownerId || !workspaceId) continue
    try {
      const { withTaskWorkspace } = await import('./task-workspace')
      const { drainThreadPullMergeIntents } = await import('./thread-pulls')
      // Cron and verified webhook deliveries carry no human session. Check
      // the saved owner's current membership and enrollment as a job.
      await withoutRequestScope(() => withWorkspaceFactorJob(ownerId, workspaceId, () =>
        withTaskWorkspace(ownerId, workspaceId, () => drainThreadPullMergeIntents(database, ownerId, [mergeRun], budget, workspaceId))))
    } catch (error) {
      console.error('Thread merge recheck failed', error instanceof Error ? error.name : 'unknown')
    }
  }
}

export const PULL_MERGE_DUE_SQL = `state='armed' AND "updatedAt" <= now() - interval '15 minutes'`

/** Rotate a bounded batch on the existing reconciliation sweep. A missing
 * delivery or a transient provider failure must not require an open tab. */
export async function recoverThreadPullMerges(database: Pick<Pool, 'query'>) {
  const budget = { deadline: Date.now() + 20_000 }
  // Claim only the next item. A slow GitHub read must not move unvisited
  // intents to the back of the queue when the request budget runs out.
  for (let count = 0; count < 20 && Date.now() < budget.deadline; count++) {
    const { rows } = await database.query<MergeWake>(`
      UPDATE thread_pull_merge_intents SET "updatedAt"=now() WHERE id=(
        SELECT id FROM thread_pull_merge_intents WHERE ${PULL_MERGE_DUE_SQL}
        ORDER BY "updatedAt",id LIMIT 1 FOR UPDATE SKIP LOCKED
      ) RETURNING "runId" AS "mergeRun","ownerId","workspaceId"`)
    if (!rows.length) break
    await resumeMerges(database, rows, budget)
  }
}

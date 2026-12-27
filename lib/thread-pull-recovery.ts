import 'server-only'
import type { Pool } from 'pg'
import { withoutRequestScope } from '@/apps/api/src/context'
import { afterJob } from './background'
import { pool } from './db'
import { withWorkspaceFactorJob } from './enterprise/workspace-factor-job'
import { PULL_MERGE_RETRY } from './run-recovery-due'
import { drainThreadPullMergeIntents } from './thread-pulls'
import type { PendingPullMerge } from './tenant-data/thread-bindings'

type Hint = { repository: string; headSha?: string; numbers?: number[]; heads?: Record<string, string> }

async function resume(database: Pool, pending: PendingPullMerge[], deadline = Date.now() + 30_000) {
  for (const { id, ownerId, workspaceId, runId } of pending) {
    if (Date.now() >= deadline) break
    await withoutRequestScope(() => withWorkspaceFactorJob(ownerId, workspaceId, () =>
      drainThreadPullMergeIntents(database, ownerId, [runId], id, deadline)))
  }
}

/** A verified delivery only selects matching intents. The job checks live
 * readiness as the owner, independent of the webhook's request scope. */
export async function wakeThreadPullMerges(hint: Hint) {
  const { rows } = await pool.query<PendingPullMerge>(`SELECT id,"ownerId","workspaceId","runId" FROM thread_pull_merge_intents
    WHERE state='armed' AND lower(repo)=lower($1)
      AND CASE WHEN $2::int[] IS NULL THEN "headSha"=$3
        ELSE number=ANY($2) AND "headSha"=coalesce($4::jsonb->>number::text,"headSha") END
    ORDER BY "updatedAt" LIMIT 20`, [hint.repository, hint.numbers?.length ? hint.numbers : null, hint.headSha, hint.heads])
  if (rows.length) schedulePullMerges(rows)
}

export function schedulePullMerges(rows: PendingPullMerge[]) {
  afterJob('after:thread-pull-merge', () => resume(pool, rows), { orRun: true })
}

/** Lost deliveries and transient provider failures share the run recovery timer. */
export async function recoverThreadPullMerges(database: Pool) {
  // A slow first call must not postpone unattempted work by another interval.
  const deadline = Date.now() + 30_000
  for (let n = 0; n < 20 && Date.now() < deadline; n++) {
    const { rows } = await database.query<PendingPullMerge>(`UPDATE thread_pull_merge_intents SET "updatedAt"=now()
      WHERE id=(SELECT id FROM thread_pull_merge_intents
        WHERE state='armed' AND "updatedAt"<=now()-interval '${PULL_MERGE_RETRY}'
        ORDER BY "updatedAt" LIMIT 1 FOR UPDATE SKIP LOCKED)
      RETURNING id,"ownerId","workspaceId","runId"`)
    if (!rows.length) break
    await resume(database, rows, deadline)
  }
}

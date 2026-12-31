import type { PoolClient } from 'pg'
import { sql } from 'drizzle-orm'
import type { DiffSnapshot } from '@mikka/protocol/coding-workspace-review'
import type { ReviewActor, ReviewScope } from '../coding-workspace/diff/authority'
import type { TaskSummaryFacts } from '../coding-workspace/task-review/projection'
import { agentRuns } from '../db/schema'
import { pgStatement } from './pg-statement'

/** Visible review actions must refer to the selected workspace, task, and producer. */
export async function taskReviewFacts(tx: Pick<PoolClient, 'query'>, actor: ReviewActor, scope: ReviewScope,
  snapshot: DiffSnapshot | null, factory: DiffSnapshot['factory']) {
  const { rows } = await tx.query<TaskSummaryFacts>(...pgStatement(sql`SELECT p.branch,ps.observation AS "pullObservation",
    coalesce(m.state='ended' AND m."sandboxId" IS NULL,false) AS reclaimed,
    EXISTS(SELECT 1 FROM factory_tasks t JOIN factory_attempts a ON a.id=t."attemptId" AND a."taskId"=t.id
      WHERE t."issueId"=r."issueId" AND t."userId"=r."userId" AND a."runId"=r.id AND t.stage='execute') AS executing,
    EXISTS(SELECT 1 FROM factory_tasks t JOIN factory_candidates c ON c.id=t."candidateId" AND c."taskId"=t.id
      WHERE t.id=${factory?.taskId ?? null}::uuid AND t."issueId"=${scope.taskId} AND t."userId"=${scope.identity.ownerId} AND c.id=${factory?.candidateId ?? null}::uuid
        AND c.sha=${factory?.sha ?? null} AND c."runId"=${factory?.producerRunId ?? null}::uuid AND t.stage='approval' AND t.status IN ('pending','waiting')
        AND NOT EXISTS(SELECT 1 FROM factory_merges fm WHERE fm."taskId"=t.id AND fm.status IN ('merging','merged'))) AS "canMerge"
    ,EXISTS(SELECT 1 FROM factory_merges fm WHERE fm."taskId"=${factory?.taskId ?? null}::uuid AND fm."candidateId"=${factory?.candidateId ?? null}::uuid AND fm.status IN ('merging','merged')) AS merging
    ,(SELECT jsonb_build_object('taskId',t.id,'issueId',t."issueId",'attemptId',t."attemptId",'revision',t.revision,'candidateId',t."candidateId")
      FROM factory_tasks t WHERE t.id=${factory?.taskId ?? null}::uuid AND t."issueId"=${scope.taskId} AND t."userId"=${scope.identity.ownerId} AND t."candidateId"=${factory?.candidateId ?? null}::uuid) AS "mergeBinding"
    FROM ${agentRuns} r LEFT JOIN run_publications p ON p."runId"=r.id AND p."userId"=r."userId"
      AND p."issueId"=r."issueId" AND p."remoteKey"=${scope.identity.repositoryKey}
    LEFT JOIN thread_machines m ON m."runId"=r.id AND m."ownerId"=r."userId" AND m."workspaceId"=${actor.workspaceId}
    LEFT JOIN coding_workspace_pull_states ps ON ps."snapshotId"=${snapshot?.id ?? null} AND ps."userId"=${actor.userId} AND ps."workspaceId"=${actor.workspaceId}
    WHERE r.id=${scope.identity.runId} AND r."userId"=${scope.identity.ownerId} AND r."issueId"=${scope.taskId} AND r."workspaceId"=${actor.workspaceId} AND r."deletedAt" IS NULL`))
  return rows[0]
}

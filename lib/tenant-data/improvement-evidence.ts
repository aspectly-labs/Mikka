import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { PoolClient } from 'pg'
import { agentRuns, deviceRepos } from '../db/schema'
import type { FailureSource } from '../self-improvement/regression'

const dialect = new PgDialect()
type IssueOwner = { userId: string; issueId: string }
type RunTarget = { agentId: string; deviceRepoId: string }
type SourceSnapshot = {
  runId: string; issueId: string; agentId: string; deviceRepoId: string; sessionId: string
  repository: string; reportDigest: string; skillUsage: string
  skillArtifact: unknown; skillReceipt?: { id: string }
}
type HandoffRun = Pick<typeof agentRuns.$inferSelect, 'id' | 'deviceId' | 'sessionId' | 'startedAt' | 'report'> &
  RunTarget & { issueId: string; scoreId: string; repository: string; snapshot: SourceSnapshot }

// The caller must hold issue authority on this client. These are shared run
// predicates for both the locked origin and the Factory task's scoped read.
function eligibleOrigin(owner: IssueOwner, target: RunTarget) {
  return sql`r."userId"=${owner.userId} AND r."issueId"=${owner.issueId}
    AND r."agentId"=${target.agentId} AND r."deviceRepoId"=${target.deviceRepoId}
    AND r.status IN ('succeeded','failed') AND r."stopRequestedAt" IS NULL`
}

/** Start at the already-authorized origin's score bucket, not its run history. */
export async function readPendingImprovementFailures(tx: PoolClient, origin: IssueOwner & RunTarget, bucket: string) {
  const query = dialect.sqlToQuery(sql`SELECT s.id,r.id AS "runId",s."createdAt",s.reason,s.snapshot,r.report
    FROM (SELECT DISTINCT ON ("runId") id,"runId","createdAt",reason,snapshot FROM improvement_scores
      WHERE "userId"=${origin.userId} AND bucket=${bucket} AND outcome='failure' ORDER BY "runId","createdAt",id) s
    JOIN ${agentRuns} r ON r.id=s."runId"
    WHERE ${eligibleOrigin(origin, origin)}
    AND NOT EXISTS (SELECT 1 FROM improvement_proposal_sources p WHERE p."userId"=${origin.userId} AND p.bucket=${bucket} AND p."runId"=r.id)
    ORDER BY r.id FOR SHARE OF r`)
  return (await tx.query<FailureSource & { createdAt: Date }>(query.sql, query.params)).rows
}

/** The locked Factory task supplies actor and issue; bind sources to both. */
export async function readImprovementHandoffRuns(tx: PoolClient, task: IssueOwner, target: RunTarget,
  proposal: { id: string; bucket: string; scorerDigest: string }) {
  const query = dialect.sqlToQuery(sql`SELECT r.id,r."issueId",r."agentId",r."deviceId",r."deviceRepoId",r."sessionId",r."startedAt",r.report,
      s.snapshot,src."scoreId",coalesce(repo."remoteUrl",repo."repoPath") AS repository
    FROM improvement_proposal_sources src JOIN improvement_scores s ON s.id=src."scoreId" AND s."userId"=src."userId" AND s."runId"=src."runId"
    JOIN ${agentRuns} r ON r.id=src."runId" AND r."userId"=src."userId"
    JOIN ${deviceRepos} repo ON repo.id=r."deviceRepoId" AND repo."userId"=src."userId"
    WHERE src."proposalId"=${proposal.id} AND ${eligibleOrigin(task, target)}
      AND src.bucket=${proposal.bucket} AND s.bucket=src.bucket AND s."scorerDigest"=${proposal.scorerDigest} AND s.outcome='failure'
      AND r."sessionId" IS NOT NULL AND r."finishedAt" IS NOT NULL
    ORDER BY r.id FOR SHARE OF r,repo`)
  return (await tx.query<HandoffRun>(query.sql, query.params)).rows
}

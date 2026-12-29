import { sql } from 'drizzle-orm'
import { agentRuns, factoryAttempts, factoryCandidates, factoryTasks } from '../db/schema'
import { pgStatement } from './pg-statement'

export function publicationCandidate(identity: { userId: string; issueId: string; runId: string; sha: string }, lock: boolean) {
  return pgStatement(sql`SELECT t.id AS "taskId",c.id AS "candidateId",r.id AS "runId",c.sha,
      t."userId",t."issueId",r.report->'visualEvidence' AS "visualEvidence",a."candidateId" AS "attemptCandidateId",a.status AS "attemptStatus"
    FROM ${factoryTasks} t JOIN ${factoryCandidates} c ON c.id=t."candidateId" AND c."taskId"=t.id
    JOIN ${agentRuns} r ON r.id=c."runId" AND r."userId"=t."userId" AND r."issueId"=t."issueId"
    JOIN ${factoryAttempts} a ON a."taskId"=t.id AND a."runId"=r.id AND a.stage='execute'
    WHERE t."userId"=${identity.userId} AND t."issueId"=${identity.issueId} AND r.id=${identity.runId} AND c.sha=${identity.sha} AND c.kind='repository'
      AND t.status NOT IN ('revoked','cancelled') AND r.status='succeeded' AND r."stopReason"='submitted'
      AND r."stopRequestedAt" IS NULL
      AND a.output->>'requestEpoch'=t."sourceEventId"::text ${lock ? sql`FOR UPDATE OF t` : sql.empty()}`)
}

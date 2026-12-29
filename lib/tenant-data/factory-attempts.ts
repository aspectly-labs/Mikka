import { sql } from 'drizzle-orm'
import { agentRuns, factoryAttempts, factoryCandidates, factoryEvents, factoryTasks } from '../db/schema'
import { pgStatement } from './pg-statement'

type TaskScope = { id: string; userId: string; issueId: string }

export function reviewPolicyForRun(userId: string, runId: string) {
  return pgStatement(sql`SELECT a.stage,a.output->'check'->'policy' AS policy
    FROM ${factoryAttempts} a JOIN ${factoryTasks} t ON t.id=a."taskId" AND t."attemptId"=a.id
    JOIN ${agentRuns} r ON r.id=a."runId" AND r."issueId"=t."issueId" AND r."userId"=t."userId"
    WHERE r.id=${runId} AND r."userId"=${userId} AND a.stage IN ('review','monitor')`)
}

export function repairAttempts(task: TaskScope) {
  return pgStatement(sql`SELECT t.id,t."userId",t."issueId",t."sourceEventId",t."botId",a.id AS "attemptId",r."questionContinuation" IS NOT NULL AS continuation
      FROM ${factoryAttempts} a JOIN ${factoryTasks} t ON t.id=a."taskId" LEFT JOIN ${agentRuns} r ON r.id=a."runId" AND r."userId"=t."userId" AND r."issueId"=t."issueId"
      WHERE a."taskId"=${task.id} AND t."userId"=${task.userId} AND t."issueId"=${task.issueId} AND a.stage='execute'
        AND a.output->>'requestEpoch'=t."sourceEventId"::text
        AND NOT (COALESCE(a.output->>'recovery','')='provider_failure' AND EXISTS (
          SELECT 1 FROM ${agentRuns} failed WHERE failed.id=a."runId" AND failed."userId"=t."userId" AND failed."issueId"=t."issueId"
            AND failed.status='failed' AND failed."stopReason"='provider_failure' AND failed."stopRequestedAt" IS NULL))`)
}

export function taskReviews(task: TaskScope) {
  return pgStatement(sql`SELECT a.id,a.stage,a.status,a."candidateId",c.sha AS "candidateSha",a."runId",
            jsonb_build_object('criteria',r.report->'criteria','verify',jsonb_build_object(
              'status',r.report#>'{verify,status}','command',r.report#>'{verify,command}',
              'exitCode',r.report#>'{verify,exitCode}')) AS report,
            a.output->'check' AS check FROM ${factoryAttempts} a
       JOIN ${factoryTasks} t ON t.id=a."taskId" AND t."userId"=${task.userId} AND t."issueId"=${task.issueId}
       LEFT JOIN ${factoryCandidates} c ON c.id=a."candidateId" AND c."taskId"=a."taskId"
       LEFT JOIN ${agentRuns} r ON r.id=a."runId" AND r."userId"=${task.userId} AND r."issueId"=${task.issueId}
      WHERE a."taskId"=${task.id} AND a.stage IN ('review','monitor') ORDER BY a.position`)
}

export function reviewFallbacks(userId: string, receipts: readonly { sourceId: string; childId: string; digest: string; eventId: string }[]) {
  return pgStatement(sql`
    WITH wanted AS (
      SELECT * FROM unnest(${sql.param(receipts.map(item => item.sourceId))}::uuid[],${sql.param(receipts.map(item => item.childId))}::uuid[],${sql.param(receipts.map(item => item.digest))}::text[],${sql.param(receipts.map(item => item.eventId))}::uuid[]) AS receipt("sourceId","childId",digest,"eventId")
    )
    SELECT source.id AS "sourceId",child.id AS "childId" FROM wanted w
    JOIN ${agentRuns} source ON source.id=w."sourceId" AND source."userId"=${userId}
    JOIN ${agentRuns} child ON child.id=w."childId" AND child."userId"=source."userId" AND child."issueId"=source."issueId"
    JOIN ${factoryAttempts} prior ON prior."runId"=source.id AND prior.stage IN ('review','monitor')
    JOIN ${factoryAttempts} adopted ON adopted."runId"=child.id AND adopted."taskId"=prior."taskId" AND adopted.stage=prior.stage
      AND adopted."candidateId" IS NOT DISTINCT FROM prior."candidateId"
    JOIN ${factoryTasks} task ON task.id=prior."taskId" AND task."userId"=source."userId" AND task."issueId"=source."issueId"
    JOIN ${factoryEvents} event ON event."taskId"=task.id AND event."eventId"=w."eventId"
      AND event.request->>'priorRunId'=source.id::text AND event.result->>'runId'=child.id::text
    WHERE child."retryOf" IS NULL AND source."stopReason"='provider_failure'
      AND child."agentDefinition"->>'definitionDigest'=w.digest
      AND source.report->'modelFallback'->>'state'='switched'
      AND source.report->'modelFallback'->>'retryRunId'=child.id::text
      AND source.report->'modelFallback'->>'nextDefinitionDigest'=w.digest`)
}

import { sql } from 'drizzle-orm'
import { agentRuns, factoryAttempts, factoryCandidates, factoryTasks } from '../db/schema'
import { pgStatement } from './pg-statement'

type TaskScope = { id: string; userId: string; issueId: string }

export function repairAttempts(task: TaskScope) {
  return pgStatement(sql`SELECT t.id,t."userId",t."issueId",t."sourceEventId",t."botId",a.id AS "attemptId",r."questionContinuation" IS NOT NULL AS continuation
      FROM ${factoryAttempts} a JOIN ${factoryTasks} t ON t.id=a."taskId" LEFT JOIN ${agentRuns} r ON r.id=a."runId" AND r."userId"=t."userId" AND r."issueId"=t."issueId"
      WHERE a."taskId"=${task.id} AND t."userId"=${task.userId} AND t."issueId"=${task.issueId} AND a.stage='execute'
        AND a.output->>'requestEpoch'=t."sourceEventId"::text`)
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
      WHERE a."taskId"=${task.id} AND a.stage='review' ORDER BY a.position`)
}

import type { PoolClient } from 'pg'
import type { FactoryTask } from './store'
import { reportedCandidateShaSql, resolveFactoryCandidateSha } from './deliverable-snapshot'
import { questionExecutionContinuation } from './questions/execution-continuation'

export type ObservedCandidate = {
  id: string
  executionSha: string
  producerExecution: { runId: string; sessionId: string }
}
type Query = Pick<PoolClient, 'query'>
export type ObservationTask = Pick<FactoryTask, 'id' | 'userId' | 'issueId'>
export const observationTime = (value: unknown) => value instanceof Date ? value.getTime() : typeof value === 'string' ? Date.parse(value) : NaN

/** Completed command evidence has a stronger boundary than execution-budget
 * attribution: actual native claims, resumed SID, timing and candidate SHA. */
export async function completedQuestionExecution(tx: Query, task: ObservationTask, candidate: ObservedCandidate) {
  const producer = candidate.producerExecution
  // Only a run linked to a question can have a host continuation receipt.
  const { rows: [bound] } = await tx.query(`SELECT c.id,c.kind,${reportedCandidateShaSql('c', 'p')} AS "reportedSha",
      t."sourceEventId",t."botId",pa.id AS "producerAttemptId"
    FROM factory_tasks t JOIN factory_candidates c ON c."taskId"=t.id AND c.id=t."candidateId"
    JOIN agent_runs p ON p.id=c."runId" AND p."userId"=t."userId" AND p."issueId"=t."issueId"
    JOIN factory_attempts pa ON pa."taskId"=t.id AND pa."runId"=p.id AND pa.stage='execute'
      AND pa."sessionId"=p."sessionId" AND pa.status IN ('passed','blocked')
    WHERE t.id=$1 AND t."userId"=$2 AND t."issueId"=$3 AND c.id=$4 AND p.id=$5 AND p."sessionId"=$6
      AND p."questionContinuation"->>'questionId' IS NOT NULL
      AND t.stage='review' AND c.kind='deliverable'`,
  [task.id, task.userId, task.issueId, candidate.id, producer.runId, producer.sessionId])
  if (!bound || await resolveFactoryCandidateSha(tx, task, bound, bound.reportedSha) !== candidate.executionSha) return null
  const edge = await questionExecutionContinuation(tx, { ...task, sourceEventId: bound.sourceEventId, botId: bound.botId }, bound.producerAttemptId)
  if (!edge || edge.continuationRunId !== producer.runId || edge.originSessionId !== producer.sessionId) return null
  const { rows: [row] } = await tx.query(`SELECT s.status AS "sourceStatus",s."stopReason" AS "sourceStopReason",
      s."startedAt" AS "sourceStartedAt",s."finishedAt" AS "sourceFinishedAt",
      p."startedAt" AS "producerStartedAt",p."finishedAt" AS "producerFinishedAt",
      q."answeredAt",e."createdAt" AS "recoveryCreatedAt",
      p."agentDefinition"->'subscription' AS subscription,
      pn."bindingId" AS "producerBindingId",sn."bindingId" AS "sourceBindingId"
    FROM agent_runs p JOIN agent_runs s ON s.id=$2
      AND s."userId"=p."userId" AND s."issueId"=p."issueId"
    JOIN factory_attempts sa ON sa.id=$9 AND sa."taskId"=$6 AND sa."runId"=s.id AND sa."sessionId"=s."sessionId"
      AND sa.status IN ('waiting','blocked','failed')
    JOIN factory_questions q ON q.id=$7 AND q."userId"=p."userId" AND q."issueId"=p."issueId" AND q."taskId"=$6
    JOIN factory_events e ON e."taskId"=q."taskId" AND e."eventId"=$8
    LEFT JOIN byos_native_runs pn ON pn."runId"=p.id LEFT JOIN byos_native_runs sn ON sn."runId"=s.id
    WHERE p.id=$1 AND p."userId"=$3 AND p."issueId"=$4
      AND (p."continuesRunId"=s.id OR (p."continuesRunId" IS NULL AND e.request->>'kind'='question_resume' AND q."originRunId"=s.id))
      AND p."sessionId"=$5 AND s."sessionId"=$5
      AND p.status='succeeded' AND p."stopReason"='submitted' AND p."stopRequestedAt" IS NULL
      AND s."stopRequestedAt" IS NULL AND p."retryOf" IS NULL AND s."retryOf" IS NULL
      AND p.kind='implement' AND s.kind='implement'
      AND q.status='resolved' AND q."continuationRunId"=p.id
      AND p."worktreePath" IS NOT NULL AND p."worktreePath"=s."worktreePath"
      AND COALESCE(s."agentDefinition"->'policy'->>'readOnly','false')<>'true'
      AND COALESCE(s."agentDefinition"->>'readOnly','false')<>'true'`,
  [producer.runId, edge.sourceRunId, task.userId, task.issueId, producer.sessionId, task.id, edge.questionId, edge.recoveryEventId, edge.originAttemptId])
  if (!row || row.sourceStatus !== (edge.kind === 'question_resume' ? 'stopped' : 'failed')) return null
  if (row.subscription && (row.producerBindingId !== row.subscription.bindingId || row.sourceBindingId !== row.subscription.bindingId)) return null
  const started = observationTime(row.sourceStartedAt), finished = observationTime(row.sourceFinishedAt), answered = observationTime(row.answeredAt)
  const recovered = observationTime(row.recoveryCreatedAt), producerStarted = observationTime(row.producerStartedAt), producerFinished = observationTime(row.producerFinishedAt)
  if (![started, finished, answered, recovered, producerStarted, producerFinished].every(Number.isFinite) ||
    started > finished || finished > recovered || recovered > producerStarted || producerStarted > producerFinished ||
    (edge.kind === 'question_resume' ? finished > answered || answered > recovered : answered > started)) return null
  return { task, candidate, edge, bound, row }
}

export type CompletedQuestionExecution = Awaited<ReturnType<typeof completedQuestionExecution>>

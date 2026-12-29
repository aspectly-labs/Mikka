import { resumedExecution } from '../tenant-data/factory-observations'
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
  const { rows: [row] } = await tx.query(...resumedExecution(task, producer, edge))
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

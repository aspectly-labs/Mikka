import { sql } from 'drizzle-orm'
import { agentRuns, coordinatorEvents, factoryAttempts, factoryCandidates, factoryEvents, factoryTasks, runChunks } from '../db/schema'
import { pgStatement } from './pg-statement'

type TaskScope = { id: string; userId: string; issueId: string }

type CurrentTask = TaskScope & { sourceEventId: string; candidateId: string | null; attemptId: string; stage: string }
type Execution = { runId: string; sessionId: string }

export function consumedAnswer(task: CurrentTask, candidateId: string) {
  return pgStatement(sql`SELECT producer.id AS "runId",producer."sessionId",producer."questionContinuation",a.id AS "producerAttemptId",
        producer.status='succeeded' AND producer."stopReason"='submitted' AND producer."stopRequestedAt" IS NULL AS "producerComplete",
        a.output->>'requestEpoch'=t."sourceEventId"::text AS "epochMatches",
        q.id,q.status,q.stage,q."attemptId",q."candidateId",q."originRunId",q."originSessionId",q."waitingBinding",
        q."answerId",q."answerSource",q."answerSourceEventId",q.answer,q."answerFingerprint",q."answeredAt",
        EXISTS(SELECT 1 FROM ${agentRuns} origin JOIN ${factoryAttempts} previous ON previous."runId"=origin.id
          WHERE previous.id=q."attemptId" AND previous."taskId"=t.id AND previous.stage='execute'
            AND origin.id=q."originRunId" AND origin."userId"=t."userId" AND origin."issueId"=t."issueId"
            AND origin.status='stopped' AND origin."stopRequestedAt" IS NULL AND origin."sessionId"=q."originSessionId") AS "originMatches",
        EXISTS(SELECT 1 FROM ${coordinatorEvents} e WHERE e.id=q."answerSourceEventId" AND e."userId"=t."userId"
          AND e.kind='user_message' AND (e."issueId" IS NULL OR e."issueId"=t."issueId") AND e."botId" IS NOT DISTINCT FROM t."botId"
          AND e.payload->>'humanSessionId' IS NOT NULL AND e.payload->>'text'=q.answer->'input'->>'text'
          AND e."createdAt">=q."createdAt" AND (e.payload->>'questionId' IS NULL OR e.payload->>'questionId'=q.id::text)) AS "ownerEventMatches"
      FROM ${factoryTasks} t JOIN ${factoryCandidates} c ON c.id=${candidateId} AND c."taskId"=t.id
      JOIN ${agentRuns} producer ON producer.id=c."runId" AND producer."userId"=t."userId" AND producer."issueId"=t."issueId"
      JOIN ${factoryAttempts} a ON a."taskId"=t.id AND a."runId"=producer.id AND a.stage='execute'
      LEFT JOIN factory_questions q ON q."continuationRunId"=producer.id AND q."userId"=t."userId" AND q."taskId"=t.id AND q."issueId"=t."issueId"
      WHERE t.id=${task.id} AND t."userId"=${task.userId} AND t."issueId"=${task.issueId} AND t."sourceEventId"=${task.sourceEventId}
        AND t."candidateId" IS NOT DISTINCT FROM ${task.candidateId}::uuid AND t."attemptId"=${task.attemptId}`)
}

export function executionObservations(task: TaskScope, candidateId: string, producer: Execution) {
  return pgStatement(sql`SELECT i.id AS "inputChunkId",o.id AS "outputChunkId",i.seq,i.chunk->>'toolName' AS "toolName",
      left((i.chunk->'input')::text,4000) AS "inputJson",length((i.chunk->'input')::text)>4000 AS "inputTruncated",
      o.chunk->>'type' AS "outputType",left(coalesce((o.chunk->'output')::text,to_jsonb(o.chunk->>'errorText')::text),6000) AS "outputJson",
      length(coalesce((o.chunk->'output')::text,to_jsonb(o.chunk->>'errorText')::text))>6000 AS "outputTruncated"
    FROM ${runChunks} i JOIN ${runChunks} o ON o."runId"=i."runId" AND o.seq>i.seq AND o.chunk->>'toolCallId'=i.chunk->>'toolCallId'
    JOIN ${agentRuns} r ON r.id=i."runId" AND r.id=${producer.runId} AND r."sessionId"=${producer.sessionId} AND r."userId"=${task.userId} AND r."issueId"=${task.issueId} AND r.status='succeeded'
    JOIN ${factoryCandidates} c ON c."runId"=r.id AND c.id=${candidateId} AND c."taskId"=${task.id}
    JOIN ${factoryTasks} t ON t.id=c."taskId" AND t."candidateId"=c.id AND t."userId"=${task.userId} AND t."issueId"=${task.issueId}
    WHERE i.chunk->>'type'='tool-input-available' AND lower(i.chunk->>'toolName') IN ('bash','shell','mcp__mikka__verify_command')
      AND o.chunk->>'type' IN ('tool-output-available','tool-output-error')
      AND coalesce(o.chunk->'preliminary', 'false'::jsonb) <> 'true'::jsonb
      AND i."createdAt">=r."startedAt" AND o."createdAt">=i."createdAt" AND o."createdAt"<=r."finishedAt"
    ORDER BY i.seq DESC,o.seq DESC LIMIT 33`)
}

export function continuedReview(task: CurrentTask, runId: string) {
  return pgStatement(sql`SELECT c.id,c.kind,producer.id AS "producerRunId",producer."sessionId" AS "producerSessionId",
      COALESCE(a.output->'check'->'questionCommandSources','[]'::jsonb) AS sources,
      a.output->'check'->'questionExecutionObservation' AS "executionObservation"
    FROM ${factoryTasks} t JOIN ${factoryAttempts} a ON a.id=t."attemptId" AND a."taskId"=t.id
    JOIN ${factoryCandidates} c ON c.id=t."candidateId" AND c."taskId"=t.id
    JOIN ${agentRuns} producer ON producer.id=c."runId" AND producer."userId"=t."userId" AND producer."issueId"=t."issueId"
    WHERE t.id=${task.id} AND t."userId"=${task.userId} AND t."issueId"=${task.issueId} AND a."runId"=${runId}
      AND t."attemptId"=${task.attemptId} AND t."sourceEventId"=${task.sourceEventId} AND t."candidateId"=${task.candidateId} AND t.stage=${task.stage}`)
}

export function retainedExecution(task: TaskScope, eventId: string, candidate: { id: string; runId: string }) {
  return pgStatement(sql`SELECT a.id,a.stage,a.status,r.id AS "runId",r."sessionId",
      completion.request->'change'->'evidence' AS evidence,receipt."eventId" AS "completionRecoveryEventId",completion."eventId" AS "completionEventId",
      receipt.request->'input'->'binding'->'revision' AS "ownerRevision",completion.request->'binding'->'revision' AS "completionRevision"
    FROM ${factoryTasks} t JOIN ${factoryCandidates} c ON c."taskId"=t.id AND c.id=${candidate.id}
    JOIN ${agentRuns} r ON r.id=c."runId" AND r."userId"=t."userId" AND r."issueId"=t."issueId"
    JOIN ${factoryAttempts} a ON a."taskId"=t.id AND a."runId"=r.id AND a.stage='execute'
    JOIN ${factoryEvents} receipt ON receipt."taskId"=t.id AND receipt.request->>'kind'='owner_completion_recovery'
    JOIN ${factoryEvents} completion ON completion."taskId"=t.id AND completion."eventId"=${eventId}
    WHERE t.id=${task.id} AND t."userId"=${task.userId} AND t."issueId"=${task.issueId} AND r.id=${candidate.runId}
      AND a.status='blocked' AND a."candidateId" IS NULL AND a.output->'watchdog'->>'reasonCode'='recovery_exhausted'
      AND a.output->>'requestEpoch'=t."sourceEventId"::text
      AND a.output->'watchdog'->>'requestEpoch'=t."sourceEventId"::text
      AND r.status='succeeded' AND r."stopReason"='submitted' AND r."stopRequestedAt" IS NULL AND r."sessionId" IS NOT NULL
      AND receipt.request->>'sourceEventId'=t."sourceEventId"::text AND receipt.request->>'attemptId'=a.id::text AND receipt.request->>'runId'=r.id::text
      AND receipt.request#>>'{input,binding,taskId}'=t.id::text AND receipt.request#>>'{input,change,action}'='retry'
      AND receipt.result#>>'{task,id}'=t.id::text AND receipt.result#>>'{task,userId}'=t."userId" AND receipt.result#>>'{task,issueId}'=t."issueId"::text
      AND receipt.result#>>'{task,sourceEventId}'=t."sourceEventId"::text AND receipt.result#>>'{task,candidateId}'=c.id::text
      AND (receipt.result#>>'{task,stage}' IN ('review','approval') OR (receipt.result#>>'{task,stage}'='execute'
        AND receipt.result#>>'{task,status}'='blocked' AND receipt.result#>>'{refusal,code}'='factory_public_evidence_required'))
      AND (receipt.result#>>'{task,status}' IN ('pending','running')
        OR (receipt.result#>>'{task,stage}'='review' AND receipt.result#>>'{task,status}'='blocked')
        OR (receipt.result#>>'{task,stage}'='execute' AND receipt.result#>>'{task,status}'='blocked' AND receipt.result#>>'{refusal,code}'='factory_public_evidence_required'))
      AND completion.request#>>'{binding,taskId}'=t.id::text AND completion.request#>>'{change,action}'='finish'
      AND completion.request#>>'{change,status}'='passed' AND completion.request#>>'{change,output,runId}'=r.id::text
      AND completion.result#>>'{task,id}'=t.id::text AND completion.result#>>'{task,userId}'=t."userId" AND completion.result#>>'{task,issueId}'=t."issueId"::text
      AND completion.result#>>'{task,sourceEventId}'=t."sourceEventId"::text AND completion.result#>>'{task,candidateId}'=c.id::text
      AND completion.result#>>'{task,attemptId}'=a.id::text AND completion.result#>>'{task,stage}'='execute' AND completion.result#>>'{task,status}'='passed'`)
}

export function resumedExecution(task: TaskScope, producer: Execution, edge: { sourceRunId: string; questionId: string; recoveryEventId: string; originAttemptId: string }) {
  return pgStatement(sql`SELECT s.status AS "sourceStatus",s."stopReason" AS "sourceStopReason",
      s."startedAt" AS "sourceStartedAt",s."finishedAt" AS "sourceFinishedAt",
      p."startedAt" AS "producerStartedAt",p."finishedAt" AS "producerFinishedAt",
      q."answeredAt",e."createdAt" AS "recoveryCreatedAt",
      p."agentDefinition"->'subscription' AS subscription,
      pn."bindingId" AS "producerBindingId",sn."bindingId" AS "sourceBindingId"
    FROM ${agentRuns} p JOIN ${agentRuns} s ON s.id=${edge.sourceRunId}
      AND s."userId"=p."userId" AND s."issueId"=p."issueId"
    JOIN ${factoryAttempts} sa ON sa.id=${edge.originAttemptId} AND sa."taskId"=${task.id} AND sa."runId"=s.id AND sa."sessionId"=s."sessionId"
      AND sa.status IN ('waiting','blocked','failed')
    JOIN factory_questions q ON q.id=${edge.questionId} AND q."userId"=p."userId" AND q."issueId"=p."issueId" AND q."taskId"=${task.id}
    JOIN ${factoryEvents} e ON e."taskId"=q."taskId" AND e."eventId"=${edge.recoveryEventId}
    LEFT JOIN byos_native_runs pn ON pn."runId"=p.id LEFT JOIN byos_native_runs sn ON sn."runId"=s.id
    WHERE p.id=${producer.runId} AND p."userId"=${task.userId} AND p."issueId"=${task.issueId}
      AND (p."continuesRunId"=s.id OR (p."continuesRunId" IS NULL AND e.request->>'kind'='question_resume' AND q."originRunId"=s.id))
      AND p."sessionId"=${producer.sessionId} AND s."sessionId"=${producer.sessionId}
      AND p.status='succeeded' AND p."stopReason"='submitted' AND p."stopRequestedAt" IS NULL
      AND s."stopRequestedAt" IS NULL AND p."retryOf" IS NULL AND s."retryOf" IS NULL
      AND p.kind='implement' AND s.kind='implement'
      AND q.status='resolved' AND q."continuationRunId"=p.id
      AND p."worktreePath" IS NOT NULL AND p."worktreePath"=s."worktreePath"
      AND COALESCE(s."agentDefinition"->'policy'->>'readOnly','false')<>'true'
      AND COALESCE(s."agentDefinition"->>'readOnly','false')<>'true'`)
}

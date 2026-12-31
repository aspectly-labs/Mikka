import { sql } from 'drizzle-orm'
import { agentRuns, artifacts, bots, coordinatorEvents, devices, factoryAttempts, factoryEvents, factoryTasks, runCaptures, runCheckpoints, runChunks } from '../db/schema'
import { pgStatement } from './pg-statement'
import { runMayUseCredentialSql } from '../personal-policy'

type Scope = { id: string; userId: string; issueId: string; sourceEventId: string; botId: string | null }

const ownerEvent = sql`EXISTS(SELECT 1 FROM ${coordinatorEvents} e WHERE e.id=q."answerSourceEventId" AND e."userId"=q."userId"
  AND e.kind='user_message' AND (e."issueId" IS NULL OR e."issueId"=q."issueId")
  AND e."botId" IS NOT DISTINCT FROM t."botId" AND e.payload->>'humanSessionId' IS NOT NULL
  AND e.payload->>'text'=q.answer->'input'->>'text' AND e."createdAt">=q."createdAt"
  AND (e.payload->>'questionId' IS NULL OR e.payload->>'questionId'=q.id::text))`

export function unclaimedPlanAttempt(scope: Scope, runId: string) {
  return pgStatement(sql`SELECT a.id FROM ${factoryTasks} t
    JOIN ${factoryAttempts} a ON a."taskId"=t.id AND a.stage='spec' AND a."candidateId" IS NULL
    JOIN ${agentRuns} r ON r.id=a."runId" AND r."userId"=t."userId" AND r."issueId"=t."issueId"
    JOIN factory_questions q ON q.id::text=r."questionContinuation"->>'questionId'
      AND q."taskId"=t.id AND q."userId"=t."userId" AND q."issueId"=t."issueId" AND q.stage='spec'
    WHERE t.id=${scope.id} AND t."userId"=${scope.userId} AND t."issueId"=${scope.issueId} AND t."sourceEventId"=${scope.sourceEventId}
      AND t."botId" IS NOT DISTINCT FROM ${scope.botId}::uuid AND t.stage='spec' AND t."candidateId" IS NULL
      AND a.output->>'requestEpoch'=t."sourceEventId"::text
      AND r.id=${runId} AND r.kind='plan' AND r."agentDefinition"->'readOnly'='true'::jsonb
      AND r.status='failed' AND r."stopReason"='blocked' AND r."startedAt" IS NULL AND r."sessionId" IS NULL
      AND r."leaseExpiresAt" IS NULL AND r."stopRequestedAt" IS NULL AND r."retryOf" IS NULL
      AND r."lastReply" IS NULL AND r."lastReplyPart" IS NULL AND r."lastReplyAt" IS NULL AND a."sessionId" IS NULL
      AND q.status IN ('answered','resuming','blocked') AND (q."expiresAt" IS NULL OR q."expiresAt">clock_timestamp())
      AND NOT EXISTS(SELECT 1 FROM byos_native_runs n WHERE n."runId"=r.id)
      AND NOT EXISTS(SELECT 1 FROM ${runChunks} c WHERE c."runId"=r.id)
      AND NOT EXISTS(SELECT 1 FROM ${runCheckpoints} c WHERE c."runId"=r.id)
      AND NOT EXISTS(SELECT 1 FROM ${artifacts} ar WHERE ar."runId"=r.id)
      AND NOT EXISTS(SELECT 1 FROM ${runCaptures} c WHERE c."runId"=r.id)
    FOR SHARE OF t,a,r,q`)
}

export function continuationChain(scope: Scope, continuationAttemptId: string, stage: 'execute' | 'spec') {
  return pgStatement(sql`SELECT to_jsonb(q) AS question, ${ownerEvent} AS "ownerEventMatches",
    e."eventId",e.request,e.result,pa.id AS "childAttemptId",sa.id AS "sourceAttemptId",oa.id AS "questionOriginAttemptId",
    p.id AS "childRunId",s.id AS "sourceRunId",p."botId" AS "childBotId",s."botId" AS "sourceBotId",o."botId" AS "originBotId",p."questionContinuation" AS "childContinuation",s."questionContinuation" AS "sourceContinuation",
    s."sessionId" IS NULL AS "sourceUnclaimed"
    FROM ${factoryTasks} t JOIN ${factoryAttempts} pa ON pa."taskId"=t.id AND pa.id=${continuationAttemptId} AND pa.stage=${stage}
    JOIN ${agentRuns} p ON p.id=pa."runId" AND p."userId"=t."userId" AND p."issueId"=t."issueId"
    JOIN factory_questions q ON q.id::text=p."questionContinuation"->>'questionId'
      AND q."taskId"=t.id AND q."userId"=t."userId" AND q."issueId"=t."issueId" AND q.stage=${stage}
    JOIN ${factoryEvents} e ON e."taskId"=t.id AND e.request->>'kind' IN ('question_resume','question_recover') AND e.result->>'continuationRunId'=p.id::text
    JOIN ${agentRuns} s ON s.id=CASE
      WHEN e.request->>'kind'='question_resume' AND p."continuesRunId" IS NULL THEN q."originRunId"
      ELSE p."continuesRunId" END AND s."userId"=t."userId" AND s."issueId"=t."issueId"
    JOIN ${factoryAttempts} sa ON sa."taskId"=t.id AND sa."runId"=s.id AND sa.stage=${stage} AND sa.position+1=pa.position
    JOIN ${agentRuns} o ON o.id=q."originRunId" AND o."userId"=t."userId" AND o."issueId"=t."issueId"
    JOIN ${factoryAttempts} oa ON oa.id=q."attemptId" AND oa."taskId"=t.id AND oa."runId"=o.id AND oa.stage=${stage} AND oa.position<=sa.position
    LEFT JOIN computer_run_bindings pc ON pc."runId"=p.id LEFT JOIN computer_run_bindings sc ON sc."runId"=s.id
    JOIN ${devices} d ON d.id=p."deviceId" AND d."ownerId"=t."userId"
    LEFT JOIN byos_bindings b ON b.id::text=p."agentDefinition"->'subscription'->>'bindingId'
    LEFT JOIN byos_connections bc ON bc.id=b."connectionId" AND bc."ownerId"=b."ownerId" AND bc.epoch=b."connectionRevision"
    LEFT JOIN byos_native_runs pn ON pn."runId"=p.id LEFT JOIN byos_native_runs sn ON sn."runId"=s.id
    WHERE t.id=${scope.id} AND t."userId"=${scope.userId} AND t."issueId"=${scope.issueId} AND t."sourceEventId"=${scope.sourceEventId} AND t."botId" IS NOT DISTINCT FROM ${scope.botId}::uuid
      AND q.status IN ('answered','resuming','resolved','blocked') AND q."candidateId" IS NULL
      AND p.kind=${stage === 'spec' ? 'plan' : 'implement'} AND s.kind=${stage === 'spec' ? 'plan' : 'implement'} AND p."retryOf" IS NULL AND s."retryOf" IS NULL
      AND (${stage}<>'spec' OR (t.stage='spec' AND t."candidateId" IS NULL AND pa."candidateId" IS NULL
        AND o.kind='plan' AND p."agentDefinition"->'readOnly'='true'::jsonb
        AND s."agentDefinition"->'readOnly'='true'::jsonb AND o."agentDefinition"->'readOnly'='true'::jsonb))
      AND s."stopRequestedAt" IS NULL AND o."stopRequestedAt" IS NULL AND o.status='stopped'
      AND (s."sessionId"=q."originSessionId" OR (${stage}='spec' AND e.request->>'kind'='question_recover'
        AND s.status='failed' AND s."stopReason"='blocked' AND s."sessionId" IS NULL AND s."startedAt" IS NULL
        AND s."leaseExpiresAt" IS NULL AND s."lastReply" IS NULL AND s."lastReplyPart" IS NULL AND s."lastReplyAt" IS NULL
        AND sa."sessionId" IS NULL
        AND NOT EXISTS(SELECT 1 FROM byos_native_runs n WHERE n."runId"=s.id)
        AND NOT EXISTS(SELECT 1 FROM ${runChunks} c WHERE c."runId"=s.id)
        AND NOT EXISTS(SELECT 1 FROM ${runCheckpoints} c WHERE c."runId"=s.id)
        AND NOT EXISTS(SELECT 1 FROM ${artifacts} a WHERE a."runId"=s.id)
        AND NOT EXISTS(SELECT 1 FROM ${runCaptures} c WHERE c."runId"=s.id)))
      AND o."sessionId"=q."originSessionId" AND (${stage}<>'spec' OR o."startedAt" IS NOT NULL)
      AND s."deviceId"=p."deviceId" AND s."deviceRepoId"=p."deviceRepoId" AND s."agentId"=p."agentId"
      AND s."baseBranch" IS NOT DISTINCT FROM p."baseBranch"
      AND o."deviceId"=p."deviceId" AND o."deviceRepoId"=p."deviceRepoId" AND o."agentId"=p."agentId"
      AND o."baseBranch" IS NOT DISTINCT FROM p."baseBranch"
      AND p."agentDefinition"->>'definitionDigest' IS NOT NULL AND p."agentDefinition"->>'definitionDigest'<>''
      AND s."agentDefinition"->>'definitionDigest'=p."agentDefinition"->>'definitionDigest'
      AND s."agentDefinition"->>'harness' IS NOT DISTINCT FROM p."agentDefinition"->>'harness' AND s."agentDefinition"->>'model' IS NOT DISTINCT FROM p."agentDefinition"->>'model'
      AND s."agentDefinition"->'subscription' IS NOT DISTINCT FROM p."agentDefinition"->'subscription'
      AND s."agentDefinition"->'apiKey' IS NOT DISTINCT FROM p."agentDefinition"->'apiKey'
      AND o."agentDefinition"->>'definitionDigest'=p."agentDefinition"->>'definitionDigest'
      AND o."agentDefinition"->>'harness' IS NOT DISTINCT FROM p."agentDefinition"->>'harness' AND o."agentDefinition"->>'model' IS NOT DISTINCT FROM p."agentDefinition"->>'model'
      AND o."agentDefinition"->'subscription' IS NOT DISTINCT FROM p."agentDefinition"->'subscription'
      AND o."agentDefinition"->'apiKey' IS NOT DISTINCT FROM p."agentDefinition"->'apiKey'
      AND ((COALESCE(p."agentDefinition"->'subscription','null'::jsonb)='null'::jsonb AND e.request->>'kind'='question_resume') OR
        (${sql.raw(runMayUseCredentialSql('b."ownerId"', 't."userId"', 'b."workspaceId"'))} AND b."consumerId"=p."agentId"::text
          AND (pc."runId" IS NULL OR b."workspaceId"=pc."workspaceId"::text)
          AND b."modelId"=p."agentDefinition"->>'model' AND b."modelId"=p."agentDefinition"->'subscription'->>'modelId'
          AND b.route=p."agentDefinition"->'subscription'->>'route'
          AND b.route=CASE p."agentDefinition"->>'harness' WHEN 'codex' THEN 'codex_cli' WHEN 'claude_code' THEN 'claude_code_cli' END
          AND bc.provider=CASE p."agentDefinition"->>'harness' WHEN 'codex' THEN 'codex' WHEN 'claude_code' THEN 'claude' END
          AND (${stage}<>'spec' OR (bc.state='connected' AND bc.paused=false))
          AND (pn."runId" IS NULL OR pn."bindingId"=b.id) AND (sn."runId" IS NULL OR sn."bindingId"=b.id)
          AND (e.request->>'kind'='question_resume' OR sn."bindingId"=b.id OR (${stage}='spec' AND s."sessionId" IS NULL))))
      AND sa."candidateId" IS NULL AND oa."candidateId" IS NULL
      AND pa.output->>'requestEpoch'=t."sourceEventId"::text
      AND sa.output->>'requestEpoch'=t."sourceEventId"::text
      AND oa.output->>'requestEpoch'=t."sourceEventId"::text
      AND ((pc."runId" IS NULL AND sc."runId" IS NULL AND d.kind='local' AND e.request->>'kind'='question_resume')
        OR (pc."ownerId"=t."userId" AND sc."ownerId"=pc."ownerId" AND sc."workspaceId"=pc."workspaceId"
          AND pc."botId" IS NOT DISTINCT FROM sc."botId"
          AND (t."botId" IS NULL OR EXISTS(SELECT 1 FROM ${bots} chat WHERE chat.id=t."botId" AND chat."ownerId"=t."userId" AND chat."workspaceId"=pc."workspaceId"))
          AND EXISTS(SELECT 1 FROM ${bots} runtime WHERE runtime.id=pc."botId" AND runtime."ownerId"=pc."ownerId" AND runtime."workspaceId"=pc."workspaceId")))
      AND ((e.request->>'kind'='question_resume' AND s.id=o.id AND sa.id=oa.id AND s.status='stopped')
        OR (e.request->>'kind'='question_recover' AND s.status='failed' AND oa.position<sa.position
          AND (s."stopReason" IS NULL OR s."stopReason" NOT IN ('cancelled','revoked'))))`)
}

export function queuedQuestionSource(input: { userId: string; issueId: string; botId: string | null; sourceRunId: string }) {
  return pgStatement(sql`SELECT to_jsonb(q) AS question,to_jsonb(t) AS task,${ownerEvent} AS "ownerEventMatches",
      r.id AS "runId",r."botId" AS "runBotId",e."eventId",e.request,e.result
    FROM ${factoryTasks} t JOIN ${factoryAttempts} a ON a.id=t."attemptId" AND a."taskId"=t.id
    JOIN factory_questions q ON q."taskId"=t.id AND q."userId"=t."userId" AND q."issueId"=t."issueId"
    JOIN ${factoryAttempts} previous ON previous.id=q."attemptId" AND previous."taskId"=t.id AND previous.position+1=a.position
    JOIN ${agentRuns} r ON r.id=q."originRunId" AND r.id=previous."runId" AND r."userId"=t."userId" AND r."issueId"=t."issueId"
    JOIN ${factoryEvents} e ON e."taskId"=t.id AND e.request->'change'->>'action'='retry' AND e.result->'task'->>'attemptId'=a.id::text
    WHERE t."userId"=${input.userId} AND t."issueId"=${input.issueId} AND t."botId" IS NOT DISTINCT FROM ${input.botId}::uuid AND r.id=${input.sourceRunId}
      AND t.stage='execute' AND a.stage='execute' AND t.status='pending' AND a.status='pending' AND a."runId" IS NULL
      AND q.stage='execute' AND q.status='answered' AND q."candidateId" IS NULL AND t."candidateId" IS NULL
      AND (q."expiresAt" IS NULL OR q."expiresAt">clock_timestamp())
      AND r.status='stopped' AND r."stopRequestedAt" IS NULL AND r."startedAt" IS NOT NULL
      AND NULLIF(r."sessionId",'')=q."originSessionId"
      AND a.output->>'requestEpoch'=t."sourceEventId"::text
      AND previous.output->>'requestEpoch'=t."sourceEventId"::text
    FOR SHARE OF t,a,q,previous,r,e`)
}

export function questionRetry(task: Scope & { attemptId: string; revision: number }, questionId: string) {
  return pgStatement(sql`SELECT to_jsonb(q) AS question,${ownerEvent} AS "ownerEventMatches",r.id AS "runId",
      r."questionContinuation" AS continuation,r."botId" AS "runBotId",o."botId" AS "originBotId",q."continuationRunId",q."originRunId"
    FROM ${factoryTasks} t JOIN factory_questions q ON q."taskId"=t.id AND q.id=${questionId} AND q."userId"=t."userId" AND q."issueId"=t."issueId"
    JOIN ${factoryAttempts} a ON a.id=t."attemptId" AND a."taskId"=t.id AND a.stage=t.stage
    JOIN ${agentRuns} r ON r.id=a."runId" AND r."userId"=t."userId" AND r."issueId"=t."issueId"
    JOIN ${agentRuns} o ON o.id=q."originRunId" AND o."userId"=t."userId" AND o."issueId"=t."issueId"
    JOIN ${factoryAttempts} oa ON oa.id=q."attemptId" AND oa."taskId"=t.id AND oa."runId"=o.id
    LEFT JOIN computer_run_bindings rc ON rc."runId"=r.id LEFT JOIN computer_run_bindings oc ON oc."runId"=o.id
    JOIN ${devices} d ON d.id=r."deviceId" AND d."ownerId"=t."userId"
    WHERE t.id=${task.id} AND t."userId"=${task.userId} AND t."issueId"=${task.issueId} AND t."sourceEventId"=${task.sourceEventId} AND t."botId" IS NOT DISTINCT FROM ${task.botId}::uuid
      AND t."attemptId"=${task.attemptId} AND t.revision=${task.revision} AND t.stage=q.stage AND t."candidateId" IS NOT DISTINCT FROM q."candidateId"
      AND q.status='answered' AND q."answerId" IS NOT NULL AND q."answerFingerprint" IS NOT NULL
      AND r."stopRequestedAt" IS NULL AND o."stopRequestedAt" IS NULL AND o.status='stopped'
      AND r."sessionId"=q."originSessionId" AND o."sessionId"=q."originSessionId"
      AND r."deviceId"=o."deviceId" AND r."deviceRepoId"=o."deviceRepoId" AND r."agentId"=o."agentId" AND r."baseBranch" IS NOT DISTINCT FROM o."baseBranch"
      AND r."agentDefinition"->>'definitionDigest'=o."agentDefinition"->>'definitionDigest' AND COALESCE(r."agentDefinition"->>'definitionDigest','')<>''
      AND r."agentDefinition"->>'harness' IS NOT DISTINCT FROM o."agentDefinition"->>'harness' AND r."agentDefinition"->>'model' IS NOT DISTINCT FROM o."agentDefinition"->>'model'
      AND r."agentDefinition"->'subscription' IS NOT DISTINCT FROM o."agentDefinition"->'subscription'
      AND r."agentDefinition"->'apiKey' IS NOT DISTINCT FROM o."agentDefinition"->'apiKey'
      AND a.output->>'requestEpoch'=t."sourceEventId"::text
      AND oa.output->>'requestEpoch'=t."sourceEventId"::text
      AND ((r.id=q."originRunId" AND a.id=q."attemptId" AND r.status='stopped') OR (r.id=q."continuationRunId" AND r.status='failed' AND oa.position<a.position))
      AND ((rc."runId" IS NULL AND oc."runId" IS NULL AND d.kind='local') OR
        (rc."ownerId"=t."userId" AND oc."ownerId"=rc."ownerId" AND oc."workspaceId"=rc."workspaceId"
          AND rc."botId" IS NOT DISTINCT FROM oc."botId"
          AND (t."botId" IS NULL OR EXISTS(SELECT 1 FROM ${bots} chat WHERE chat.id=t."botId" AND chat."ownerId"=t."userId" AND chat."workspaceId"=rc."workspaceId"))
          AND EXISTS(SELECT 1 FROM ${bots} runtime WHERE runtime.id=rc."botId" AND runtime."ownerId"=rc."ownerId" AND runtime."workspaceId"=rc."workspaceId"))) FOR UPDATE OF q,a,r,o`)
}

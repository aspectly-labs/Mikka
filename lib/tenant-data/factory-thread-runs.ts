import 'server-only'
import { sql, type SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { PoolClient, QueryResultRow } from 'pg'
import { agentRuns, coordinatorEvents, runMessages } from '../db/schema'
import type { GitHubThreadEvent } from '@mikka/protocol/slash-commands'
import { MAILBOX_NOTIFICATION_LIMIT } from '../mailbox-notification-budget'
import type { RunReport } from '@mikka/protocol/run'
import type { FactoryCandidate } from '../factory/approval-dependencies'
import type { ThreadFactoryTask, ThreadFactoryWorkView } from '../factory/thread-work'

type Query = Pick<PoolClient,'query'>
const dialect = new PgDialect()
function rows<T extends QueryResultRow>(query: Query, statement: SQL) {
  const compiled = dialect.sqlToQuery(statement)
  return query.query<T>(compiled.sql,compiled.params)
}

// Factory-owned Thread runs use the same scoped data layer as other tenant
// reads and writes. Never infer a tenant from a free-standing execution ID.

type ThreadRunOutcome = {
  taskId: string; attemptId: string; outcome: ThreadFactoryTask['route']['outcome']; status: string; stopReason: string;
  sessionId: string | null; hasResponse: boolean; hasChanges: boolean; publicationStatus: string | null; pullUrl: string | null;
  threadId: string; sourceEventId: string; commit: string | null; remote: string | null; deviceId: string | null;
}


export function readQueuedThreadExecution(tx: Query, runId:string, userId:string, workspaceId:string, threadId:string, botId:string|null) {
  return rows<{ deviceKind:string; harness:string|null; repository:string|null }>(tx, sql`SELECT d.kind AS "deviceKind",r."agentDefinition"->>'harness' AS harness,
      r."agentDefinition"#>>'{projectExecution,repositoryKey}' AS repository
    FROM ${agentRuns} r JOIN devices d ON d.id=r."deviceId" AND d."ownerId"=r."userId"
    WHERE r.id=${runId} AND r."userId"=${userId} AND r."workspaceId"=${workspaceId} AND r.thread_id=${threadId} AND r."issueId" IS NULL
      AND r."botId" IS NOT DISTINCT FROM ${botId}::uuid AND r.kind='implement' AND r.status='queued' FOR UPDATE OF r`)
}

export function readExactThreadRetry(tx: Query, userId:string, previousRunId:string|null, retryRunId:string|null) {
  return rows<{ taskId:string; attemptId:string; priorId:string; retryId:string }>(tx, sql`SELECT t.id AS "taskId",a.id AS "attemptId",prior.id AS "priorId",retry.id AS "retryId"
    FROM factory_attempts a JOIN factory_tasks t ON t.id=a."taskId" AND t."attemptId"=a.id
    JOIN ${agentRuns} prior ON prior.id=a."runId" AND prior.thread_id=t.thread_id AND prior."userId"=t."userId"
      AND prior."workspaceId"=t."workspaceId" AND prior."botId" IS NOT DISTINCT FROM t."botId"
    JOIN ${agentRuns} retry ON retry."retryOf"=prior.id AND retry.thread_id=prior.thread_id AND retry."userId"=prior."userId"
      AND retry."workspaceId"=prior."workspaceId" AND retry."botId" IS NOT DISTINCT FROM prior."botId"
      AND retry."deviceId"=prior."deviceId" AND retry."deviceRepoId"=prior."deviceRepoId" AND retry.kind=prior.kind
      AND retry."agentDefinition"->'projectExecution'=prior."agentDefinition"->'projectExecution'
    WHERE prior."userId"=${userId} AND (${previousRunId}::uuid IS NULL OR prior.id=${previousRunId}) AND (${retryRunId}::uuid IS NULL OR retry.id=${retryRunId})
      AND t.stage='execute' AND t.status='running' AND a.status='running'
      AND prior."issueId" IS NULL AND prior."deletedAt" IS NULL AND prior."stopRequestedAt" IS NULL
      AND retry."issueId" IS NULL AND retry."deletedAt" IS NULL AND retry."stopRequestedAt" IS NULL
      AND retry.status='queued' AND
        ((prior."stopReason"='device_lost' AND prior.status='failed') OR
         (prior."stopReason"='quota_exhausted' AND prior.status IN ('paused','failed')))
    ORDER BY retry."createdAt",retry.id LIMIT 1 FOR UPDATE OF t,a`)
}

export function lockClaimedThreadWork(tx: Query, taskId:string, userId:string, runId:string, deviceId:string) {
  return rows<{ stage:string }>(tx, sql`SELECT t.stage FROM factory_tasks t
    JOIN factory_attempts a ON a.id=t."attemptId" AND a."taskId"=t.id AND a.status='running'
    JOIN ${agentRuns} r ON r.id=a."runId" AND r."userId"=t."userId" AND r.thread_id=t.thread_id
      AND r."workspaceId"=t."workspaceId" AND r."botId" IS NOT DISTINCT FROM t."botId"
    WHERE t.id=${taskId} AND t."userId"=${userId} AND t.status='running' AND t.stage IN ('execute','review')
      AND r.id=${runId} AND r."deviceId"=${deviceId} AND r."issueId" IS NULL AND r."deletedAt" IS NULL
      AND r."stopRequestedAt" IS NULL AND r.status='queued' FOR UPDATE OF t`)
}

export function lockCompletedThreadExecution(tx: Query, runId:string, userId:string) {
  return rows<ThreadRunOutcome>(tx, sql`SELECT t.id AS "taskId",a.id AS "attemptId",
      t.route->>'outcome' AS outcome,t.thread_id AS "threadId",t."sourceEventId",r.status,r."stopReason",r."sessionId",r."deviceId",
      (COALESCE(NULLIF(btrim(r."lastReply"),''),NULLIF(btrim(r.report->>'summary'),'')) IS NOT NULL OR EXISTS (
        SELECT 1 FROM run_chunks ch WHERE ch."runId"=r.id AND ch.chunk->>'type' IN ('text-delta','text')
          AND COALESCE(NULLIF(btrim(ch.chunk->>'delta'),''),NULLIF(btrim(ch.chunk->>'text'),'')) IS NOT NULL)) AS "hasResponse",
      CASE WHEN jsonb_typeof(r.report->'filesChanged')='array' THEN jsonb_array_length(r.report->'filesChanged')>0 ELSE false END AS "hasChanges",
      p.status AS "publicationStatus",p."pullRequest"->>'url' AS "pullUrl",p."pullRequest"->>'headSha' AS commit,p."remoteUrl" AS remote
    FROM factory_attempts a JOIN factory_tasks t ON t.id=a."taskId" AND t."attemptId"=a.id
    JOIN ${agentRuns} r ON r.id=a."runId" AND r."userId"=t."userId" AND r."workspaceId"=t."workspaceId"
      AND r.thread_id=t.thread_id AND r."botId" IS NOT DISTINCT FROM t."botId" AND r."issueId" IS NULL
    LEFT JOIN run_publications p ON p."runId"=r.id AND p."userId"=r."userId" AND p.thread_id=t.thread_id
    WHERE r.id=${runId} AND t."userId"=${userId} AND t.status='running' AND t.stage='execute' AND a.status='running'
      AND r.status IN ('succeeded','failed','stopped','cancelled') FOR UPDATE OF t,a`)
}

export function readOwnedThreadWorkResult(tx: Query, runId:string, userId:string, workspaceId:string) {
  return rows<ThreadFactoryWorkView>(tx, sql`SELECT t.stage,t.status,t.reason,
    CASE WHEN p.status='published' THEN p."pullRequest"->>'url' END AS "pullRequestUrl"
    FROM factory_attempts a JOIN factory_tasks t ON t.id=a."taskId"
    JOIN ${agentRuns} r ON r.id=a."runId" AND r.thread_id=t.thread_id AND r."userId"=t."userId" AND r."workspaceId"=t."workspaceId"
    JOIN threads th ON th.id=t.thread_id AND th.owner_id=t."userId" AND th.workspace_id=t."workspaceId" AND th.archived_at IS NULL
    LEFT JOIN factory_candidates c ON c.id=t."candidateId" AND c."taskId"=t.id
    LEFT JOIN run_publications p ON p."runId"=COALESCE(c."runId",r.id) AND p.thread_id=th.id AND p."userId"=r."userId"
    WHERE r.id=${runId} AND r."userId"=${userId} AND r."workspaceId"=${workspaceId} AND r."deletedAt" IS NULL LIMIT 1`)
}

export function readThreadReviewProducer(tx: Query, runId:string, userId:string, threadId:string, workspaceId:string, botId:string|null) {
  return rows<{ deviceId:string; agentId:string; deviceKind:"local"|"cloud"; environment:string|null; repoKey:string }>(tx, sql`SELECT r."deviceId",r."agentId",d.kind AS "deviceKind",
            th.environment_id AS environment,repo."repoPath" AS "repoKey"
          FROM ${agentRuns} r JOIN threads th ON th.id=r.thread_id AND th.owner_id=r."userId" AND th.workspace_id=r."workspaceId"
          JOIN devices d ON d.id=r."deviceId" AND d."ownerId"=r."userId"
          JOIN device_repos repo ON repo.id=r."deviceRepoId" AND repo."userId"=r."userId" AND repo."deviceId"=d.id
          WHERE r.id=${runId} AND r."userId"=${userId} AND th.id=${threadId} AND th.workspace_id=${workspaceId}
            AND th.bot_id IS NOT DISTINCT FROM ${botId}::uuid AND th.issue_id IS NULL AND th.archived_at IS NULL
            AND r."issueId" IS NULL AND r."deletedAt" IS NULL AND r.status='succeeded' AND repo."remoteUrl" IS NOT NULL`)
}

export function readThreadReviewer(tx: Query, runId:string, userId:string, threadId:string, workspaceId:string) {
  return rows<{ prompt:string; harness:string|null }>(tx, sql`SELECT prompt,"agentDefinition"->>'harness' AS harness
          FROM ${agentRuns} WHERE id=${runId} AND "userId"=${userId} AND thread_id=${threadId} AND "workspaceId"=${workspaceId} AND "issueId" IS NULL
            AND kind='acceptance' AND "agentDefinition"->>'readOnly'='true'`)
}

export function lockCompletedThreadReview(tx: Query, userId:string, runId:string) {
  return rows<ThreadFactoryTask & { checkRun: typeof agentRuns.$inferSelect; candidateSha:string; candidateEnvironment:string }>(tx, sql`SELECT t.*,t.thread_id AS "threadId",to_jsonb(r) AS "checkRun",c.sha AS "candidateSha",c.environment AS "candidateEnvironment"
      FROM factory_tasks t JOIN factory_attempts a ON a.id=t."attemptId" AND a."taskId"=t.id AND a.status='running' AND a.stage='review'
      JOIN factory_candidates c ON c.id=t."candidateId" AND c."taskId"=t.id
      JOIN ${agentRuns} r ON r.id=a."runId" AND r."userId"=t."userId" AND r."workspaceId"=t."workspaceId" AND r.thread_id=t.thread_id
        AND r."botId" IS NOT DISTINCT FROM t."botId" AND r."deletedAt" IS NULL
      WHERE t."userId"=${userId} AND r.id=${runId} AND t.stage='review' AND t.status='running' AND r."issueId" IS NULL
        AND r.status IN ('succeeded','failed','stopped','cancelled') FOR UPDATE OF t,a`)
}

export function appendThreadReviewerPrompt(tx: Query, runId:string, userId:string, threadId:string, workspaceId:string, suffix:string) {
  return rows(tx,sql`UPDATE ${agentRuns} SET prompt=prompt || ${suffix} WHERE id=${runId} AND "userId"=${userId}
    AND thread_id=${threadId} AND "workspaceId"=${workspaceId} AND "issueId" IS NULL AND kind='acceptance' AND status='queued'`)
}

export function readThreadCandidatePrompt(tx: Query, candidateId:string|null, taskId:string, userId:string, workspaceId:string, threadId:string, botId:string|null) {
  return rows<{prompt:string; promptTaskStart:number|null; promptTaskLength:number|null}>(tx, sql`SELECT r.prompt,r."promptTaskStart",r."promptTaskLength"
      FROM factory_candidates c JOIN ${agentRuns} r ON r.id=c."runId" AND r."userId"=${userId} AND r."workspaceId"=${workspaceId}
        AND r.thread_id=${threadId} AND r."botId" IS NOT DISTINCT FROM ${botId}::uuid AND r."issueId" IS NULL
      WHERE c.id=${candidateId} AND c."taskId"=${taskId}`)
}

export function lockFactoryCheckRun(tx: Query, runId:string, userId:string, issueId:string|null, threadId:string|null, workspaceId:string|null) {
  return rows<Omit<typeof agentRuns.$inferSelect,"report"> & { report:RunReport|null }>(tx, sql`SELECT * FROM ${agentRuns} WHERE id=${runId} AND "userId"=${userId} AND "issueId" IS NOT DISTINCT FROM ${issueId}::uuid
      AND (${issueId}::uuid IS NOT NULL OR (thread_id=${threadId} AND "workspaceId"=${workspaceId})) FOR UPDATE`)
}

export function readFactoryVisualProducer(tx: Query, candidateId:string, taskId:string, userId:string, issueId:string|null, threadId:string|null, workspaceId:string|null) {
  return rows<FactoryCandidate & { runId:string; kind:string; report:RunReport|null; sessionId:string|null; verifiedPullHead:string|null; sessionMatches:boolean }>(tx, sql`SELECT c.*,r.report,r."sessionId",p."pullRequest"->>'headSha' AS "verifiedPullHead",
      EXISTS (SELECT 1 FROM factory_attempts a WHERE a."taskId"=c."taskId" AND a."runId"=r.id
        AND a.stage='execute' AND a."sessionId"=r."sessionId") AS "sessionMatches"
    FROM factory_candidates c JOIN ${agentRuns} r ON r.id=c."runId" AND r."userId"=${userId} AND r."issueId" IS NOT DISTINCT FROM ${issueId}::uuid
    LEFT JOIN run_publications p ON p."runId"=r.id AND ${issueId}::uuid IS NULL AND p.thread_id=r.thread_id AND p."userId"=r."userId" AND p.status='published'
    WHERE (${issueId}::uuid IS NOT NULL OR (r.thread_id=${threadId} AND r."workspaceId"=${workspaceId})) AND c.id=${candidateId} AND c."taskId"=${taskId} AND r.status='succeeded' AND r."stopReason"='submitted'
      AND r."stopRequestedAt" IS NULL AND r."sessionId" IS NOT NULL AND r."sessionId"<>''
      AND r."startedAt" IS NOT NULL AND r."finishedAt" IS NOT NULL
      AND EXISTS (SELECT 1 FROM factory_attempts a WHERE a."taskId"=c."taskId" AND a."runId"=r.id AND a.stage='execute') FOR SHARE OF c,r`)
}

/** Scope retry lineage to the already authenticated owner and anchor tenant.
 * No lineage result grants a lease; the current Factory attempt is rechecked. */
export function readFactoryClaimBinding(tx: Query, userId:string, runId:string) {
  return rows<{id:string;userId:string;botId:string|null;threadId:string|null}>(tx,sql`WITH RECURSIVE lineage AS (
    SELECT id,"retryOf","workspaceId",0 AS depth,ARRAY[id] AS seen
    FROM ${agentRuns} WHERE id=${runId} AND "userId"=${userId}
    UNION ALL SELECT r.id,r."retryOf",r."workspaceId",l.depth+1,l.seen||r.id FROM ${agentRuns} r
      JOIN lineage l ON r.id=l."retryOf" AND r."workspaceId" IS NOT DISTINCT FROM l."workspaceId"
      WHERE r."userId"=${userId} AND l.depth<32 AND NOT r.id=ANY(l.seen)
    ) SELECT DISTINCT t.id,t."userId",t."botId",t.thread_id AS "threadId" FROM lineage l
      JOIN factory_attempts a ON a."runId"=l.id JOIN factory_tasks t ON t.id=a."taskId" AND t."userId"=${userId}
        AND (t."issueId" IS NOT NULL OR t."workspaceId"=l."workspaceId")`)
}

export function readOwnedPullThread(tx: Query, userId:string, workspaceId:string, runId:string) {
  return rows<{id:string}>(tx,sql`SELECT t.id FROM threads t
    WHERE t.owner_id=${userId} AND t.workspace_id=${workspaceId} AND t.issue_id IS NULL AND t.kind='work'
      AND t.archived_at IS NULL AND t.id=coalesce((SELECT r.thread_id FROM ${agentRuns} r WHERE r.id=${runId}
        AND r."userId"=${userId} AND r."workspaceId"=${workspaceId}
        AND r."issueId" IS NULL AND r."deletedAt" IS NULL),${runId}::uuid)`)
}

export type OwnedPullRow = {
  runId:string; issueId:string|null; pullRequest:{url?:unknown; title?:unknown; state?:unknown; headSha?:unknown}|null;
  intentState:string|null;
}

export function readOwnedThreadPullReceipts(tx: Query, userId:string, workspaceId:string, threadId:string, pageSize:number) {
  return rows<OwnedPullRow>(tx,sql`SELECT p."runId",p."issueId",p."pullRequest",i.state AS "intentState"
    FROM run_publications p
    JOIN ${agentRuns} r ON r.id=p."runId" AND r.thread_id=p.thread_id AND r."userId"=p."userId"
    JOIN threads t ON t.id=r.thread_id AND t.owner_id=r."userId" AND t.workspace_id=r."workspaceId"
    LEFT JOIN thread_pull_merge_intents i ON i."runId"=p."runId" AND i."workspaceId"=t.workspace_id
      AND i.repo=(regexp_match(p."pullRequest"->>'url','^https://github\\.com/([^/]+/[^/]+)/pull/[0-9]+'))[1]
      AND i.number=(regexp_match(p."pullRequest"->>'url','/pull/([0-9]+)'))[1]::integer AND i."ownerId"=${userId}
    WHERE p.thread_id=${threadId} AND p."userId"=${userId} AND t.workspace_id=${workspaceId}
      AND t.archived_at IS NULL AND r."deletedAt" IS NULL AND t.issue_id IS NULL AND p."issueId" IS NULL AND r."issueId" IS NULL
      AND p."pullRequest"->>'url' IS NOT NULL ORDER BY p."updatedAt" DESC,p."runId" LIMIT ${pageSize}`)
}

/** Host-only receipt anchor for the existing publication job's workspace lease. */
export function readPublicationWorkspace(tx: Query, runId:string) {
  return rows<{userId:string; workspaceId:string}>(tx,sql`SELECT p."userId",r."workspaceId"
    FROM run_publications p JOIN ${agentRuns} r ON r.id=p."runId" AND r."userId"=p."userId"
      AND (r."issueId"=p."issueId" OR (p."issueId" IS NULL AND r."issueId" IS NULL AND p.thread_id=r.thread_id))
    WHERE p."runId"=${runId} AND r."workspaceId" IS NOT NULL`)
}

type ThreadPullEventTarget = { runId:string; threadId:string; userId:string; workspaceId:string; remoteKey:string; url:string; head:string }
const nativePullEventSource = sql`FROM run_publications p
  JOIN ${agentRuns} r ON r.id=p."runId" AND r."userId"=p."userId" AND r.thread_id=p.thread_id AND r."issueId" IS NULL
  JOIN threads t ON t.id=r.thread_id AND t.owner_id=r."userId" AND t.workspace_id=r."workspaceId" AND t.issue_id IS NULL AND t.kind='work'
  JOIN factory_candidates c ON c."runId"=r.id AND c.kind='repository'
  JOIN factory_tasks f ON f.id=c."taskId" AND f."candidateId"=c.id AND f.thread_id=t.id AND f."userId"=t.owner_id AND f."workspaceId"=t.workspace_id AND f."issueId" IS NULL
  WHERE p.status='published' AND p."issueId" IS NULL AND t.archived_at IS NULL AND r."deletedAt" IS NULL AND r."stopRequestedAt" IS NULL
    AND p."pullRequest"->>'state' IN ('open','draft')`
const nativePullEventKey = (eventId:string) => sql`'published-thread-pull:' || t.id::text || ':' || lower(p."pullRequest"->>'url') || ':' || ${eventId}`
export function threadPullEventDedupe(target:ThreadPullEventTarget,eventId:string) {
  return `published-thread-pull:${target.threadId}:${target.url.toLowerCase()}:${eventId}`
}

export function readThreadPullEventTargets(tx:Query, remoteKey:string, prefix:string, urls:string[], head:string, eventId:string) {
  return rows<ThreadPullEventTarget>(tx,sql`SELECT DISTINCT ON (t.id,lower(p."pullRequest"->>'url'))
    r.id AS "runId",t.id AS "threadId",t.owner_id AS "userId",t.workspace_id AS "workspaceId",p."remoteKey",
    p."pullRequest"->>'url' AS url,p."pullRequest"->>'headSha' AS head
    ${nativePullEventSource}
    AND p."remoteKey"=${remoteKey} AND starts_with(lower(p."pullRequest"->>'url'),${prefix})
    AND (CASE WHEN ${urls.length}=0 THEN p."pullRequest"->>'headSha'=${head} ELSE lower(p."pullRequest"->>'url') IN (SELECT jsonb_array_elements_text(${JSON.stringify(urls)}::jsonb)) END)
    AND NOT EXISTS(SELECT 1 FROM ${coordinatorEvents} e WHERE e."userId"=t.owner_id AND e."dedupeKey"=${nativePullEventKey(eventId)})
    ORDER BY t.id,lower(p."pullRequest"->>'url'),p."createdAt" DESC,r.id`)
}

/** Atomically display the signed observation in the same Thread. A stale
 * publication, owner or stopped Thread can no longer receive it after the
 * original GitHub access check; an event can never add a run or approver. */
export function saveThreadPullEvent(tx:Query,target:ThreadPullEventTarget,id:string,event:GitHubThreadEvent) {
  const text = `GitHub ${event.event === 'review' ? 'review activity' : event.event === 'ci_failed' ? 'reported a CI failure' : 'completed a CI suite'} for ${target.url}.`
  const payload = JSON.stringify({ source:'published_thread_pull',threadSystemEvent:event,text })
  return rows<{id:string}>(tx,sql`WITH current AS (
    SELECT p."runId",t.owner_id AS "userId"
    ${nativePullEventSource}
    AND t.id=${target.threadId} AND t.owner_id=${target.userId} AND t.workspace_id=${target.workspaceId}
    AND r.id=${target.runId} AND p."remoteKey"=${target.remoteKey}
    AND p."pullRequest"->>'url'=${target.url} AND p."pullRequest"->>'headSha'=${target.head}
    LIMIT 1 FOR SHARE OF p
  ), recorded AS (
    INSERT INTO ${coordinatorEvents}(id,"userId",kind,"dedupeKey",payload,tier,"deliveredAt")
    SELECT ${id},"userId",'thread_system_event',${threadPullEventDedupe(target,event.id)},${payload}::jsonb,'background',now()
    FROM current ON CONFLICT DO NOTHING RETURNING id
  )
  INSERT INTO ${runMessages}(id,"runId","userId",text,origin,"mailboxWakeDepth","deliveredAt")
  SELECT recorded.id,current."runId",current."userId",${text},'peer',${MAILBOX_NOTIFICATION_LIMIT},now()
  FROM recorded CROSS JOIN current RETURNING id`)
}

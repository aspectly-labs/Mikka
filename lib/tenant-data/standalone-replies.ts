import type { Pool } from 'pg'
import type { ThreadMessageControl } from '../thread-continue'
import { jsonbSafeUuidSql, jsonbTextSql } from '../primitives/jsonb-predicates'
import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { firstWorkerAnchor } from './foreman-work'
import { pgStatement } from './pg-statement'
import { standaloneRunBinding } from './thread-bindings'
import { agentRuns } from '../db/schema'

// Both the due timer and its recovery pass must see the same pending roots.
// A claimed message needs its original turn even if its successor exists.
// For unclaimed input, a prior success must not wake an active conversation.
const standaloneReplyCandidates = sql`
  FROM thread_queued_messages q
  JOIN ${agentRuns} root ON root.id=q."rootRunId" AND root."userId"=q."userId" AND root."workspaceId"=q."workspaceId"
  JOIN LATERAL (
    SELECT r.status,r."stopRequestedAt" FROM ${agentRuns} r
    WHERE r.thread_id=root.thread_id AND r."userId"=q."userId" AND r."workspaceId"=q."workspaceId"
      AND r."issueId" IS NULL AND r."botId" IS NOT DISTINCT FROM root."botId" AND r."deletedAt" IS NULL
      AND (q.status='queued' OR r.id=q."claimRunId")
    ORDER BY r."createdAt" DESC,r.id DESC LIMIT 1
  ) turn ON true
  WHERE q."systemEvent" IS NULL AND root."issueId" IS NULL AND root.thread_id IS NOT NULL
    AND root."deletedAt" IS NULL AND root."threadReplacedBy" IS NULL
    AND (q.status='queued' OR (q.status='delivering' AND q."claimMode"='afterRun'))
    AND turn.status='succeeded' AND turn."stopRequestedAt" IS NULL`

export const standaloneReplyDueSql = new PgDialect().sqlToQuery(sql`
  SELECT min(coalesce(q."nextSystemAttemptAt",now())), 'standaloneReplies'
  ${standaloneReplyCandidates}`).sql

export const queueSupported = sql`(target."issueId" IS NOT NULL AND target."deviceRepoId" IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM factory_attempts f WHERE f."runId"=target.id AND f.stage IN ('review','verify','monitor')))`

/** Derive the target from the bound thread and current worker. The caller
 * never gets to substitute another thread, device or Foreman session. */
export async function factoryReplyTarget(db: Pick<Pool, 'query'>, ownerId: string, threadId: string, runId: string) {
  const { rows: [target] } = await db.query<{question: boolean; outcome: string | null}>(...pgStatement(sql`
    SELECT f.outcome, r.status='waiting_input' OR EXISTS (
        SELECT 1 FROM factory_questions q WHERE q."userId"=r."userId" AND q."originRunId"=r.id
          AND q.status IN ('open','waiting_user','blocked','resuming')) AS question
    FROM ${agentRuns} r JOIN factory_thread_turns f ON f.thread_id=r.thread_id AND f.owner_id=r."userId"
      AND f.workspace_id=r."workspaceId" AND f.bot_id=r."botId"
    WHERE r.id=${runId} AND r."userId"=${ownerId} AND r.thread_id=${threadId}
      AND r."threadRelation" IS DISTINCT FROM 'fork'
    ORDER BY f.created_at DESC,f.attempt_id DESC LIMIT 1`))
  if (target) return {...target, started:true}
  const first = await firstWorkerAnchor(db, ownerId, threadId, runId)
  return first ? { question:first.question, outcome:null, started:false } : undefined
}

/** Stop the unclaimed tail together with the exact Eve continuation. A
 * later manual request must not deliver abandoned messages as new work. */
export function failRemainingReplies(client: Pick<Pool, 'query'>,
  scope: { ownerId: string; workspaceId: string; threadId: string }) {
  return client.query(...pgStatement(sql`
    UPDATE thread_queued_messages q SET status='failed',"failureCode"='threadDeliveryUnavailable'
    FROM ${agentRuns} r WHERE r.id=q."rootRunId" AND r.thread_id=${scope.threadId}
      AND r."userId"=${scope.ownerId} AND r."workspaceId"=${scope.workspaceId}
      AND q."userId"=r."userId" AND q."workspaceId"=r."workspaceId"
      AND q."systemEvent" IS NULL AND q.status='queued'`))
}

export function replyCapabilities(ownerId: string, latestRunId: string) {
  return sql`SELECT target."workspaceId",target.status,target."stopRequestedAt",target."agentDefinition"->>'harness' AS harness,
       EXISTS (SELECT 1 FROM devices d WHERE d.id=target."deviceId" AND d."ownerId"=target."userId" AND d.harnesses @> '[{"harness":"codex","installed":true,"activeTurnSteer":true}]'::jsonb) AS "canSteer",
       (${queueSupported} OR (target."issueId" IS NULL AND EXISTS (
         ${standaloneRunBinding(ownerId, { workspaceFrom: 'target' }, latestRunId)}))) AS continuable
       FROM ${agentRuns} target JOIN agents a ON a.id=target."agentId" WHERE target.id=${latestRunId} AND target."userId"=${ownerId}
         AND target."threadRelation" IS DISTINCT FROM 'fork'`
}

// Rotate every selected root before delivery so one unavailable machine cannot starve others.
export const deferStandaloneReplies = sql`
    WITH candidates AS (
      SELECT q."userId",q."rootRunId" ${standaloneReplyCandidates}
        AND coalesce(q."nextSystemAttemptAt",'-infinity')<=now()
      GROUP BY q."userId",q."rootRunId"
      ORDER BY min(coalesce(q."nextSystemAttemptAt",q."createdAt")),q."rootRunId" LIMIT 40
    ), deferred AS (
      UPDATE thread_queued_messages q SET "nextSystemAttemptAt"=now()+interval '60 seconds'
      FROM candidates c WHERE q."rootRunId"=c."rootRunId" AND q."userId"=c."userId"
        AND q."systemEvent" IS NULL AND (q.status='queued' OR (q.status='delivering' AND q."claimMode"='afterRun'))
      RETURNING q."userId",q."rootRunId",q."claimRunId"
    ) SELECT DISTINCT ON ("rootRunId") * FROM deferred ORDER BY "rootRunId","claimRunId" NULLS LAST`

// A quota or lease retry has no sent queue receipt of its own. Wake the
// same standalone Thread without rewriting the original reply's anchor.
// A fast worker may finish before the host commits registration. Leave
// the reply editable until registration or lifecycle recovery wakes it.
export function possibleDelivery(userId: string, runId: string, systemRoot?: string) {
  return sql`SELECT bool_or(q.status='delivering') AS "hasClaim"
    FROM thread_queued_messages q JOIN ${agentRuns} r ON r.id=${runId}
    AND r."userId"=q."userId" AND r."workspaceId"=q."workspaceId" WHERE q."userId"=${userId} AND q.status IN ('queued','delivering')
    AND NOT (q.status='queued' AND q."systemEvent" IS NULL AND r."issueId" IS NULL AND r.thread_id IS NOT NULL
      AND r.status='succeeded' AND r."stopRequestedAt" IS NULL AND EXISTS (
        SELECT 1 FROM thread_machines m WHERE m."runId"=r.id AND m."ownerId"=r."userId"
          AND m."workspaceId"=r."workspaceId" AND m."issueId" IS NULL AND m.state<>'ended'
          AND (m."workerLeaseId" IS NOT NULL OR m."workerLeaseUntil">now() OR m.state='starting'
            OR (m.state='running' AND m.lifecycle->>'phase' IN ('pause_failed','needs_reconciliation','provisioning')))))
    AND (q."claimRunId"=${runId} OR q."runId"=${runId} OR (q."systemEvent" IS NOT NULL AND q."rootRunId"=${systemRoot ?? null})
      OR (q."systemEvent" IS NULL AND r."issueId" IS NULL AND EXISTS (
        SELECT 1 FROM ${agentRuns} root WHERE root.id=q."rootRunId" AND root.thread_id=r.thread_id
          AND root."userId"=r."userId" AND root."workspaceId"=r."workspaceId" AND root."issueId" IS NULL))
      OR EXISTS (SELECT 1 FROM thread_queued_messages previous WHERE previous."rootRunId"=q."rootRunId"
      AND previous."sentRunId"=${runId})) GROUP BY q."userId"`
}

export const queueControlKey = (queueId: string) => `thread-queue-control:${queueId}`

export async function readQueuedControl(query: Pick<Pool, 'query'>, userId: string, queueId: string): Promise<ThreadMessageControl | undefined> {
  const { rows: [row] } = await query.query<{ control: unknown }>(
    `SELECT payload->'threadQueuedControl' AS control FROM coordinator_events WHERE "userId"=$1 AND "dedupeKey"=$2 LIMIT 1`,
    [userId, queueControlKey(queueId)],
  )
  return row?.control && typeof row.control === 'object' ? (row.control as ThreadMessageControl) : undefined
}

export const replySlot = 'coalesce(q."slotAt",q."createdAt"),coalesce(q."slotId",q.id)'

// Include hidden events in the window so they separate, but never expose, movable pairs.
export const pendingReplyRows = `WITH pending(id,text,status,"failureCode","requestId","canSendNow",at_slot,id_slot,hidden,revision) AS (
       SELECT q.id,q.text,q.status,q."failureCode",q."requestId",
         coalesce(${jsonbTextSql(`ce.payload->'threadQueuedControl'`, 'kind')} <> 'compact', true) AS "canSendNow",
         ${replySlot},q."systemEvent" IS NOT NULL,
         CASE WHEN q.status='queued' AND q."systemEvent" IS NULL THEN coalesce(q."slotRevision",q.id) END
       FROM thread_queued_messages q
       LEFT JOIN coordinator_events ce ON ce."userId"=q."userId" AND ce."dedupeKey"=('thread-queue-control:' || q.id::text)
       WHERE q."userId"=$1 AND q."workspaceId"=$2 AND q."rootRunId"=$3 AND q.status IN ('queued','delivering','failed')
         AND NOT EXISTS (SELECT 1 FROM factory_thread_turns f WHERE f.owner_id=q."userId"
           AND f.workspace_id=q."workspaceId" AND f.request_id=q.id)
       UNION ALL
       SELECT m.id,e.payload->>'text',CASE WHEN m.failure IS NOT NULL OR r.status NOT IN ('running','preparing','waiting_input','finishing') THEN 'failed' ELSE 'delivering' END,
         CASE WHEN m.failure IS NOT NULL OR r.status NOT IN ('running','preparing','waiting_input','finishing') THEN 'threadDeliveryUnavailable' END,
         ${jsonbSafeUuidSql(`e.payload->'threadSubmission'`, 'requestId')},false AS "canSendNow",m."createdAt",m.id,false,NULL::uuid
       FROM coordinator_events e JOIN run_messages m ON m.id=e.id AND m."userId"=e."userId"
       JOIN agent_runs r ON r.id=m."runId" AND r."userId"=m."userId" AND r."workspaceId"=$2
       WHERE e."userId"=$1 AND e.payload#>>'{threadSubmission,rootRunId}'=$3::uuid::text
         AND e.payload#>>'{threadSubmission,delivery}'='steer' AND m."deliveredAt" IS NULL
     ), ordered AS (
       SELECT *, CASE WHEN revision IS NOT NULL THEN lag(revision) OVER slots END AS "moveUpToken",
                 CASE WHEN revision IS NOT NULL THEN lead(revision) OVER slots END AS "moveDownToken"
       FROM pending WINDOW slots AS (ORDER BY at_slot,id_slot)
     )
     SELECT id,text,status,"failureCode","requestId","canSendNow","moveUpToken","moveDownToken"
     FROM ordered WHERE NOT hidden ORDER BY at_slot,id_slot`

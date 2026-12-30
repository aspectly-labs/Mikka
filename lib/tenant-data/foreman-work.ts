import { sql } from 'drizzle-orm'
import { factoryOutcome, type FactoryOutcome } from '../factory/contract'
import { blueprintReceipt } from '../factory/blueprint-spec'
import { agentRuns, issues, bots, devices, threads } from '../db/schema'
import { pgStatement } from './pg-statement'
import type { FactoryTask } from '../factory/store'
import type { PoolClient } from 'pg'
import type { TaskDestination } from '../task-destination'
import { ActionFailureError } from '../action-error'

type Scope = { ownerId:string; workspaceId:string; botId:string; threadId:string; environmentId:string }

/** A Bot or automation may create real work before a person writes in
 * that thread. Its current authorized worker supplies the first anchor.
 * This is not a synthetic Eve message, and it cannot supply a new target. */
export async function firstWorkerAnchor(client: Pick<PoolClient,'query'>,
  ownerId: string, threadId: string, runId: string) {
  const { rows: [row] } = await client.query<{
    workspaceId: string; botId: string; environmentId: string; deviceId: string | null
    repositoryKey: string | null; question: boolean
  }>(...pgStatement(sql`
    SELECT t.workspace_id AS "workspaceId",t.bot_id AS "botId",t.environment_id AS "environmentId",
      CASE WHEN d.kind='local' THEN d.id END AS "deviceId",
      r."agentDefinition"#>>'{projectExecution,repositoryKey}' AS "repositoryKey",
      r.status='waiting_input' OR EXISTS (SELECT 1 FROM factory_questions q WHERE q."userId"=r."userId"
        AND q."originRunId"=r.id AND q.status IN ('open','waiting_user','blocked','resuming')) AS question
    FROM ${threads} t JOIN ${bots} b ON b.id=t.bot_id AND b."ownerId"=t.owner_id
      AND b."workspaceId"=t.workspace_id AND b."environmentId"=t.environment_id AND b."archivedAt" IS NULL
    JOIN ${agentRuns} r ON r.thread_id=t.id AND r."userId"=t.owner_id AND r."workspaceId"=t.workspace_id
      AND r."botId"=t.bot_id AND r."issueId"=t.issue_id
    JOIN ${devices} d ON d.id=r."deviceId" AND d."ownerId"=r."userId"
    JOIN factory_attempts a ON a."runId"=r.id AND a.stage IN ('spec','execute','review')
    JOIN factory_tasks ft ON ft.id=a."taskId" AND ft."userId"=t.owner_id AND ft."workspaceId"=t.workspace_id
      AND ft."botId"=t.bot_id AND ft."issueId"=t.issue_id AND ft.status<>'revoked'
    WHERE t.id=${threadId} AND t.owner_id=${ownerId} AND t.kind='work' AND t.archived_at IS NULL
      AND r.id=${runId} AND r."deletedAt" IS NULL AND r."threadReplacedBy" IS NULL AND r."conversationArchivedAt" IS NULL
      AND a.output#>>'{blueprint,digest}'=${blueprintReceipt([]).digest}
      AND NOT EXISTS (SELECT 1 FROM factory_thread_turns f WHERE f.thread_id=t.id AND f.owner_id=t.owner_id
        AND f.workspace_id=t.workspace_id)
    LIMIT 1`))
  if (!row) return
  const machine = row.deviceId ? {kind:'device' as const,deviceId:row.deviceId} : {kind:'cloud' as const}
  return { ownerId, workspaceId:row.workspaceId, threadId, botId:row.botId, environmentId:row.environmentId,
    settings:{machine, repositoryKey:row.repositoryKey ?? undefined}, question:row.question }
}

/** Reuse an issue thread only when this is still its latest completed
 * worker. Triage may have taken time while the task moved on. Never attach a
 * new request by repository name, or overwrite a pending plan decision. */
export async function existingIssue(client: PoolClient, input: { userId:string; workspaceId:string; botId:string; environmentId:string; threadId?:string; previousRunId?:string; repositoryKey?:string; machine: TaskDestination }) {
  const { userId, workspaceId, botId, environmentId, threadId, previousRunId, machine, repositoryKey } = input
  const { rows: [issue] } = await client.query(...pgStatement(sql`SELECT i.id,i.title,i.content FROM threads t
    JOIN ${issues} i ON i.id=t.issue_id AND i."workspaceId"=t.workspace_id
    JOIN ${agentRuns} r ON r.thread_id=t.id AND r."issueId"=i.id AND r."userId"=t.owner_id
      AND r."workspaceId"=t.workspace_id AND r."botId"=t.bot_id
    JOIN factory_attempts a ON a."runId"=r.id
    JOIN factory_tasks ft ON ft.id=a."taskId" AND ft."issueId"=i.id AND ft."userId"=t.owner_id
      AND ft."workspaceId"=t.workspace_id AND ft."botId"=t.bot_id
    WHERE t.id=${threadId} AND t.owner_id=${userId} AND t.workspace_id=${workspaceId} AND t.bot_id=${botId} AND t.environment_id=${environmentId}
      AND t.kind='work' AND t.archived_at IS NULL AND r.id=${previousRunId} AND r."finishedAt" IS NOT NULL
      AND r."deletedAt" IS NULL AND r."threadReplacedBy" IS NULL AND r."conversationArchivedAt" IS NULL
      AND r."agentDefinition"#>'{projectExecution,repositoryKey}'=${JSON.stringify(repositoryKey ?? null)}::jsonb
      AND ft.stage NOT IN ('spec','publish')
      AND (${machine.kind === 'device' ? machine.deviceId : null}::uuid IS NULL OR r."deviceId"=${machine.kind === 'device' ? machine.deviceId : null})
      AND NOT EXISTS (SELECT 1 FROM ${agentRuns} fresh WHERE fresh.thread_id=t.id AND fresh."deletedAt" IS NULL
        AND fresh."finishedAt" IS NULL)
    FOR UPDATE OF r,ft`))
  if (!issue) throw new ActionFailureError('threadCannotContinue')
  return issue
}

export async function bindEmptyWorkThread(client: PoolClient, scope: Scope, issueId: string) {
  const { ownerId:userId, workspaceId, botId, environmentId }=scope
    const linked = await client.query(...pgStatement(sql`UPDATE threads t SET issue_id=${issueId} WHERE t.id=${scope.threadId} AND t.owner_id=${userId} AND t.workspace_id=${workspaceId}
      AND t.bot_id=${botId} AND t.environment_id=${environmentId} AND t.kind='work' AND t.archived_at IS NULL AND t.issue_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM ${agentRuns} r WHERE r.thread_id=t.id)`))
    if (linked.rowCount !== 1) throw new ActionFailureError('threadReplaced')
}

/** The latest visible run may be a read-only review. It is never the payer
 * of the owner's next implementation. Only the current candidate links them. */
export function candidateProducer(threadId: string, latestRunId: string) {
  return sql`SELECT c."runId"
    FROM factory_candidates c
    JOIN factory_tasks t ON t.id=c."taskId" AND t."candidateId"=c.id
    JOIN factory_attempts a ON a."taskId"=t.id AND a."runId"=${latestRunId}
    JOIN factory_attempts executor ON executor."runId"=c."runId" AND executor."taskId"=t.id AND executor.stage='execute'
    JOIN ${agentRuns} visible ON visible.id=a."runId" AND visible."userId"=t."userId" AND visible."botId"=t."botId"
      AND visible."workspaceId"=t."workspaceId" AND visible."issueId"=t."issueId" AND visible.thread_id=${threadId}
    JOIN ${agentRuns} producer ON producer.id=c."runId" AND producer."userId"=t."userId" AND producer."botId"=t."botId"
      AND producer."workspaceId"=t."workspaceId" AND producer."issueId"=t."issueId" AND producer.thread_id=visible.thread_id
    WHERE t.stage IN ('review','approval') AND t.status NOT IN ('revoked','cancelled')
      AND (a.id=executor.id OR (a.stage='review' AND a."candidateId"=c.id))
      AND a.output->>'requestEpoch'=t."sourceEventId"::text AND executor.output->>'requestEpoch'=t."sourceEventId"::text
      AND visible."finishedAt" IS NOT NULL AND visible."deletedAt" IS NULL AND visible."threadReplacedBy" IS NULL
      AND producer."finishedAt" IS NOT NULL AND producer."deletedAt" IS NULL AND producer."threadReplacedBy" IS NULL`
}

export async function boundWorkerContext(client:PoolClient,scope:Scope,runId:string) {
  const { ownerId, workspaceId, botId, threadId }=scope
  // A standalone thread shares its task with subsequent Foreman turns. An
  // answer or failed dispatch cannot revive a cancelled worker's grant.
        const latestRun = await client.query(...pgStatement(sql`SELECT r.id AS "runId", a."taskId", a.id AS "attemptId", a.stage,
          COALESCE(a.output->'delegation',a.output->'blueprint') AS path, t.stage AS "currentStage",
          t."attemptId" AS "currentAttemptId", t."issueId",
          CASE WHEN t."issueId" IS NULL AND a.status='cancelled' THEN 'cancelled' ELSE t.status END AS status,
          t.route,t.revision,t."candidateId",producer."runId" AS "producerRunId",
          EXISTS (SELECT 1 FROM factory_deliverable_acceptances receipt
            WHERE receipt."taskId"=t.id AND receipt."candidateId"=t."candidateId"
              AND receipt."userId"=t."userId") AS accepted
          FROM ${agentRuns} r JOIN factory_attempts a ON a."runId"=r.id
          JOIN factory_tasks t ON t.id=a."taskId" AND t."userId"=r."userId" AND t."workspaceId"=r."workspaceId"
            AND t."issueId" IS NOT DISTINCT FROM r."issueId" AND t."botId"=r."botId"
          LEFT JOIN factory_candidates producer ON a.stage='review' AND producer.id=t."candidateId"
            AND producer.id=a."candidateId" AND producer."taskId"=t.id
          WHERE r.id=${runId} AND r.thread_id=${threadId}
          AND r."userId"=${ownerId} AND r."workspaceId"=${workspaceId} AND r."botId"=${botId}
          AND t.status <> 'revoked'
          AND r."finishedAt" IS NOT NULL AND r.status IN ('succeeded','stopped','cancelled','failed')
          AND r."deletedAt" IS NULL AND r."threadReplacedBy" IS NULL AND r."conversationArchivedAt" IS NULL
          AND NOT EXISTS (SELECT 1 FROM factory_questions q WHERE q."userId"=r."userId"
            AND q."originRunId"=r.id AND q.status IN ('open','waiting_user','blocked','resuming')) FOR SHARE OF r`))
        if (latestRun.rowCount !== 1) throw new ActionFailureError('threadCannotContinue')
  const {route,producerRunId,...bound} = latestRun.rows[0]!
  return { ...bound, ...(producerRunId ? {producerRunId} : {}), ...(bound.issueId ? {outcome:factoryOutcome({route})} : {}) } as {producerRunId?:string;outcome?:FactoryOutcome;revision:number;candidateId:string|null;accepted:boolean;runId:string;taskId:string;attemptId:string;stage:string;path:unknown;currentStage:string;currentAttemptId:string;issueId:string|null;status:string}
}

/** Only the attempt's frozen predecessor may provide context. Never expose a
 * work tree, raw event log, provider settings or an unrelated worker to Eve. */
export async function previousWorkerReport(client: Pick<PoolClient,'query'>, scope: Omit<Scope,'environmentId'> & {attemptId:string}) {
  const {ownerId,workspaceId,botId,threadId,attemptId} = scope
  const {rows:[report]} = await client.query<{runId:string; stage:string; status:string; summary:string}>(...pgStatement(sql`
    SELECT r.id AS "runId", prior.stage,r.status, left(coalesce(nullif(r.report->>'summary',''),r."lastReply",''),3000) AS summary
    FROM factory_attempts entry JOIN factory_tasks task ON task.id=entry."taskId"
    JOIN factory_attempts prior ON prior.id::text=entry.output#>>'{continuation,attemptId}'
      AND prior."taskId"::text=entry.output#>>'{continuation,taskId}'
    JOIN ${agentRuns} r ON r.id=prior."runId" AND r.id::text=entry.output#>>'{continuation,runId}'
    WHERE entry.id=${attemptId} AND task."attemptId"=entry.id AND task."threadId"=${threadId}
      AND task."userId"=${ownerId} AND task."workspaceId"=${workspaceId} AND task."botId"=${botId}
      AND r.thread_id=task."threadId" AND r."userId"=task."userId" AND r."workspaceId"=task."workspaceId" AND r."botId"=task."botId"
      AND r."finishedAt" IS NOT NULL AND r."deletedAt" IS NULL AND r."threadReplacedBy" IS NULL AND r."conversationArchivedAt" IS NULL`))
  return report
}

export async function continuingRequest(tx:PoolClient, task: Pick<FactoryTask,'userId'|'issueId'|'botId'|'sourceEventId'|'id'|'attemptId'>, sourceEventId:string) {
  const { rows: [source] } = await tx.query(...pgStatement(sql`SELECT e.payload, previous_work.output->'delegation' AS delegation,
      a.id=${task.attemptId} AND a.stage='execute' AND r."finishedAt" IS NOT NULL AS "canSelectModel",
      ft.settings->'workerModel' AS "workerModel", ft.request_id AS "requestId",
      a.stage='execute' AND r."finishedAt" IS NOT NULL AND a.output->>'requestEpoch'=${task.sourceEventId}::text
        AND EXISTS (SELECT 1 FROM factory_candidates c WHERE c."taskId"=a."taskId" AND c."runId"=a."runId"
          AND c.id::text=previous_work.output#>>'{delegation,continuation,candidateId}') AS "isProducer"
    FROM coordinator_events e
    JOIN coordinator_events previous ON previous.id=${task.sourceEventId}
    JOIN factory_attempts a ON a."taskId"=${task.id}
    JOIN ${agentRuns} r ON r.id=a."runId" AND r.id::text=e.payload->>'previousRunId' AND r."userId"=${task.userId} AND r."issueId"=${task.issueId}
    LEFT JOIN factory_thread_turns ft ON ft.owner_id=e."userId" AND ft.bot_id=e."botId" AND ft.workspace_id=r."workspaceId"
      AND ft.thread_id=r.thread_id AND ft.attempt_id::text=e.payload->>'foremanAttemptId' AND ft.outcome IS NULL
    LEFT JOIN factory_attempts previous_work ON previous_work.id=ft.attempt_id AND previous_work.status='passed'
      AND previous_work.output->>'foremanOutcome'='execution'
    WHERE e.id=${sourceEventId} AND e."userId"=${task.userId} AND e."issueId"=${task.issueId} AND e."botId" IS NOT DISTINCT FROM ${task.botId}::uuid
      AND e.kind='user_message' AND e.payload->>'source'='thread_continuation'
      AND e."createdAt">=previous."createdAt"`))
  return source
}

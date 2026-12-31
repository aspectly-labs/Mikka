import { sql } from 'drizzle-orm'
import { UNFINISHED_RUN_STATUSES } from '../agent-run-statuses'
import { factoryOutcome } from '../factory/contract'
import { blueprintReceipt } from '../factory/blueprint-spec'
import { factoryCandidateEvidence } from '../factory/public-flow'
import { agentRuns, issues, bots, devices, threads } from '../db/schema'
import { jsonbSafeUuid } from '../primitives/jsonb-predicates'
import { pgStatement } from './pg-statement'
import { threadParentVisible } from './thread-bindings'
import type { FactoryTask } from '../factory/store'
import type { PoolClient } from 'pg'
import type { TaskDestination } from '../task-destination'
import { ActionFailureError } from '../action-error'

type Scope = { ownerId:string; workspaceId:string; botId:string; threadId:string; environmentId:string }

// Every Foreman lookup binds the prior Worker as r. Historical forks are read-only.
const availableWorker = sql`r."deletedAt" IS NULL AND r."threadReplacedBy" IS NULL
  AND r."conversationArchivedAt" IS NULL AND r."threadRelation" IS DISTINCT FROM 'fork'`

// A read-only boundary can put the queued request in a new work thread.
// The queue records the first Worker. Later stages of the same task have
// different run IDs and must present the same file in their frozen input.
export async function queuedChildRequest(client: Pick<PoolClient,'query'>, ownerId: string, workspaceId: string,
  taskId: string, fileRunId: string) {
  const { rows: [request] } = await client.query<{ text: string }>(...pgStatement(sql`
    SELECT q.text FROM factory_attempts dispatch
    JOIN ${agentRuns} r ON r.id=dispatch."runId"
    JOIN factory_thread_turns child ON child.worker_run_id=r.id AND child.thread_id=r.thread_id
      AND child.owner_id=r."userId" AND child.workspace_id=r."workspaceId" AND child.bot_id=r."botId"
    JOIN factory_attempts a ON a.id=child.attempt_id
    JOIN factory_thread_turns parent ON parent.attempt_id=${jsonbSafeUuid(sql`a.output`, 'delegatedBy')}
      AND parent.worker_run_id=r.id AND parent.owner_id=child.owner_id AND parent.workspace_id=child.workspace_id
      AND parent.bot_id=child.bot_id AND parent.environment_id=child.environment_id AND parent.message=child.message
    JOIN factory_attempts prior ON prior.id=parent.attempt_id
    JOIN thread_queued_messages q ON q.id=parent.request_id AND q."sentRunId"=r.id AND q.text=parent.message
      AND q."userId"=r."userId" AND q."workspaceId"=r."workspaceId" AND q.status='sent'
      AND q."claimMode"='afterRun' AND q."systemEvent" IS NULL AND q."claimRunId"::text=prior.output#>>'{continuation,runId}'
    JOIN ${agentRuns} source ON source.id=${fileRunId} AND source.thread_id=parent.thread_id
      AND source."userId"=parent.owner_id AND source."workspaceId"=parent.workspace_id AND source."botId"=parent.bot_id
      AND source."deletedAt" IS NULL AND source."threadReplacedBy" IS NULL AND source."conversationArchivedAt" IS NULL
    WHERE dispatch."taskId"=${taskId} AND r."userId"=${ownerId} AND r."workspaceId"=${workspaceId}`))
  return request?.text
}

/** A Bot or automation may create real work before a person writes in
 * that thread. Its current authorized worker supplies the first anchor.
 * This is not a synthetic Eve message, and it cannot supply a new target. */
export async function firstWorkerAnchor(client: Pick<PoolClient,'query'>,
  ownerId: string, threadId: string, runId: string) {
  const { rows: [row] } = await client.query<{
    workspaceId: string; botId: string; environmentId: string; deviceId: string | null
    repositoryKey: string | null; question: boolean; delivery: 'pull_request' | null; needsSpec: boolean | null
  }>(...pgStatement(sql`
    SELECT t.workspace_id AS "workspaceId",t.bot_id AS "botId",t.environment_id AS "environmentId",
      CASE WHEN d.kind='local' THEN d.id END AS "deviceId",
      r."agentDefinition"#>>'{projectExecution,repositoryKey}' AS "repositoryKey",
      CASE WHEN ft.route->>'outcome'='pull_request' THEN 'pull_request' END AS delivery,
      ft.route->'needsSpec' AS "needsSpec",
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
      AND r.id=${runId} AND ${availableWorker}
      AND a.output#>>'{blueprint,digest}'=${blueprintReceipt([]).digest}
      AND a.output->>'requestEpoch'=ft."sourceEventId"::text
      AND NOT EXISTS (SELECT 1 FROM factory_thread_turns f WHERE f.thread_id=t.id AND f.owner_id=t.owner_id
        AND f.workspace_id=t.workspace_id)
    LIMIT 1`))
  if (!row) return
  return { ownerId, workspaceId:row.workspaceId, threadId, botId:row.botId, environmentId:row.environmentId,
    deviceId:row.deviceId, settings:{repositoryKey:row.repositoryKey ?? undefined,
      delivery:row.delivery ?? undefined, needsSpec:row.needsSpec ?? undefined}, question:row.question }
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
      AND ${availableWorker}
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

// Both the continuation menu and every request-epoch writer use this fence.
// An in-flight merge also owns the candidate until GitHub settles the request.
const revisionAvailable = sql`t.stage<>'publish' AND (t.stage<>'approval' OR (t.status<>'passed'
  AND NOT EXISTS (SELECT 1 FROM factory_merges m WHERE m."taskId"=t.id AND m."candidateId"=t."candidateId"
    AND m."userId"=t."userId" AND m.status IN ('merging','merged'))
  AND NOT EXISTS (SELECT 1 FROM factory_deliverable_acceptances ack WHERE ack."taskId"=t.id
    AND ack."candidateId"=t."candidateId" AND ack."userId"=t."userId")))`

/** The latest visible run may be a read-only review. It is never the payer
 * of the owner's next implementation. Only the current candidate links them. */
export function candidateProducer(threadId: string, latestRunId: string) {
  return sql`${linkedProducer(threadId,latestRunId)}
    AND t.stage IN ('review','approval') AND ${revisionAvailable}`
}

function linkedProducer(threadId: string, latestRunId: string) {
  return sql`SELECT c."runId"
    FROM factory_candidates c
    JOIN factory_tasks t ON t.id=c."taskId" AND t."candidateId"=c.id
    JOIN factory_attempts a ON a."taskId"=t.id AND a."runId"=${latestRunId}
    JOIN factory_attempts executor ON executor."runId"=c."runId" AND executor."taskId"=t.id AND executor.stage='execute'
    JOIN ${agentRuns} visible ON visible.id=a."runId" AND visible."userId"=t."userId" AND visible."botId"=t."botId"
      AND visible."workspaceId"=t."workspaceId" AND visible."issueId"=t."issueId" AND visible.thread_id=${threadId}
    JOIN ${agentRuns} producer ON producer.id=c."runId" AND producer."userId"=t."userId" AND producer."botId"=t."botId"
      AND producer."workspaceId"=t."workspaceId" AND producer."issueId"=t."issueId" AND producer.thread_id=visible.thread_id
    WHERE t.status NOT IN ('revoked','cancelled')
      AND (a.id=executor.id OR (a.stage='review' AND a."candidateId"=c.id))
      AND a.output->>'requestEpoch'=t."sourceEventId"::text AND executor.output->>'requestEpoch'=t."sourceEventId"::text
      AND visible."finishedAt" IS NOT NULL AND visible."deletedAt" IS NULL AND visible."threadReplacedBy" IS NULL
      AND producer."finishedAt" IS NOT NULL AND producer."deletedAt" IS NULL AND producer."threadReplacedBy" IS NULL
      AND producer."conversationArchivedAt" IS NULL`
}

type WorkerContextRow = {
  taskId: string; runId: string; attemptId: string; issueId: string | null; stage: string; path: unknown
  currentAttemptId: string; currentStage: string; status: string; revision: number; route: unknown
  candidateId: string | null; producerRunId: string | null; accepted: boolean; hasReceipt: boolean
}

// The approval or publication attempt must name its receipt. A direct
// GitHub merge leaves approval pending, so verify its exact candidate head.
export async function boundWorkerContext(client:PoolClient,scope:Scope,runId:string,dispatch=false) {
  const { ownerId, workspaceId, botId, threadId, environmentId }=scope
  // A standalone thread shares its task with subsequent Foreman turns. An
  // answer or failed dispatch cannot revive a cancelled worker's grant.
  const latestRun = await client.query<WorkerContextRow>(...pgStatement(sql`SELECT r.id AS "runId", a."taskId", a.id AS "attemptId", a.stage,
    COALESCE(a.output->'delegation',a.output->'blueprint') AS path, t.stage AS "currentStage",
    t."attemptId" AS "currentAttemptId", t."issueId",
    CASE WHEN t."issueId" IS NULL AND a.status='cancelled' THEN 'cancelled' ELSE t.status END AS status,
    CASE WHEN t."issueId" IS NULL THEN r."agentDefinition"->'factoryExecution' ELSE t.route END AS route,
    t.revision,t."candidateId",CASE WHEN a.stage='review' AND candidate.id=a."candidateId"
      THEN candidate."runId" END AS "producerRunId",
    m.id IS NOT NULL OR acceptance.id IS NOT NULL AS "hasReceipt",
    (gate."candidateId"=candidate.id AND gate.stage=t.stage AND gate.status=t.status
      AND gate.output->>'requestEpoch'=t."sourceEventId"::text
      AND candidate."runId" IN (${linkedProducer(threadId,runId)})
      AND ((proof.accepted AND t.stage='approval' AND t.status='passed'
              AND gate.output->>'deliverableAcceptanceId'=acceptance.id::text)
        OR (proof.merged AND ((t.stage='publish' AND t.status='passed' AND gate.output->>'mergeId'=m.id::text)
          OR (m.source='github' AND t.stage='approval' AND t.status IN ('pending','waiting')))))) IS TRUE AS accepted
    FROM ${agentRuns} r JOIN factory_attempts a ON a."runId"=r.id
    JOIN factory_tasks t ON t.id=a."taskId" AND t."userId"=r."userId" AND t."workspaceId"=r."workspaceId"
      AND t."issueId" IS NOT DISTINCT FROM r."issueId" AND t."botId"=r."botId"
    JOIN factory_attempts gate ON gate.id=t."attemptId" AND gate."taskId"=t.id
    JOIN ${threads} th ON th.id=r.thread_id AND th.owner_id=r."userId" AND th.workspace_id=r."workspaceId"
      AND th.bot_id=r."botId" AND th.environment_id=${environmentId} AND th.archived_at IS NULL
      AND th.issue_id IS NOT DISTINCT FROM t."issueId"
    ${sql.raw(factoryCandidateEvidence)}
    WHERE r.id=${runId} AND r.thread_id=${threadId}
    AND r."userId"=${ownerId} AND r."workspaceId"=${workspaceId} AND r."botId"=${botId}
    AND ${threadParentVisible(ownerId,workspaceId,sql`r."issueId"`)}
    AND t.status <> 'revoked'
    AND r."finishedAt" IS NOT NULL AND r.status IN ('succeeded','stopped','cancelled','failed')
    AND ${availableWorker}
    AND NOT EXISTS (SELECT 1 FROM factory_questions q WHERE q."userId"=r."userId"
      AND q."originRunId"=r.id AND q.status IN ('open','waiting_user','blocked','resuming'))
    ${dispatch ? sql`FOR SHARE OF t,r,a,gate` : sql`FOR SHARE OF r`}`))
  if (latestRun.rowCount !== 1) throw new ActionFailureError('threadCannotContinue')
  const {route,producerRunId,hasReceipt,...bound} = latestRun.rows[0]!
  if (dispatch && hasReceipt && !bound.accepted) throw new ActionFailureError('threadCannotContinue')
  return { ...bound, ...(producerRunId ? {producerRunId} : {}), outcome:factoryOutcome({route}) }
}

export type AcceptedWork = {issueId:string; runId:string; title:string; summary?:string}

/** The locked receipt above identifies the actual deliverable. The latest
 * run may only be its reviewer. Never copy a session or a task prompt. */
export async function acceptedWorkerResult(client:PoolClient, scope:Omit<Scope,'environmentId'>,
  source:Awaited<ReturnType<typeof boundWorkerContext>>) {
  const {ownerId,workspaceId,botId,threadId}=scope
  const {rows:[result]}=await client.query<AcceptedWork>(...pgStatement(sql`
    SELECT i.id AS "issueId", r.id AS "runId", i.title, r.report->>'summary' AS summary
    FROM ${agentRuns} r
    JOIN factory_candidates c ON c."runId"=r.id AND c."taskId"=${source.taskId} AND c.id=${source.candidateId}
    JOIN ${issues} i ON i.id=r."issueId" AND i."workspaceId"=r."workspaceId"
    WHERE r.id=${source.producerRunId ?? source.runId} AND r."issueId"=${source.issueId} AND r.thread_id=${threadId}
      AND r."userId"=${ownerId} AND r."workspaceId"=${workspaceId} AND r."botId"=${botId}
      AND ${threadParentVisible(ownerId,workspaceId,sql`r."issueId"`)}
      AND ${availableWorker}
      FOR SHARE OF r,i,c`))
  if (!source.accepted || !result) throw new ActionFailureError('threadReplaced')
  return result
}

/** Only the attempt's frozen predecessor may provide context. Never expose a
 * work tree, raw event log, provider settings or an unrelated worker to Eve. */
export async function previousWorkerReport(client: Pick<PoolClient,'query'>, scope: Omit<Scope,'environmentId'> & {attemptId:string}) {
  const {ownerId,workspaceId,botId,threadId,attemptId} = scope
  const {rows:[report]} = await client.query<{runId:string; stage:string; status:string; summary:string}>(...pgStatement(sql`
    SELECT r.id AS "runId", prior.stage,r.status, coalesce(nullif(r.report->>'summary',''),r."lastReply",'') AS summary
    FROM factory_attempts entry JOIN factory_tasks task ON task.id=entry."taskId"
    JOIN factory_attempts prior ON prior.id::text=entry.output#>>'{continuation,attemptId}'
      AND prior."taskId"::text=entry.output#>>'{continuation,taskId}'
    JOIN ${agentRuns} r ON r.id=prior."runId" AND r.id::text=entry.output#>>'{continuation,runId}'
    WHERE entry.id=${attemptId} AND task."attemptId"=entry.id AND task."threadId"=${threadId}
      AND task."userId"=${ownerId} AND task."workspaceId"=${workspaceId} AND task."botId"=${botId}
      AND r.thread_id=task."threadId" AND r."userId"=task."userId" AND r."workspaceId"=task."workspaceId" AND r."botId"=task."botId"
      AND ${threadParentVisible(ownerId,workspaceId,sql`r."issueId"`)}
      AND r."finishedAt" IS NOT NULL AND ${availableWorker}`))
  return report
}

export async function continuingRequest(tx:PoolClient, task: Pick<FactoryTask,'userId'|'issueId'|'botId'|'sourceEventId'|'id'|'attemptId'>, sourceEventId:string) {
  const { rows: [source] } = await tx.query(...pgStatement(sql`SELECT e.payload, previous_work.output->'delegation' AS delegation,
      ${revisionAvailable} AS "revisionAvailable",
      EXISTS (SELECT 1 FROM factory_attempts active JOIN ${agentRuns} worker ON worker.id=active."runId"
        WHERE active."taskId"=t.id AND worker.status=ANY(${sql.param([...UNFINISHED_RUN_STATUSES])}::text[])) AS "hasActiveRun",
      a.id=${task.attemptId} AND a.stage='execute' AND r."finishedAt" IS NOT NULL AS "canSelectModel",
      ft.settings->'workerModel' AS "workerModel", ft.request_id AS "requestId",
      a.stage='execute' AND r."finishedAt" IS NOT NULL AND a.output->>'requestEpoch'=${task.sourceEventId}::text
        AND EXISTS (SELECT 1 FROM factory_candidates c WHERE c."taskId"=a."taskId" AND c."runId"=a."runId"
          AND c.id::text=previous_work.output#>>'{delegation,continuation,candidateId}') AS "isProducer"
    FROM coordinator_events e
    JOIN coordinator_events previous ON previous.id=${task.sourceEventId}
    JOIN factory_attempts a ON a."taskId"=${task.id}
    JOIN factory_tasks t ON t.id=a."taskId" AND t."attemptId"=${task.attemptId} AND t."sourceEventId"=previous.id
      AND t."userId"=e."userId" AND t."issueId"=e."issueId" AND t."botId" IS NOT DISTINCT FROM e."botId"
    JOIN ${agentRuns} r ON r.id=a."runId" AND r.id::text=e.payload->>'previousRunId' AND r."userId"=${task.userId} AND r."issueId"=${task.issueId}
    LEFT JOIN factory_thread_turns ft ON ft.owner_id=e."userId" AND ft.bot_id=e."botId" AND ft.workspace_id=r."workspaceId"
      AND ft.thread_id=r.thread_id AND ft.attempt_id::text=e.payload->>'foremanAttemptId' AND ft.outcome IS NULL
    LEFT JOIN factory_attempts previous_work ON previous_work.id=ft.attempt_id AND previous_work.status='passed'
      AND previous_work.output->>'foremanOutcome'='execution'
    WHERE e.id=${sourceEventId} AND e."userId"=${task.userId} AND e."issueId"=${task.issueId} AND e."botId" IS NOT DISTINCT FROM ${task.botId}::uuid
      AND e.kind='user_message' AND e.payload->>'source'='thread_continuation'
      AND e."createdAt">=previous."createdAt"`))
  if (source && !source.revisionAvailable) throw new ActionFailureError('threadCannotContinue')
  return source
}

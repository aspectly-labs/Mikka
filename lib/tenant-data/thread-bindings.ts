import { and, eq, inArray, sql, type SQLWrapper } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { PoolClient } from 'pg'
import type { TurnSummary } from '../thread-turn-patch'
import type { Harness } from '@mikka/protocol/harness'
import { isNativeThreadPlanHarness } from '@mikka/protocol/slash-commands'
import { UNFINISHED_RUN_STATUSES } from '../agent-run-statuses'
import { currentTaskThreadRunSql } from '../task-thread-run'
import { agents, agentRuns, bots, coordinatorEvents, deviceRepos, factoryAttempts, factoryTasks, issues, runCheckpoints, runPublications, threads } from '../db/schema'
import { issueVisibilityPredicate } from '../issue-visibility-policy'

/** Claims, controls and ordinary retries require the current native attempt. */
export async function standaloneRunBound(q: Query, userId: string, workspaceId: string, id: string, lock = false) {
  const statement = dialect.sqlToQuery(standaloneRunBinding(userId, workspaceId, id, lock))
  return (await q.query(statement.sql, statement.params)).rows[0]?.id as string | undefined
}

// A trusted Foreman follow-up can read the latest finished native predecessor
// for this exact handoff. It cannot reclaim or execute that predecessor.
export function standaloneRunBinding(userId: string, workspaceId: string | { workspaceFrom: 'target' }, id: string | SQLWrapper,
  lock = false, foremanAttemptId?: string) {
  const binding = foremanAttemptId === undefined
    ? sql`ft."attemptId"=a.id AND ft.route#>>'{factoryExecution,entrypoint}'='thread' AND ft.stage=a.stage`
    : sql`ft."attemptId"=${foremanAttemptId} AND ft.reason='foreman' AND ft.stage='clarify' AND ft.status='passed'
        AND ft.route->>'eventId'=ft."attemptId"::text AND r."finishedAt" IS NOT NULL
        AND r.status IN ('succeeded','failed','stopped','cancelled') AND r."threadReplacedBy" IS NULL
        AND r."conversationArchivedAt" IS NULL AND r."parentRunId" IS NULL
        AND a.id=(SELECT prior.id FROM ${factoryAttempts} prior WHERE prior."taskId"=ft.id AND prior."runId" IS NOT NULL
          ORDER BY prior.position DESC LIMIT 1)
        AND EXISTS (SELECT 1 FROM ${factoryAttempts} handoff WHERE handoff."taskId"=ft.id AND handoff.id=ft."attemptId"
          AND handoff.stage='clarify' AND handoff.status='passed' AND handoff."runId" IS NULL AND handoff.position>a.position
          AND handoff.output->>'foremanEventId'=handoff.id::text AND handoff.output->>'foremanOutcome'='execution')`
  const workspace = typeof workspaceId === 'string' ? workspaceId : sql`target."workspaceId"`
  return sql`
    SELECT t.id FROM ${threads} t JOIN ${agentRuns} r ON r.thread_id=t.id
    JOIN ${bots} b ON b.id=t.bot_id AND b."ownerId"=t.owner_id AND b."workspaceId"=t.workspace_id
      AND b."environmentId"=t.environment_id AND b."archivedAt" IS NULL
    JOIN ${factoryAttempts} a ON a."runId"=r.id
    JOIN ${factoryTasks} ft ON ft.id=a."taskId" AND ${binding}
      AND ft."userId"=r."userId" AND ft."workspaceId"=r."workspaceId" AND ft."threadId"=t.id
      AND ft."botId"=t.bot_id AND ft."issueId" IS NULL AND ft."sourceEventId" IS NULL AND ft."candidateId" IS NULL
      AND a.stage IN ('clarify','execute')
    WHERE r.id=${id} AND r."userId"=${userId} AND r."workspaceId"=${workspace}
      AND t.workspace_id=r."workspaceId" AND t.owner_id=r."userId" AND t.kind='work'
      AND t.issue_id IS NULL AND t.archived_at IS NULL
      AND r."issueId" IS NULL AND r."botId"=t.bot_id AND r."deletedAt" IS NULL
      AND r.kind='implement' AND r."threadRelation" IS NULL AND r."deviceRepoId" IS NOT NULL
      AND r."agentDefinition"#>>'{factoryExecution,entrypoint}'='thread'
      AND r."agentDefinition"#>>'{executionIdentity,workspaceId}'=t.workspace_id::text
      AND r."agentDefinition"#>>'{executionIdentity,botId}'=t.bot_id::text
      AND r."agentDefinition"#>>'{projectExecution,workspaceId}'=t.workspace_id::text
      AND r."agentDefinition"#>>'{projectExecution,environment,id}'=t.environment_id::text
      AND EXISTS (SELECT 1 FROM ${agentRuns} root WHERE root.thread_id=t.id
        AND root."userId"=r."userId" AND root."workspaceId"=t.workspace_id
        AND root."issueId" IS NULL AND root."botId"=t.bot_id AND root."deletedAt" IS NULL
        AND root."dispatchKey" LIKE 'standalone:_%' AND root."dispatchFingerprint"<>'')
    ${lock ? sql`FOR SHARE OF t` : sql``}`
}

// Public direct turns must still belong to the same accessible standalone
// execution. Hidden/replaced roots stay hidden when a successor is retained.
export function visibleDirectAttempt(ownerId: string, workspaceId: string | SQLWrapper, task: {
  id: string | SQLWrapper; threadId: string | SQLWrapper; attemptId: string | SQLWrapper
}) {
  return sql`EXISTS (
    SELECT 1 FROM ${factoryAttempts} current JOIN ${agentRuns} target ON target.id=current."runId"
    WHERE current.id=${task.attemptId} AND current."taskId"=${task.id} AND target.thread_id=${task.threadId}
      AND target."workspaceId"=${workspaceId} AND target."threadReplacedBy" IS NULL
      AND EXISTS (${standaloneRunBinding(ownerId, { workspaceFrom: 'target' }, sql`current."runId"`)})
      AND NOT EXISTS (SELECT 1 FROM ${agentRuns} root WHERE root.thread_id=target.thread_id
        AND root."userId"=target."userId" AND root."workspaceId"=target."workspaceId" AND root."dispatchKey" LIKE 'standalone:%'
        AND (root."conversationArchivedAt" IS NOT NULL OR root."threadReplacedBy" IS NOT NULL))
  )`
}

const dialect = new PgDialect()

/** Called under the completion lock. The submission receipt belongs to this
 * exact turn, even when it delivered a new version of an older artifact. */
export async function readStandaloneCompletion(db: Pick<typeof import('../db').db, 'execute'>, run: typeof agentRuns.$inferSelect, checkpointAt: string | null) {
  if (run.issueId || !run.threadId || !run.workspaceId) return
  const { rows: [bound] } = await db.execute<{ hasArtifact: boolean; turnSummary: TurnSummary | null }>(sql`
    SELECT cp."turnSummary", EXISTS (SELECT 1 FROM ${coordinatorEvents} e WHERE e."userId"=${run.userId}
      AND e."runId"=${run.id} AND e."issueId" IS NULL AND e.kind='artifact_submitted') AS "hasArtifact"
    FROM (${standaloneRunBinding(run.userId, run.workspaceId, run.id)}) t
    LEFT JOIN ${runCheckpoints} cp ON cp."runId"=${run.id} AND cp."userId"=${run.userId}
      AND date_trunc('milliseconds',cp."takenAt")=${checkpointAt}::timestamptz
    WHERE t.id=${run.threadId}`)
  return bound
}

// A queued standalone retry and its machine binding commit together. Only
// the machine lifecycle can acknowledge Stop and preserve the original VM.
function machineOwnedRetry(run: typeof agentRuns | ReturnType<typeof sql.identifier>) {
  return sql`(${run}."issueId" IS NULL AND ${run}.thread_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM computer_run_bindings b JOIN thread_machines m
      ON m."runId"=b."runId" AND m."ownerId"=b."ownerId" AND m."workspaceId"=b."workspaceId" AND m."botId"=b."botId"
    WHERE b."runId"=${run}.id AND b."ownerId"=${run}."userId" AND b."workspaceId"=${run}."workspaceId"
      AND m."issueId" IS NULL AND m.state<>'ended'))`
}
export const machineOwnedRetryPredicate = machineOwnedRetry(agentRuns)
export const machineOwnedRetrySql = dialect.sqlToQuery(machineOwnedRetry(sql.identifier('r'))).sql

type Owner = { ownerId: string; workspaceId: string }
type Query = { query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> }

// Execution receipts and work threads are read on the caller's connection,
// including uncommitted bindings in a dispatch or billing transaction.
function ownedRuns(owner: Owner) {
  return and(eq(agentRuns.userId, owner.ownerId), eq(agentRuns.workspaceId, owner.workspaceId))
}

/** Bind the active attempt and its root before resolving human controls. */
export async function readHumanControlTarget(
  db: Pick<typeof import('../db').db, 'execute'>, userId: string, runId: string, rootId: string, issueId?: string | null,
) {
  const { rows: [target] } = await db.execute<{
    independentCheck: boolean; subagent: boolean; kind: string; threadRelation: string | null; repositoryAvailable: boolean
    harness: Harness; issueId: string | null; stopRequestedAt: Date | null; status: string
  }>(sql`SELECT EXISTS (
    SELECT 1 FROM factory_attempts a WHERE a."runId"=r.id AND a.stage IN ('review','verify','monitor')
    ) AS "independentCheck", coalesce(r."threadRelation", root."threadRelation") AS "threadRelation",
    coalesce(r."threadRelation"='subagent' OR root."threadRelation"='subagent',false) AS subagent,
    coalesce(r."agentDefinition"->>'harness',a.harness) AS harness,r."issueId",r."stopRequestedAt",r.status,
    (d.id IS NOT NULL AND (nullif(d."remoteUrl",'') IS NOT NULL OR EXISTS (
        SELECT 1 FROM computer_run_bindings b WHERE b."runId"=r.id AND b."ownerId"=r."userId"
        AND b."workspaceId"=r."workspaceId"
      ))) AS "repositoryAvailable",
    r.kind FROM ${agentRuns} r JOIN ${agents} a ON a.id=r."agentId" AND a."userId"=r."userId"
    JOIN ${agentRuns} root ON root.id=${rootId} AND root."userId"=r."userId"
      AND root."workspaceId" IS NOT DISTINCT FROM r."workspaceId" AND root."issueId" IS NOT DISTINCT FROM r."issueId"
      AND root.thread_id IS NOT DISTINCT FROM r.thread_id
    LEFT JOIN ${deviceRepos} d ON d.id=r."deviceRepoId" AND d."userId"=r."userId"
    WHERE r.id=${runId} AND r."userId"=${userId}
      ${issueId === undefined ? sql`` : sql`AND r."issueId" IS NOT DISTINCT FROM ${issueId}::uuid`}`)
  return target && { ...target, planRepository: isNativeThreadPlanHarness(target.harness) && target.repositoryAvailable }
}

export async function readRunModelSource(q: Pick<PoolClient, 'query'>, ownerId: string, workspaceId: string | null, runId: string) {
  const statement = dialect.sqlToQuery(sql`SELECT "agentDefinition"->>'modelSource' AS source,
    "agentDefinition"#>>'{apiKey,keyId}' AS "keyId" FROM ${agentRuns}
    WHERE id=${runId} AND "userId"=${ownerId} AND "workspaceId" IS NOT DISTINCT FROM ${workspaceId}`)
  const { rows: [route] } = await q.query<{ source: string | null; keyId: string | null }>(statement.sql, statement.params)
  return route
}

export async function executionBinding(q: Query, owner: Owner, runId: string) {
  const statement = dialect.sqlToQuery(sql`SELECT thread_id FROM ${agentRuns}
    WHERE id=${runId} AND ${ownedRuns(owner)}`)
  return (await q.query(statement.sql, statement.params)).rows[0]
}

export async function billableExecution(q: Query, owner: Owner, runId: string) {
  const statement = dialect.sqlToQuery(sql`SELECT thread_id, "agentDefinition"#>>'{projectExecution,projectId}' AS "projectId"
    FROM ${agentRuns} WHERE id=${runId} AND ${ownedRuns(owner)} AND "stopRequestedAt" IS NULL`)
  return (await q.query(statement.sql, statement.params)).rows[0]
}

/** Request reads intersect ownership with the same live parent Task as the directory. */
export function threadParentVisible(userId: string, workspaceId: string, issue: SQLWrapper = agentRuns.issueId) {
  return sql`(${issue} IS NULL OR EXISTS (SELECT 1 FROM ${issues}
    WHERE ${issues.id}=${issue} AND ${issueVisibilityPredicate(userId, [workspaceId])}))`
}

/** Select one execution to locate the chain. An ID naming two different
 * bindings (or a non-work row in the same binding) is ambiguous. */
export async function threadAnchor(q: Query, owner: Owner, reference: string) {
  const statement = dialect.sqlToQuery(sql`WITH candidate AS (
      SELECT id,thread_id,"userId","workspaceId","issueId" FROM ${agentRuns}
      WHERE ${ownedRuns(owner)} AND thread_id IS NOT NULL AND (id=${reference} OR thread_id=${reference})
      ORDER BY (id=${reference}) DESC,id LIMIT 1
    ) SELECT r.id,r.thread_id AS "threadId",r."issueId" FROM candidate r
    WHERE (r."issueId" IS NULL OR EXISTS (SELECT 1 FROM ${issues} i
        WHERE i.id=r."issueId" AND i."workspaceId"=r."workspaceId" AND i."ownershipState"='bound'))
      AND NOT EXISTS (SELECT 1 FROM ${agentRuns} other
        WHERE other."userId"=r."userId" AND other."workspaceId"=r."workspaceId"
          AND (other.thread_id=r.thread_id OR other.thread_id=${reference} OR other.id=${reference})
          AND (other.thread_id IS DISTINCT FROM r.thread_id OR other.kind='group_chat'))`)
  return (await q.query(statement.sql, statement.params)).rows[0] as
    { id: string; threadId: string; issueId: string | null } | undefined
}

export async function lockPrimaryTaskRun(tx: PoolClient, userId: string, issueId: string) {
  const statement = dialect.sqlToQuery(sql`SELECT r.id,r."issueId",r."botId",r."workspaceId",r.status,r.thread_id AS "threadId",a."taskId"
    FROM ${agentRuns} r JOIN ${issues} i ON i.id=r."issueId" AND i."workspaceId"=r."workspaceId"
    LEFT JOIN ${factoryAttempts} a ON a."runId"=r.id
    WHERE r."userId"=${userId} AND r."issueId"=${issueId} AND ${sql.raw(currentTaskThreadRunSql)}
    ORDER BY r."createdAt" DESC,r.id DESC LIMIT 1 FOR UPDATE OF r`)
  type Primary = Pick<typeof agentRuns.$inferSelect, 'id' | 'issueId' | 'botId' | 'workspaceId' | 'status' | 'threadId'>
  return (await tx.query<Primary & { taskId: string | null }>(statement.sql, statement.params)).rows[0]
}

/** Only an admitted root in this same tenant may replace the observed thread. */
export async function linkThreadReplacement(tx: PoolClient, userId: string, issueId: string,
  observed: { rootRunId: string; threadId: string }, runId: string) {
  const statement = dialect.sqlToQuery(sql`UPDATE ${agentRuns} old SET "threadReplacedBy"=fresh.id,"updatedAt"=now() FROM ${agentRuns} fresh
    WHERE old.id=${observed.rootRunId} AND old."userId"=${userId} AND old."issueId"=${issueId} AND old.thread_id=${observed.threadId}
      AND old."threadReplacedBy" IS NULL AND old."deletedAt" IS NULL AND fresh.id=${runId} AND fresh."userId"=old."userId"
      AND fresh."issueId"=old."issueId" AND fresh."workspaceId"=old."workspaceId" AND fresh.thread_id<>old.thread_id`)
  return (await tx.query(statement.sql, statement.params)).rowCount
}

/** The authorized Factory task is already locked on this client. Premark and
 * return its exact owned Runs together, retaining those locks for the caller. */
export function fenceFactoryRuns(tx: Pick<PoolClient, 'query'>,
  task: { id: string; userId: string; issueId: string }, preservedRunId?: string) {
  const statement = dialect.sqlToQuery(sql`UPDATE ${agentRuns}
    SET "stopRequestedAt"=COALESCE(${agentRuns.stopRequestedAt},now()),"updatedAt"=now()
    WHERE ${agentRuns.id} IN (SELECT ${factoryAttempts.runId} FROM ${factoryAttempts} WHERE ${eq(factoryAttempts.taskId, task.id)})
      AND ${and(eq(agentRuns.userId, task.userId), eq(agentRuns.issueId, task.issueId), inArray(agentRuns.status, UNFINISHED_RUN_STATUSES))}
      AND ${agentRuns.id} IS DISTINCT FROM ${preservedRunId ?? null}::uuid
    RETURNING ${agentRuns.id},${agentRuns.status},${agentRuns.workspaceId}`)
  return tx.query<Pick<typeof agentRuns.$inferSelect, 'id' | 'status' | 'workspaceId'>>(statement.sql, statement.params)
}

type MachineOwner = { userId: string; workspaceId: string }

export async function lockQueuedFactoryMachine(tx: Pick<PoolClient, 'query'>, actor: MachineOwner, runId: string, snapshotId: string) {
  const statement = dialect.sqlToQuery(sql`SELECT m.state,m."sandboxId",(m.lifecycle->>'sponsoredUntil')::timestamptz AS "sponsoredUntil",
     m.lifecycle->>'sponsoredSize' AS "sponsoredSize",
     m."operationId",
     r."agentDefinition"#>>'{taskCompute,provider}' AS "taskComputeProvider",
     r."agentDefinition"#>>'{taskCompute,size}' AS "taskComputeSize",
     repo."repoPath" AS "repositoryKey"
    FROM thread_machines m
    JOIN ${agentRuns} r ON r.id=m."runId" AND r."userId"=m."ownerId" AND r."workspaceId"=m."workspaceId" AND r."issueId"=m."issueId"
    LEFT JOIN ${deviceRepos} repo ON repo.id=r."deviceRepoId" AND repo."userId"=r."userId" AND repo."deviceId"=r."deviceId"
    WHERE m."runId"=${runId} AND m."ownerId"=${actor.userId} AND m."workspaceId"=${actor.workspaceId} AND m."snapshotId"=${snapshotId}
      AND r.status='queued' AND r."stopRequestedAt" IS NULL
    FOR UPDATE OF m`)
  const { rows: [row] } = await tx.query<{
    state: string; sandboxId: string | null; sponsoredUntil: Date | null
    sponsoredSize: string | null; operationId: string
    taskComputeProvider: string | null; taskComputeSize: string | null; repositoryKey: string | null
  }>(statement.sql, statement.params)
  return row
}

export async function stopObservedRun(client: PoolClient, actor: MachineOwner,
  row: { runId: string; epoch: number; sandboxId: string | null }, cause: string, claimId: string, now: number) {
  const machine = sql`m."runId"=${row.runId} AND m."ownerId"=${actor.userId} AND m."workspaceId"=${actor.workspaceId}`
  const observation = sql`${machine} AND m.epoch=${row.epoch}
    AND m."sandboxId" IS NOT DISTINCT FROM ${row.sandboxId}::text AND m.lifecycle->>'reconcileId'=${claimId}`
  // Match retirement's issue → run → machine lock order. A concurrent reopen,
  // lease renewal or replacement observation wins before the guarded update.
  if (cause === 'task_closed') {
    const lock = dialect.sqlToQuery(sql`SELECT i.id FROM ${issues} i JOIN thread_machines m ON m."issueId"=i.id
      WHERE ${observation} FOR SHARE OF i`)
    await client.query(lock.sql, lock.params)
  }
  const run = dialect.sqlToQuery(sql`SELECT id FROM ${agentRuns} WHERE id=${row.runId}
    AND "userId"=${actor.userId} AND "workspaceId"=${actor.workspaceId} FOR UPDATE`)
  await client.query(run.sql, run.params)
  const bound = dialect.sqlToQuery(sql`SELECT m."runId" FROM thread_machines m WHERE ${machine} FOR UPDATE`)
  await client.query(bound.sql, bound.params)
  const stop = dialect.sqlToQuery(sql`UPDATE ${agentRuns} r SET "stopRequestedAt"=now(),"updatedAt"=now()
    FROM thread_machines m LEFT JOIN ${issues} i ON i.id=m."issueId"
    WHERE r.id=m."runId" AND r."userId"=m."ownerId" AND r."workspaceId"=m."workspaceId" AND ${observation}
      AND r.status NOT IN ('succeeded','failed','stopped','cancelled') AND r."stopRequestedAt" IS NULL
      AND CASE ${cause}::text
        WHEN 'execution_lease_lost' THEN r.status<>'queued' AND NOT (r.status='paused' AND r."pauseReason" IS NOT DISTINCT FROM 'quota_exhausted')
          AND (r."leaseExpiresAt" IS NULL OR r."leaseExpiresAt"<=to_timestamp(${now}::double precision/1000))
        WHEN 'task_closed' THEN m."issueId" IS NOT NULL AND (i.id IS NULL OR i.status IN ('done','canceled','duplicate')
          OR i.content->'attrs'->'mikka'->>'deletedAt' IS NOT NULL)
        WHEN 'provider_paused' THEN m.state='paused' AND r.status<>'queued'
          AND NOT (r.status='paused' AND r."pauseReason" IS NOT DISTINCT FROM 'quota_exhausted')
        ELSE false END
    RETURNING r."deviceId"`)
  return client.query<{ deviceId: string | null }>(stop.sql, stop.params)
}

/** The operation is the creation receipt. A cancelled operation can only
 * record a resource for cleanup, never acquire a new worker lease. */
export async function attachThreadSandbox(q: Pick<PoolClient, 'query'>, runId: string, sandboxId: string,
  operationId: string, admission: 'cancelled' | { leaseId: string; stagePortableWorkspace: boolean }) {
  const changes = admission === 'cancelled'
    ? sql`"workerLeaseUntil"=NULL,"lifecycleAt"=now()`
    : sql`"runningSince"=COALESCE(m."runningSince",clock_timestamp()),"restoreStartedAt"=NULL,
      lifecycle=CASE WHEN ${admission.stagePortableWorkspace}::boolean THEN (m.lifecycle-'portableWorkspaceRestore')||'{"portableWorkspaceRestorePending":true}'::jsonb
        WHEN m."sandboxId" IS DISTINCT FROM ${sandboxId} THEN m.lifecycle-'portableWorkspaceRestore'-'portableWorkspaceRestorePending'
        ELSE m.lifecycle END`
  const guard = admission === 'cancelled'
    ? sql`m.state='ended' AND m."sandboxId" IS NULL
      AND m.lifecycle->>'phase' IS DISTINCT FROM 'transferred' AND m.lifecycle->>'transferredAt' IS NULL
      AND NOT EXISTS (SELECT 1 FROM thread_machines custodian WHERE custodian."sandboxId"=${sandboxId})`
    : sql`m."workerLeaseId"=${admission.leaseId} AND m.state<>'ended'`
  const statement = dialect.sqlToQuery(sql`WITH parent AS MATERIALIZED (
      SELECT id,"userId","workspaceId" FROM ${agentRuns} WHERE id=${runId} FOR KEY SHARE)
    UPDATE thread_machines m SET "sandboxId"=${sandboxId},${changes}
    FROM parent WHERE m."runId"=parent.id AND m."ownerId"=parent."userId" AND m."workspaceId"=parent."workspaceId"
      AND m."operationId"=${operationId} AND ${guard} RETURNING m."runId"`)
  return (await q.query(statement.sql, statement.params)).rowCount === 1
}

/** A legacy machine has no task binding. Any native use of its device must
 * block a destructive stop, without revealing the other run's contents. */
export async function hasNativeMachineHistory(client: PoolClient, actor: MachineOwner, runId: string,
  issueId: string | null, deviceId: string | null, legacy: boolean) {
  const statement = dialect.sqlToQuery(sql`SELECT 1 FROM byos_native_runs WHERE "runId"=${runId}
    UNION ALL SELECT 1 FROM ${agentRuns} source WHERE source.id<>${runId}
      AND (${legacy}::boolean OR (source."userId"=${actor.userId} AND source."issueId" IS NOT DISTINCT FROM ${issueId}::uuid))
      AND source."deviceId"=${deviceId} AND (source."sessionId" IS NOT NULL OR source."startedAt" IS NOT NULL
        OR source."deviceTokenId" IS NOT NULL OR source."worktreePath" IS NOT NULL OR EXISTS(SELECT 1 FROM byos_native_runs n WHERE n."runId"=source.id))
    LIMIT 1`)
  return Boolean((await client.query(statement.sql, statement.params)).rowCount)
}

/** Admission and execution use the same receipt and current task access. */
export async function publishedThreadPull(q: Pick<PoolClient, 'query'>, target: Owner & { repo: string; number: number } & (
  | { runIds: readonly string[]; headSha: string | null }
  | { id: string; taskId: string; runId: string; lock?: boolean }
)) {
  const { ownerId, workspaceId } = target
  const runIds = 'runIds' in target ? target.runIds : [target.runId]
  const url = `https://github.com/${target.repo}/pull/${target.number}`.toLowerCase()
  const filter = 'id' in target
    ? sql`AND p."issueId"=${target.taskId} AND EXISTS (
        SELECT 1 FROM thread_pull_merge_intents WHERE id=${target.id} AND state='armed'
        ${target.lock ? sql`FOR UPDATE SKIP LOCKED` : sql``})`
    : target.headSha ? sql`AND p."pullRequest"->>'headSha'=${target.headSha}` : sql``
  const lock = 'id' in target
    ? target.lock ? sql`FOR SHARE OF ${issues},t,r,p SKIP LOCKED` : sql``
    : sql`FOR UPDATE OF t FOR SHARE OF ${issues},r,p`
  const query = dialect.sqlToQuery(sql`SELECT p."runId",p."issueId",p."pullRequest"->>'headSha' AS "headSha"
    FROM ${runPublications} p
    JOIN ${agentRuns} r ON r.id=p."runId" AND r."userId"=p."userId" AND r."issueId"=p."issueId"
    JOIN ${threads} t ON t.id=r.thread_id AND t.workspace_id=r."workspaceId" AND t.owner_id=r."userId" AND t.issue_id=p."issueId"
    JOIN ${issues} ON issues.id=p."issueId" AND issues."workspaceId"=r."workspaceId"
    WHERE p.status='published' AND p."runId"=ANY(${sql.param(runIds)}::uuid[])
      AND lower(rtrim(p."pullRequest"->>'url','/'))=${url}
      AND r."userId"=${ownerId} AND r."workspaceId"=${workspaceId}
      AND r."deletedAt" IS NULL AND r."threadReplacedBy" IS NULL AND t.archived_at IS NULL
      AND (r."botId" IS NULL OR EXISTS (SELECT 1 FROM ${bots} b WHERE b.id=r."botId"
        AND b."ownerId"=r."userId" AND b."workspaceId"=r."workspaceId" AND b."archivedAt" IS NULL))
      AND ${issueVisibilityPredicate(ownerId, [workspaceId])} ${filter}
    ORDER BY p."createdAt" DESC,p."runId" LIMIT 1 ${lock}`)
  const { rows } = await q.query<{ runId: string; issueId: string; headSha: string | null }>(query.sql, query.params)
  return rows[0]
}

export type PendingPullMerge = { id: string; ownerId: string; workspaceId: string; runId: string }

/** A verified review invalidates the PR badge and wakes any intent in the same owner’s published run. */
export async function publishedPullReviewTargets(q: Pick<PoolClient, 'query'>, repo: string, number: number) {
  type Target = { issueId: string } & (PendingPullMerge | { id: null })
  const query = dialect.sqlToQuery(sql`SELECT DISTINCT p."issueId", i.id, i."ownerId", i."workspaceId", i."runId"
    FROM ${runPublications} p
    JOIN ${agentRuns} r ON r.id=p."runId" AND r."userId"=p."userId" AND r."issueId"=p."issueId"
    LEFT JOIN thread_pull_merge_intents i ON i."runId"=p."runId" AND i."ownerId"=p."userId" AND i."workspaceId"=r."workspaceId"
      AND i.state='armed' AND lower(i.repo)=${repo} AND i.number=${number}
    WHERE p.status='published' AND p."remoteKey"=${'v2/github.com/'+repo} AND p."issueId" IS NOT NULL
      AND lower(rtrim(p."pullRequest"->>'url','/'))=${'https://github.com/'+repo+'/pull/'+number} LIMIT 50`)
  const { rows } = await q.query<Target>(query.sql, query.params)
  return { issueIds: rows.map(row => row.issueId), pending: rows.filter(row => row.id !== null) }
}

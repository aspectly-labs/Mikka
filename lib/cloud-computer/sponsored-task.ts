import 'server-only'
import type { Pool, PoolClient } from 'pg'
import { sql, type SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { agentRuns, bots, issues } from '../db/schema'
import { withPoolTransaction } from '../db/pool-transaction'
import { authorizeBlueprintWorker, type BlueprintGrant } from '../factory/blueprint-authority'
import { repositoryBindingMatches } from '@mikka/protocol/repository'
import type { WorkerDefinitionSnapshot } from '@/lib/agent-kit/worker'
import type { TaskMachineGrant } from '@/lib/eve/cloudflare-task-connection'
import { isMachineSize, provisionableMachineSize } from './machine-pricing'
import { jsonbFlagIsTrueSql } from '../primitives/jsonb-predicates'
import { readEnv, runtimeEnv, type EnvMap } from '@/lib/env/server'

const pgDialect = new PgDialect()

export type SponsoredTaskPlacement = Readonly<{
  provider: 'cloudflare'
  payer: 'mikka'
  ownerId: string
  workspaceId: string
  taskId: string
  botId: string
  repositoryKey: string
  requestEventId: string | null
  /** The size the machine is billed at: the run's provisionable request after the quota
   * gate (#3080), else its Environment's default; absent is Mikka's default. */
  size?: import('./machine-pricing').MachineSize
  /** The requested size when the quota gate moved it (#3080); `size` is what runs and is billed. */
  requestedSize?: import('./machine-pricing').MachineSize
  /** Why `size` differs from `requestedSize`. */
  sizeReason?: 'provider_quota_unverified' | 'plan_limit'
}>
export type TaskMachineActor = { userId: string; workspaceId: string }
type Query = Pick<PoolClient, 'query'>
type ResourceRun = Parameters<typeof import('@/lib/project-resources/run-lease').withRunProjectResources>[1]
type BoundRun = ResourceRun & {
  id: string
  botId: string
  operationId: string
  requiredCheckpoint: TaskMachineGrant['requiredCheckpoint'] | null
  /** The size recorded in the machine lifecycle at admission; the grant may only start that. */
  sponsoredSize: string | null
  until: Date | null
  repoPath: string
  remoteUrl: string
  agentDefinition: WorkerDefinitionSnapshot
}
export const hostedSnapshot = 'cloudflare-task-v1'
const denied = () => new Error('Cloudflare task machine unavailable')

/**
 * Cloudflare task machines are open to every workspace; they are paid from
 * Mikka 额度 (decision 2026-11-15-1900), so an unfunded workspace is refused when
 * the machine would start, not here. MIKKA_CLOUDFLARE_TASKS_DISABLED=1 is the
 * kill switch.
 */
export function hostedTaskEnabled(_workspaceId: string) {
  return Boolean(readEnv('MIKKA_TASK_MACHINE_BRIDGE_TOKEN')) && readEnv('MIKKA_CLOUDFLARE_TASKS_DISABLED') !== '1'
}

/**
 * Operator proof that the provider account actually starts sizes over the
 * default 12 GiB limit (#3080). Set MIKKA_TASK_MACHINE_16GIB_QUOTA=1 only after
 * Cloudflare confirms the quota increase and the matching instance type in
 * writing; that confirmation is an operations record, not product state.
 */
export function verifiedMachineQuota(env: EnvMap = runtimeEnv()) {
  return env.MIKKA_TASK_MACHINE_16GIB_QUOTA === '1'
}

export async function verifySponsoredChoice(query: Query, placement: SponsoredTaskPlacement) {
  if (!hostedTaskEnabled(placement.workspaceId)) throw denied()
  const statement = pgDialect.sqlToQuery(sql`
    SELECT 1 FROM ${issues} i JOIN ${bots} b ON b.id=${placement.botId} AND b."ownerId"=${placement.ownerId} AND b."workspaceId"=i."workspaceId"
    WHERE i.id=${placement.taskId} AND i."workspaceId"=${placement.workspaceId} AND i."userId"=${placement.ownerId} AND i."ownershipState"='bound' AND b."archivedAt" IS NULL
      AND (${placement.requestEventId}::uuid IS NULL OR EXISTS (SELECT 1 FROM coordinator_events e WHERE e.id=${placement.requestEventId}::uuid AND e."botId"=b.id
        AND e."userId"=${placement.ownerId} AND e."issueId"=i.id AND e.kind='user_message' AND e."deliveredAt" IS NOT NULL
        AND e.payload->'taskDestination'='{"kind":"cloud","provider":"cloudflare"}'::jsonb))`)
  const result = await query.query(statement.sql, statement.params)
  if (result.rowCount !== 1) throw denied()
}

const strictSponsoredUntil = `(m.lifecycle->>'sponsoredUntil')::timestamptz`
const sponsoredDeadline = sql.raw(`CASE WHEN r."agentDefinition"#>>'{taskCompute,provider}'='cloudflare' THEN ${strictSponsoredUntil}
  ELSE COALESCE(${strictSponsoredUntil}+CASE WHEN ${jsonbFlagIsTrueSql('m.lifecycle', 'sponsoredUnfunded')} THEN interval '0' ELSE interval '10 minutes' END,m."workerLeaseUntil") END`)
const bindingQuery = (actor: TaskMachineActor, runId: string, extra: SQL) => pgDialect.sqlToQuery(sql`
    SELECT r.id,r."userId",r."workspaceId",r."issueId",b."botId",r."agentId",r."deviceId",
      r."deviceRepoId",r."baseBranch",r."agentDefinition",m."operationId",m.lifecycle->'sponsoredRestore' AS "requiredCheckpoint",
      m.lifecycle->>'sponsoredSize' AS "sponsoredSize",
      ${sponsoredDeadline} AS until,repo."repoPath",repo."remoteUrl"
    FROM ${agentRuns} r
    JOIN computer_run_bindings b ON b."runId"=r.id AND b."ownerId"=r."userId" AND b."workspaceId"=r."workspaceId" AND (r."botId" IS NULL OR b."botId"=r."botId")
    JOIN thread_machines m ON m."runId"=r.id AND m."ownerId"=b."ownerId" AND m."workspaceId"=b."workspaceId" AND m."botId"=b."botId" AND m."issueId"=r."issueId"
    JOIN device_repos repo ON repo.id=r."deviceRepoId" AND repo."userId"=r."userId" AND repo."deviceId"=r."deviceId"
    WHERE r.id=${runId} AND r."userId"=${actor.userId} AND r."workspaceId"=${actor.workspaceId} AND m."snapshotId"=${hostedSnapshot}${extra}`)
const activeClause = sql` AND m.state IN ('starting','running')
    AND ${sponsoredDeadline}>clock_timestamp()
    AND r.status IN ('queued','preparing','running','waiting_input') AND r."stopRequestedAt" IS NULL
    AND (r.status='queued' OR r."leaseExpiresAt">clock_timestamp())`

function frozenGrant(run: BoundRun | undefined, actor: TaskMachineActor): TaskMachineGrant {
  const p = run?.agentDefinition?.taskMachine
  if (
    !run ||
    !p ||
    p.provider !== 'cloudflare' ||
    p.payer !== 'mikka' ||
    p.ownerId !== actor.userId ||
    p.workspaceId !== actor.workspaceId ||
    p.taskId !== run.issueId ||
    p.botId !== run.botId ||
    p.repositoryKey !== run.repoPath ||
    !run.remoteUrl ||
    !repositoryBindingMatches(p.repositoryKey, run.remoteUrl) ||
    run.agentDefinition.projectExecution?.repositoryKey !== p.repositoryKey ||
    run.agentDefinition.executionIdentity?.billingAccount.runtime.kind !== 'cloudflare_sponsored'
  )
    throw denied()
  // Explicit admission already verified the frozen SKU. Only legacy grants
  // use the historical runtime quota adjustment.
  const metered = run.agentDefinition.taskCompute?.provider === 'cloudflare'
  const size = isMachineSize(run.sponsoredSize)
    ? metered ? run.sponsoredSize : provisionableMachineSize(run.sponsoredSize, verifiedMachineQuota()).size : undefined
  return {
    ownerId: p.ownerId,
    workspaceId: p.workspaceId,
    taskId: p.taskId,
    repositoryKey: p.repositoryKey,
    runId: run.id,
    operationId: run.operationId,
    expiresAt: run.until?.getTime() ?? 0,
    ...(metered ? { metered: true as const } : {}),
    ...(size ? { size } : {}),
    ...(run.requiredCheckpoint ? { requiredCheckpoint:run.requiredCheckpoint } : {}),
  }
}

/** A human review may read the frozen placement of a completed Run. It cannot
 * mint the former CLI grant or bypass owner/workspace/repository admission. */
export async function sponsoredReviewPlacement(query: Query, actor: TaskMachineActor, runId: string) {
  if (!hostedTaskEnabled(actor.workspaceId)) throw denied()
  const statement = bindingQuery(actor, runId, sql` FOR SHARE OF r,b,m,repo`)
  const result = await query.query<BoundRun>(statement.sql, statement.params)
  const grant = frozenGrant(result.rows[0], actor)
  return { operationId:grant.operationId, repositoryKey:grant.repositoryKey }
}

export async function readSponsoredTaskGrant(query: Query, actor: TaskMachineActor, runId: string, lock = false) {
  if (!hostedTaskEnabled(actor.workspaceId)) throw denied()
  const statement = bindingQuery(actor, runId, lock ? sql`${activeClause} FOR SHARE OF r,b,m,repo` : activeClause)
  const result = await query.query<BoundRun>(statement.sql, statement.params)
  const run = result.rows[0]
  return { run, grant: frozenGrant(run, actor) }
}

/** Cleanup must still work after stop, withdrawal, suspension or grant expiry.
 * This operation can only tear down a previously bound exact operation. */
export async function releaseGrant(query: Query, actor: TaskMachineActor, runId: string, operationId: string) {
  // The reservation saved this key only after checking the original account,
  // human event and repository. Revocation or repository removal must not
  // strand paid compute. expiresAt=0 prevents this cleanup tuple from opening
  // a machine or using any live filesystem or process capability.
  const result = await query.query<{ taskId: string; repositoryKey: string | null; metered: boolean }>(
    `SELECT "issueId" AS "taskId", lifecycle->>'sponsoredRepositoryKey' AS "repositoryKey",
       ${jsonbFlagIsTrueSql('lifecycle', 'portableCompute')} AS metered
     FROM thread_machines WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3
       AND "snapshotId"=$4 AND "operationId"=$5`,
    [runId, actor.userId, actor.workspaceId, hostedSnapshot, operationId],
  )
  const target = result.rows[0]
  if (!target) throw denied()
  if (target.repositoryKey) {
    return {ownerId: actor.userId, workspaceId: actor.workspaceId, taskId: target.taskId,
      repositoryKey: target.repositoryKey, runId, operationId, expiresAt: 0,
      ...(target.metered ? { metered: true as const } : {})}
  }
  // In-flight rows created by the earlier provider still use their frozen Run.
  const statement = bindingQuery(actor, runId, sql` AND m."operationId"=${operationId}`)
  const previous = await query.query<BoundRun>(statement.sql, statement.params)
  return { ...frozenGrant(previous.rows[0], actor), expiresAt: 0 }
}

export async function withSponsoredTaskGrant<T>(
  pool: Pool,
  actor: TaskMachineActor,
  runId: string,
  work: (g: TaskMachineGrant, blueprint: BlueprintGrant) => Promise<T>,
) {
  const first = await readSponsoredTaskGrant(pool, actor, runId)
  const { withRunProjectResources } = await import('@/lib/project-resources/run-lease')
  const { revalidateExecutionIdentity } = await import('@/lib/execution-identity')
  return withRunProjectResources(pool, first.run, () => withPoolTransaction(pool, async tx => {
    // Every open and process command, including resumed Eve sessions, obtains
    // a fresh grant. releaseGrant intentionally remains available after stop.
    const blueprint = await authorizeBlueprintWorker(tx, { ...actor, runId })
    if (!blueprint) throw denied()
    const current = await readSponsoredTaskGrant(tx, actor, runId, true)
    if (current.grant.operationId !== first.grant.operationId) throw denied()
    await revalidateExecutionIdentity(tx, current.run)
    return work(current.grant, blueprint)
  }))
}

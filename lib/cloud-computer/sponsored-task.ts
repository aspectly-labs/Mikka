import 'server-only'
import type { Pool, PoolClient } from 'pg'
import { repositoryBindingMatches } from '@mikka/protocol/repository'
import type { WorkerDefinitionSnapshot } from '@/lib/agent-kit/worker'
import type { TaskMachineGrant } from '@/lib/eve/cloudflare-task-connection'
import { isMachineSize, provisionableMachineSize, type MachineSize } from './machine-pricing'
import { jsonbFlagIsTrueSql } from '../primitives/jsonb-predicates'
import { readEnv, runtimeEnv, type EnvMap } from '@/lib/env/server'

export type SponsoredTaskPlacement = Readonly<{
  provider: 'cloudflare'; payer: 'mikka'; ownerId: string; workspaceId: string; taskId: string
  botId: string; repositoryKey: string; requestEventId: string | null
  size?: MachineSize; requestedSize?: MachineSize; sizeReason?: 'provider_quota_unverified' | 'plan_limit'
}>
export type TaskMachineActor = { userId: string; workspaceId: string }
type Query = Pick<PoolClient, 'query'>
type ResourceRun = Parameters<typeof import('@/lib/project-resources/run-lease').withRunProjectResources>[1]
type BoundRun = ResourceRun & {
  id: string; botId: string; operationId: string
  requiredCheckpoint: TaskMachineGrant['requiredCheckpoint'] | null
  sponsoredSize: string | null; until: Date | null; repoPath: string; remoteUrl: string
  agentDefinition: WorkerDefinitionSnapshot
}
export const hostedSnapshot = 'cloudflare-task-v1'
const denied = () => new Error('Cloudflare task machine unavailable')

export const hostedTaskEnabled = (_workspaceId: string) =>
  Boolean(readEnv('MIKKA_TASK_MACHINE_BRIDGE_TOKEN')) && readEnv('MIKKA_CLOUDFLARE_TASKS_DISABLED') !== '1'

export const verifiedMachineQuota = (env: EnvMap = runtimeEnv()) => env.MIKKA_TASK_MACHINE_16GIB_QUOTA === '1'

export async function verifySponsoredChoice(query: Query, placement: SponsoredTaskPlacement) {
  if (!hostedTaskEnabled(placement.workspaceId)) throw denied()
  const result = await query.query(
    `SELECT 1 FROM issues i JOIN bots b ON b.id=$5 AND b."ownerId"=$2 AND b."workspaceId"=i."workspaceId"
    WHERE i.id=$3 AND i."workspaceId"=$4 AND i."userId"=$2 AND i."ownershipState"='bound' AND b."archivedAt" IS NULL
      AND ($1::uuid IS NULL OR EXISTS (SELECT 1 FROM coordinator_events e WHERE e.id=$1 AND e."botId"=b.id
        AND e."userId"=$2 AND e."issueId"=i.id AND e.kind='user_message' AND e."deliveredAt" IS NOT NULL
        AND e.payload->'taskDestination'='{"kind":"cloud","provider":"cloudflare"}'::jsonb))`,
    [placement.requestEventId, placement.ownerId, placement.taskId, placement.workspaceId, placement.botId],
  )
  if (result.rowCount !== 1) throw denied()
}

const strictSponsoredUntil = `(m.lifecycle->>'sponsoredUntil')::timestamptz`
const sponsoredDeadline = `CASE WHEN r."agentDefinition"#>>'{taskCompute,provider}'='cloudflare' THEN ${strictSponsoredUntil}
  ELSE COALESCE(${strictSponsoredUntil}+CASE WHEN ${jsonbFlagIsTrueSql('m.lifecycle', 'sponsoredUnfunded')} THEN interval '0' ELSE interval '10 minutes' END,m."workerLeaseUntil") END`
const bindingSql = `SELECT r.id,r."userId",r."workspaceId",r."issueId",b."botId",r."agentId",r."deviceId",
      r."deviceRepoId",r."baseBranch",r."agentDefinition",m."operationId",m.lifecycle->'sponsoredRestore' AS "requiredCheckpoint",
      m.lifecycle->>'sponsoredSize' AS "sponsoredSize",
      ${sponsoredDeadline} AS until,repo."repoPath",repo."remoteUrl"
    FROM agent_runs r
    JOIN computer_run_bindings b ON b."runId"=r.id AND b."ownerId"=r."userId" AND b."workspaceId"=r."workspaceId" AND (r."botId" IS NULL OR b."botId"=r."botId")
    JOIN thread_machines m ON m."runId"=r.id AND m."ownerId"=b."ownerId" AND m."workspaceId"=b."workspaceId" AND m."botId"=b."botId" AND m."issueId"=r."issueId"
    JOIN device_repos repo ON repo.id=r."deviceRepoId" AND repo."userId"=r."userId" AND repo."deviceId"=r."deviceId"
    WHERE r.id=$1 AND r."userId"=$2 AND r."workspaceId"=$3 AND m."snapshotId"=$4`
const activeSql = ` AND m.state IN ('starting','running')
    AND ${sponsoredDeadline}>clock_timestamp()
    AND r.status IN ('queued','preparing','running','waiting_input') AND r."stopRequestedAt" IS NULL
    AND (r.status='queued' OR r."leaseExpiresAt">clock_timestamp())`

function frozenGrant(run: BoundRun | undefined, actor: TaskMachineActor): TaskMachineGrant {
  const p = run?.agentDefinition?.taskMachine
  if (!run || !p || p.provider !== 'cloudflare' || p.payer !== 'mikka' || p.ownerId !== actor.userId ||
    p.workspaceId !== actor.workspaceId || p.taskId !== run.issueId || p.botId !== run.botId ||
    p.repositoryKey !== run.repoPath || !run.remoteUrl || !repositoryBindingMatches(p.repositoryKey, run.remoteUrl) ||
    run.agentDefinition.projectExecution?.repositoryKey !== p.repositoryKey ||
    run.agentDefinition.executionIdentity?.billingAccount.runtime.kind !== 'cloudflare_sponsored') throw denied()
  const metered = run.agentDefinition.taskCompute?.provider === 'cloudflare'
  const size = isMachineSize(run.sponsoredSize)
    ? metered ? run.sponsoredSize : provisionableMachineSize(run.sponsoredSize, verifiedMachineQuota()).size : undefined
  return {
    ownerId: p.ownerId, workspaceId: p.workspaceId, taskId: p.taskId, repositoryKey: p.repositoryKey,
    runId: run.id, operationId: run.operationId, expiresAt: run.until?.getTime() ?? 0,
    ...(metered ? { metered: true as const } : {}), ...(size ? { size } : {}),
    ...(run.requiredCheckpoint ? { requiredCheckpoint: run.requiredCheckpoint } : {}),
  }
}

export async function sponsoredReviewPlacement(query: Query, actor: TaskMachineActor, runId: string) {
  if (!hostedTaskEnabled(actor.workspaceId)) throw denied()
  const result = await query.query<BoundRun>(bindingSql + ' FOR SHARE OF r,b,m,repo', [runId, actor.userId, actor.workspaceId, hostedSnapshot])
  const grant = frozenGrant(result.rows[0], actor)
  return { operationId: grant.operationId, repositoryKey: grant.repositoryKey }
}

export async function readSponsoredTaskGrant(query: Query, actor: TaskMachineActor, runId: string, lock = false) {
  if (!hostedTaskEnabled(actor.workspaceId)) throw denied()
  const run = (await query.query<BoundRun>(bindingSql + activeSql + (lock ? ' FOR SHARE OF r,b,m,repo' : ''), [runId, actor.userId, actor.workspaceId, hostedSnapshot])).rows[0]
  return { run, grant: frozenGrant(run, actor) }
}

export async function releaseGrant(query: Query, actor: TaskMachineActor, runId: string, operationId: string) {
  const target = (await query.query<{ taskId: string; repositoryKey: string | null; metered: boolean }>(
    `SELECT "issueId" AS "taskId", lifecycle->>'sponsoredRepositoryKey' AS "repositoryKey",
       ${jsonbFlagIsTrueSql('lifecycle', 'portableCompute')} AS metered
     FROM thread_machines WHERE "runId"=$1 AND "ownerId"=$2 AND "workspaceId"=$3 AND "snapshotId"=$4 AND "operationId"=$5`,
    [runId, actor.userId, actor.workspaceId, hostedSnapshot, operationId],
  )).rows[0]
  if (!target) throw denied()
  if (target.repositoryKey) {
    return { ownerId: actor.userId, workspaceId: actor.workspaceId, taskId: target.taskId,
      repositoryKey: target.repositoryKey, runId, operationId, expiresAt: 0,
      ...(target.metered ? { metered: true as const } : {}) }
  }
  const previous = await query.query<BoundRun>(bindingSql + ' AND m."operationId"=$5', [runId, actor.userId, actor.workspaceId, hostedSnapshot, operationId])
  return { ...frozenGrant(previous.rows[0], actor), expiresAt: 0 }
}

export async function withSponsoredTaskGrant<T>(pool: Pool, actor: TaskMachineActor, runId: string, work: (g: TaskMachineGrant) => Promise<T>) {
  const first = await readSponsoredTaskGrant(pool, actor, runId)
  const [{ withRunProjectResources }, { revalidateExecutionIdentity }] = await Promise.all([
    import('@/lib/project-resources/run-lease'), import('@/lib/execution-identity'),
  ])
  return withRunProjectResources(pool, first.run, async () => {
    const tx = await pool.connect()
    try {
      await tx.query('BEGIN')
      const current = await readSponsoredTaskGrant(tx, actor, runId, true)
      if (current.grant.operationId !== first.grant.operationId) throw denied()
      await revalidateExecutionIdentity(tx, current.run)
      const result = await work(current.grant)
      await tx.query('COMMIT')
      return result
    } catch (error) { await tx.query('ROLLBACK'); throw error } finally { tx.release() }
  })
}

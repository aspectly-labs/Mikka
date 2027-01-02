import { connectForCommitEffects } from '../db/commit-effects'
import { syncDirectTurn } from '../factory/direct-turn-store'
import { lockQueuedWorker } from '../tenant-data/blueprint-grants'
import { authorizeBlueprintWorker, type BlueprintGrant } from '../factory/blueprint-authority'
import 'server-only'
import { withRunWorkspace } from '@/lib/run-completion'
import { assertLockedRunProfileClaim, refreshCloudRunProfileClaim } from '@/lib/factory/profile-admission'
import { hasClaimExecutionAccount } from '@/lib/factory/profile-native-session'
import type { WorkerDefinitionSnapshot } from '@/lib/agent-kit/worker'
import { executionIdentityForRun, ExecutionIdentityError } from '../execution-identity'
import type { Pool, PoolClient, QueryResultRow } from 'pg'
import { sql, type SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { agentRuns } from '@/lib/db/schema'
import { computerPermission, type ComputerPermission } from './permission'
import { jsonbFlagIsNotFalseSql } from '../primitives/jsonb-predicates'
import { runMayUseCredentialSql } from '@/lib/personal-policy'
import { runListChanged } from '@/lib/live/lists'
import { runChanged } from '@/lib/live/panels'
import { armDueTimerAfterCommit } from '@/lib/due-timer'
import { advanceTaskAfterRunStart } from '@/lib/task-status-run-start'
import { taskActivityChanged } from '@/lib/factory/activity-live'
import { freeDeviceSlots } from '@/lib/device-capacity'

const pgDialect = new PgDialect()
const querySql = <T extends QueryResultRow = QueryResultRow>(client: Pick<PoolClient, 'query'>, statement: SQL) => {
  const { sql: text, params } = pgDialect.sqlToQuery(statement)
  return client.query<T>(text, params)
}

/** A run whose claim keeps changing under it is ended after this many requeues, so a refused
 * claim cannot cycle requeue → device wake → claim forever. */
export const CLAIM_REQUEUE_LIMIT = 3

/**
 * Returns this claim's own still-preparing lease to the queue, for a claim whose final fence found
 * that something it read during preparation changed (secrets, repository, environment) while the
 * run can still go ahead. The claim lookup only takes `queued` runs and a connected device keeps
 * extending a lease, so a refused claim must not stay `preparing`. Undoes only what a local claim
 * wrote for this lease: its status and lease and its subscription pin; the run's tokens are
 * revoked by the caller. A stop, a retry or another claim (another lease) is untouched
 * ('unavailable'). It changes nothing and answers 'limit' after CLAIM_REQUEUE_LIMIT requeues, and
 * 'receipted' for a run whose skill receipt (append-only, bound to this lease) already exists.
 */
export async function requeueLocalClaim(pool: Pool, claim: { runId: string; userId: string; deviceId: string; leaseExpiresAt: string }): Promise<'requeued' | 'limit' | 'receipted' | 'unavailable'> {
  const client = await connectForCommitEffects(pool)
  try {
    await client.query('BEGIN')
    const { rows: [run] } = await querySql<{ claimRequeues: number }>(client, sql`
      SELECT "claimRequeues" FROM ${agentRuns}
      WHERE id=${claim.runId} AND "userId"=${claim.userId} AND "deviceId"=${claim.deviceId} AND status='preparing' AND "leaseExpiresAt"=${new Date(claim.leaseExpiresAt)} AND "stopRequestedAt" IS NULL FOR UPDATE`)
    if (!run || run.claimRequeues >= CLAIM_REQUEUE_LIMIT) { await client.query('ROLLBACK'); return run ? 'limit' : 'unavailable' }
    // A skill receipt is append-only provenance bound to this claim's lease (one per run): a later
    // claim could never record its own, so a run that has one cannot be requeued.
    if ((await client.query('SELECT 1 FROM improvement_skill_receipts WHERE "runId"=$1', [claim.runId])).rowCount) { await client.query('ROLLBACK'); return 'receipted' }
    await querySql(client, sql`UPDATE ${agentRuns} SET status='queued',"startedAt"=NULL,"leaseExpiresAt"=NULL,"deviceTokenId"=NULL,
      "claimRequeues"="claimRequeues"+1,"updatedAt"=now() WHERE id=${claim.runId}`)
    // A later claim pins the subscription again; the pin is keyed by the run, so a kept row would
    // refuse every later claim with a duplicate key.
    await client.query('DELETE FROM byos_native_runs WHERE "runId"=$1', [claim.runId])
    await syncDirectTurn(client, claim.runId, claim.userId)
    await runListChanged(client, claim.runId)
    await runChanged(client, claim.runId)
    await client.query('COMMIT')
    return 'requeued'
  } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
}

type BeforeClaim = (tx: PoolClient, blueprint: BlueprintGrant) => Promise<boolean | void | { definition: WorkerDefinitionSnapshot }>
type AfterClaim = (tx: PoolClient) => Promise<void>
type Actor = { userId: string; workspaceId: string }
type Computer = { botId: string; ownerId: string; display: string; policyVersion: number; permission: ComputerPermission }

/** The existing local daemon cannot operate a Bot's cloud desktop. Keep its
 * claim serialized with Bot binding and fail closed until a cloud worker with
 * the computer tool can claim the run. */
export async function claimLocalRun(pool: Pool, runId: string, deviceId: string, leaseExpiresAt: Date, subscriptionBindingId?: string, beforeClaim?: BeforeClaim, afterClaim?: AfterClaim): Promise<'claimed' | 'unavailable' | 'cloud-required'> {
  const { rows: [stored] } = await querySql<{ userId: string; workspaceId: string | null }>(pool, sql`
    SELECT r."userId",r."workspaceId" FROM ${agentRuns} r JOIN devices d ON d.id=r."deviceId" AND d."ownerId"=r."userId"
    WHERE r.id=${runId} AND r."deviceId"=${deviceId} AND r."deletedAt" IS NULL`)
  if (!stored?.workspaceId) return 'unavailable'
  const result = await claimQueuedRun(pool, { userId: stored.userId, workspaceId: stored.workspaceId }, runId, deviceId,
    leaseExpiresAt, subscriptionBindingId ?? null, beforeClaim, afterClaim)
  return result?.local ?? 'unavailable'
}

/** The scoped cloud device may claim only a run bound to its owner's Bot
 * and to that run's own thread machine. Binding and claim use the same run row lock.
 * A run without a subscription needs its validated API key or the exact
 * hosted credits gateway credential prepared for this claim. */
export async function claimCloudRun(pool: Pool, actor: Actor, runId: string, deviceId: string, leaseExpiresAt: Date, subscriptionBindingId: string | null, beforeClaim?: BeforeClaim, afterClaim?: AfterClaim, desktop = true, creditsTokenHash?: string): Promise<Computer | null> {
  const { rows: [stored] } = await querySql<{ workspaceId: string | null }>(pool, sql`
    SELECT "workspaceId" FROM ${agentRuns} WHERE id=${runId} AND "userId"=${actor.userId} AND "deviceId"=${deviceId} AND "deletedAt" IS NULL`)
  if (!stored?.workspaceId || stored.workspaceId !== actor.workspaceId) return null
  const result = await claimQueuedRun(pool, actor, runId, deviceId, leaseExpiresAt, subscriptionBindingId, beforeClaim, afterClaim, { desktop, creditsTokenHash })
  return result?.computer ?? null
}

async function claimQueuedRun(pool: Pool, actor: Actor, runId: string, deviceId: string, leaseExpiresAt: Date,
  subscriptionBindingId: string | null, beforeClaim?: BeforeClaim, afterClaim?: AfterClaim, cloud?: { desktop: boolean; creditsTokenHash?: string }) {
  return withRunWorkspace(actor.userId, actor.workspaceId, async () => {
    if (cloud) await refreshCloudRunProfileClaim(pool, actor, runId, deviceId, subscriptionBindingId)
    const client = await connectForCommitEffects(pool)
    try {
      await client.query('BEGIN')
      let policyVersion = 0
      if (cloud) {
        // Bot binding takes policy -> run locks. Acquire that same policy lock
        // before Factory authorization can lock its task/run.
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`computer-policy:${actor.workspaceId}`])
        const policy = (await client.query('SELECT permission,version FROM workspace_computer_policies WHERE "workspaceId"=$1', [actor.workspaceId])).rows[0]
        // The workspace computer policy governs computer use only: a machine without a desktop takes
        // repository tasks under any policy, and its claim never carries a computer grant.
        if (cloud.desktop && computerPermission(policy?.permission) !== 'allow') { await client.query('COMMIT'); return null }
        policyVersion = policy?.version ?? 0
      }
      // The device's saved concurrency limit is enforced here, where the claim commits.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('device-capacity:' || $1::uuid::text,0))", [deviceId])
      if (!cloud) await client.query('SELECT id FROM devices WHERE id=$1 FOR SHARE', [deviceId])
      // Mandatory for both local and cloud leases, even for internal callers
      // without a beforeClaim hook. Lock the Factory pair before the run.
      const blueprint = await authorizeBlueprintWorker(client, { ...actor, runId, deviceId })
      if (!blueprint) { await client.query('ROLLBACK'); return null }
      await executionIdentityForRun(client, runId)
      const admission = await beforeClaim?.(client, blueprint)
      if (admission === false) { await client.query('ROLLBACK'); return null }
      const run = await lockQueuedWorker(client, { ...actor, runId, deviceId })
      if (!run || await freeDeviceSlots(client, deviceId) < 1) { await client.query('COMMIT'); return null }
      const prepared = typeof admission === 'object' ? admission.definition : undefined
      if (!hasClaimExecutionAccount(run.agentDefinition, prepared)) { await client.query('ROLLBACK'); return null }
      await assertLockedRunProfileClaim(client, run, blueprint)
      let computer: Computer | undefined
      if (cloud) {
        const { desktop, creditsTokenHash } = cloud
        // Every cloud thread runs on its own thread machine; the Bot's computer serves only the Bot.
        const binding = (await client.query(`SELECT b."botId",1 AS display FROM computer_run_bindings b
          JOIN thread_machines m ON m."runId"=b."runId" AND m."workspaceId"=b."workspaceId" AND m."ownerId"=b."ownerId" AND m."deviceId"=$2
          JOIN devices dev ON dev.id=m."deviceId" AND dev."ownerId"=b."ownerId" AND dev.kind='cloud' AND dev.enabled=true
            AND (NOT $5::boolean OR ${jsonbFlagIsNotFalseSql('to_jsonb(dev)', 'computerUseEnabled')})
          WHERE b."runId"=$1 AND b."workspaceId"=$3 AND b."ownerId"=$4 AND m.state IN ('starting','running')`, [runId, deviceId, actor.workspaceId, actor.userId, desktop])).rows[0]
        if (!binding) { await client.query('COMMIT'); return null }
        // The run uses its own thread machine's desktop, never the Bot's: a person holding the Bot's desktop does not hold it.
        if (subscriptionBindingId) {
          const subscription = await client.query(`SELECT 1 FROM byos_bindings b WHERE b.id=$1 AND b."workspaceId"=$3 AND b."consumerId"=$4
            AND ${runMayUseCredentialSql('b."ownerId"', '$2', '$3')}`, [subscriptionBindingId, actor.userId, actor.workspaceId, run.agentId])
          if (!subscription.rowCount) { await client.query('COMMIT'); return null }
        } else {
          const definition = run.agentDefinition
          const credential = definition?.credits && !definition.apiKey
            ? creditsTokenHash && (await client.query(`SELECT 1 FROM model_gateway_tokens
                WHERE "tokenHash"=$1 AND "runId"=$2 AND "ownerId"=$3 AND "workspaceId"=$4
                  AND "sourceKind"='credits' AND model=$5 AND harness=$6 AND "expiresAt">now()`,
              [creditsTokenHash, runId, actor.userId, actor.workspaceId, definition.credits.model, definition.harness])).rowCount
            : (await client.query('SELECT 1 FROM model_api_key_runs WHERE "runId"=$1', [runId])).rowCount
          if (!credential) { await client.query('COMMIT'); return null }
        }
        computer = { botId: binding.botId, ownerId: actor.userId, display: `:${binding.display}`, policyVersion, permission: desktop ? 'allow' : 'deny' }
      } else if ((await client.query('SELECT 1 FROM computer_run_bindings WHERE "runId"=$1', [runId])).rowCount) {
        await client.query('COMMIT')
        return { local: 'cloud-required' as const }
      }
      if (subscriptionBindingId) await client.query('INSERT INTO byos_native_runs ("runId","bindingId") VALUES ($1,$2)', [runId, subscriptionBindingId])
      await querySql(client, sql`UPDATE ${agentRuns} SET status='preparing',"startedAt"=now(),"leaseExpiresAt"=${leaseExpiresAt},"updatedAt"=now() WHERE id=${runId}`)
      if (run.issueId) advanceTaskAfterRunStart(client, { ...actor, id: runId, issueId: run.issueId })
      else if (run.agentDefinition?.factoryExecution?.entrypoint === 'thread') await syncDirectTurn(client, runId, actor.userId)
      // The lease lasts as long as the device session; run recovery reclaims it once it ends (#1212).
      armDueTimerAfterCommit(client, 'run-recovery')
      await runListChanged(client, runId)
      await runChanged(client, runId)
      taskActivityChanged(client, runId)
      if (afterClaim) await afterClaim(client)
      await client.query('COMMIT')
      return computer ? { computer } : { local: 'claimed' as const }
    } catch (error) {
      await client.query('ROLLBACK')
      if (error instanceof ExecutionIdentityError) return null
      throw error
    } finally { client.release() }
  })
}

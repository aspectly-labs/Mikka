import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { isUsageTurnRef } from '../usage-turn-ref'
import { hostedBillingScope } from './context'
import type { SettledUsageReceipt } from '../billing/stripe-meter-settlement'
import { withExecutionDeadlineTransaction } from '../db/execution-deadline'
import {
  abuseLimits,
  HOSTED_CALL_HOLD_MICRO_USD,
  HOSTED_MAX_IN_FLIGHT_PER_WORKSPACE,
  PaidResourceError,
} from './policy'
import { runtimeEnv, type EnvMap } from '@/lib/env/server'
import {
  checkOverageRefusal,
  expiredMachineHold,
  lockFreeBudget,
  lockWorkspaces,
  queryDailyUnpaidMicroUsd,
  queryWorkspaceBalance,
  queryWorkspaceBudget,
  queryWorkspaceInFlight,
  releaseAbandonedHolds,
  releaseMachineHold,
  type Query,
} from './store-queries'
import { adjustSettledMachineCostLocked, settleLockedUsage } from './store-settlement'

export type HostedQuotaLease = {
  limit: number
  close(): Promise<void>
  billingAccount?: { workspaceId: string; organizationId: string | null }
}

export class HostedUsageStore {
  readonly metered: boolean
  private readonly quota?: (workspaceId: string) => Promise<HostedQuotaLease>
  private readonly workspaceDatabase: Pick<Pool, 'query'>
  private readonly onSettled?: (receipt: SettledUsageReceipt) => void | Promise<void>

  constructor(readonly pool: Pool, options: {
    metered?: boolean
    quota?: (workspaceId: string) => Promise<HostedQuotaLease>
    /** Workspace identity lives in WS DB; APP-only deployments must supply it. */
    workspaceDatabase?: Pick<Pool, 'query'>
    /** Non-blocking post-COMMIT hook invoked only after a paid settlement commits. */
    onSettled?: (receipt: SettledUsageReceipt) => void | Promise<void>
  } = {}) {
    this.metered = options.metered ?? true
    this.quota = options.quota
    this.workspaceDatabase = options.workspaceDatabase ?? pool
    this.onSettled = options.onSettled
  }

  private emitSettledPostCommit(receipt: SettledUsageReceipt | null) {
    if (!receipt || !this.onSettled) return
    try {
      void Promise.resolve(this.onSettled(receipt)).catch((error: unknown) => {
        const name = error instanceof Error ? error.name : 'UnknownError'
        console.warn(`[hosted-usage] post-commit onSettled hook failed name=${name}`)
      })
    } catch (error) {
      const name = error instanceof Error ? error.name : 'UnknownError'
      console.warn(`[hosted-usage] post-commit onSettled hook threw name=${name}`)
    }
  }

  private transaction<T>(work: (tx: PoolClient) => Promise<T>, scope?: 'admission') {
    return withExecutionDeadlineTransaction(
      this.pool,
      scope === 'admission' ? 'billingAdmission' : 'billingWrite',
      work,
    )
  }

  private attribution(workspaceId: string) {
    const scope = hostedBillingScope.getStore()
    return scope?.billingAccountWorkspaceId === workspaceId ? scope : { workspaceId }
  }

  async verify(
    workspaceId: string,
    customerId: string | null,
    fingerprint: string | null,
    last4: string | null = null,
  ) {
    if (!this.metered) return false
    return this.transaction(async (tx) => {
      await lockWorkspaces(tx, workspaceId)
      const verified = await tx.query(
        'INSERT INTO hosted_verifications ("workspaceId","customerId",fingerprint,last4) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING "workspaceId"',
        [workspaceId, customerId, fingerprint, last4],
      )
      if (!verified.rowCount) {
        if (fingerprint) {
          const filled = await tx.query('UPDATE hosted_verifications SET "customerId"=$2,fingerprint=$3,last4=$4 WHERE "workspaceId"=$1 AND (fingerprint IS NULL OR (fingerprint=$3 AND last4 IS NULL AND $4::text IS NOT NULL)) RETURNING "workspaceId"', [workspaceId, customerId, fingerprint, last4])
          if (filled.rowCount) {
            await tx.query('INSERT INTO hosted_card_claims (fingerprint,"workspaceId") VALUES ($1,$2) ON CONFLICT DO NOTHING', [fingerprint, workspaceId])
            // The card's last four digits now show (#1212: the page waiting on the webhook reads on this key).
            await (await import('../live/billing')).hostedBillingChanged(tx, workspaceId)
          }
        }
        return false
      }
      // Verified (and perhaps the allowance granted): the page waiting on the webhook reads again (#1212).
      await (await import('../live/billing')).hostedBillingChanged(tx, workspaceId)
      const first =
        !fingerprint ||
        Boolean(
          (
            await tx.query(
              'INSERT INTO hosted_card_claims (fingerprint,"workspaceId") VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING fingerprint',
              [fingerprint, workspaceId],
            )
          ).rowCount,
        )
      // No free allowance for new verifications (decision 2026-11-15-1900: no trial).
      // Allowances granted before stay usable through balance().
      await tx.query(
        `INSERT INTO workspace_audit_events (id,"workspaceId","actorType","actorName",action,category,metadata) VALUES ($1,$2,'system','Stripe','billing.card_verified','billing',$3)`,
        [randomUUID(), workspaceId, JSON.stringify({ allowanceGranted: false })],
      )
      return first
    })
  }

  async balance(workspaceId: string, tx: Query = this.pool, at = new Date()) {
    if (!this.metered) return { verified: true, free: 0, plan: 0, purchased: 0 }
    return queryWorkspaceBalance(tx, workspaceId, at)
  }

  async canUseMikkaPaid(workspaceId: string) {
    const balance = await this.balance(workspaceId)
    if (!this.metered) return balance
    const attribution = this.attribution(workspaceId)
    if (!await queryWorkspaceBudget(this.pool, workspaceId, attribution.workspaceId, attribution, 0))
      throw new PaidResourceError('usage_budget_exhausted')
    // No trial (decision 2026-11-15-1900): an unfunded workspace spends nothing.
    if (balance.free + balance.plan + balance.purchased <= 0) throw new PaidResourceError('points_exhausted')
    const overageRefusal = await checkOverageRefusal(this.pool, workspaceId, balance, 0, HOSTED_CALL_HOLD_MICRO_USD)
    if (overageRefusal) throw new PaidResourceError(overageRefusal)
    return balance
  }

  async reserve(
    workspaceId: string,
    model: string,
    id: string,
    env: EnvMap = runtimeEnv(),
    estimate = HOSTED_CALL_HOLD_MICRO_USD,
    prepaid: boolean | { machineMeter: Record<string, unknown> } = false,
  ) {
    if (!this.metered) return { id, workspaceId }
    if (!Number.isSafeInteger(estimate) || estimate <= 0) throw new Error('invalid_usage_hold')
    const attribution = this.attribution(workspaceId)
    // Resolve WS identity before pinning either pool's transaction. WS and APP
    // can both have max=1; no cross-database JOIN or nested pool checkout occurs.
    // Pin plan authority before reserving an APP connection, matching the
    // workspace -> APP order used by task and governance writers.
    const quota = await this.quota?.(attribution.workspaceId)
    try {
      return await this.transaction(async (tx) => {
        // Lock billing and source workspaces in canonical order; no SQL lock spans provider I/O.
        // Global hosted-free-budget is acquired only when admission depends on the platform free cap.
        await lockWorkspaces(tx, workspaceId, attribution.workspaceId)
        // Product concurrency never grants spending authority or a free allowance.
        if (quota?.billingAccount) {
          const current = quota.billingAccount
          if (current.organizationId !== (attribution.billingOrganizationId ?? null)
            || (current.organizationId && current.workspaceId !== workspaceId)) throw new PaidResourceError('billing_authorization_revoked')
        }
        if (attribution.creditShareOwnerId) {
          const share = await tx.query('select 1 from workspace_credit_shares where "workspaceId"=$1 and "userId"=$2 for share', [attribution.workspaceId, attribution.creditShareOwnerId])
          if (!share.rows.length) throw new PaidResourceError('billing_authorization_revoked')
        }
        // Release an abandoned reservation so one stuck call never keeps its hold.
        await releaseAbandonedHolds(tx, workspaceId)
        const prior = (await tx.query('SELECT state FROM hosted_usage WHERE id=$1', [id])).rows[0]
        if (prior) throw new PaidResourceError('usage_in_progress') // Never replay a paid provider call.
        if (!await queryWorkspaceBudget(tx, workspaceId, attribution.workspaceId, attribution, estimate))
          throw new PaidResourceError('usage_budget_exhausted')
        const balance = await this.balance(workspaceId, tx)
        // No trial: nothing is admitted without plan, purchased or previously granted free credit.
        const available = balance.free + balance.plan + balance.purchased
        if (available <= 0) throw new PaidResourceError('points_exhausted')
        const flight = await queryWorkspaceInFlight(tx, workspaceId)
        if (prepaid && balance.plan + balance.purchased - flight.held < estimate)
          throw new PaidResourceError('points_exhausted')
        if (!prepaid && flight.calls >= (quota?.limit ?? HOSTED_MAX_IN_FLIGHT_PER_WORKSPACE))
          throw new PaidResourceError('usage_concurrency_limit')
        // Concurrent calls must fit the balance together. A lone call is admitted
        // on any positive balance, as before, so the last cents stay usable.
        if (flight.held > 0 && available - flight.held < estimate)
          throw new PaidResourceError('points_exhausted')
        const overageRefusal = await checkOverageRefusal(tx, workspaceId, balance, flight.held, estimate, Boolean(prepaid))
        if (overageRefusal) throw new PaidResourceError(overageRefusal)
        if (balance.plan + balance.purchased <= 0) {
          await lockFreeBudget(tx)
          const limit = abuseLimits(env)
          const spent = await queryDailyUnpaidMicroUsd(tx)
          if (spent >= limit.dailyMicroUsd) throw new PaidResourceError('platform_paused')
        }
        // The hold only gates admission; settlement charges the actual cost.
        await tx.query(
          `INSERT INTO hosted_usage (id,"workspaceId",model,state,"holdMicroUsd","usageWorkspaceId","billingOrganizationId","executionOwnerId","actorId","usageProjectId","usageThreadId","usageRunId","attributionComplete","billingSource","usageTurnRef")
            VALUES ($1,$2,$3,'pending',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
          [id, workspaceId, model, estimate, attribution.workspaceId, attribution.billingOrganizationId ?? null, attribution.ownerId ?? null,
            attribution.actorId ?? attribution.ownerId ?? null, attribution.projectId ?? null, attribution.threadId ?? null, attribution.runId ?? null, attribution.attributionComplete ?? false, attribution.billingSource ?? null,
            isUsageTurnRef(attribution.turnRef) ? attribution.turnRef : null],
        )
        if (attribution.byokWebSearchId === id) await tx.query('UPDATE hosted_usage SET "byokWebSearch"=true WHERE id=$1', [id])
        let settledReceipt: SettledUsageReceipt | null = null
        if (prepaid === true) settledReceipt = await settleLockedUsage(tx, id, estimate, 0, 0, undefined, undefined, undefined, true)
        else if (prepaid) await tx.query(`UPDATE hosted_usage SET state='unknown',"generationId"=$2,"machineCompute"=$3::jsonb,"machineComputeReviewAt"=now()+interval '5 minutes' WHERE id=$1`,
          [id, 'cf-cgroup:' + id, JSON.stringify(prepaid.machineMeter)])
        return { id, workspaceId, settledReceipt }
      }, 'admission')
        .then(({ id: reservedId, workspaceId: reservedWorkspaceId, settledReceipt }) => {
          this.emitSettledPostCommit(settledReceipt)
          return { id: reservedId, workspaceId: reservedWorkspaceId }
        })
    } finally { await quota?.close() }
  }

  /** Persist the upstream lookup identity before exposing its first content. */
  async recordGeneration(id: string, generationId: string) {
    if (!this.metered) return
    if (!generationId || generationId.length > 200) throw new Error('invalid_usage_generation')
    const result = await this.pool.query(
      `UPDATE hosted_usage SET "generationId"=COALESCE("generationId",$2)
       WHERE id=$1 AND state IN ('pending','unknown')
         AND ("generationId" IS NULL OR "generationId"=$2) RETURNING id`,
      [id, generationId],
    )
    if (!result.rowCount) throw new PaidResourceError('usage_cost_unavailable')
  }

  /**
   * `cache` is a breakdown of `inputTokens`, never an addition to it: the
   * provider's input total already includes cached input. Omitted or null means
   * "this receipt carried no cache figures", which is stored as NULL and must
   * never be read as zero. A call that never got a finish receipt (interrupted,
   * cancelled, provider unknown) leaves both columns NULL for that reason.
   */
  async settle(
    id: string,
    cost: number | null,
    inputTokens = 0,
    outputTokens = 0,
    generationId?: string,
    cache?: { read: number | null; write: number | null } | null,
    messageId?: string | null,
  ) {
    if (!this.metered) return
    const receipt = await this.transaction(async (tx) => {
      return settleLockedUsage(tx, id, cost, inputTokens, outputTokens, generationId, cache, messageId)
    })
    this.emitSettledPostCommit(receipt)
  }

  async settleMeasuredMachine(id: string, cost: number, usage: Record<string, unknown>) {
    if (!this.metered) return
    const receipt = await this.transaction(async tx => {
      const probe = (
        await tx.query<{ workspaceId: string; state: string }>(
          'SELECT "workspaceId", state FROM hosted_usage WHERE id=$1',
          [id],
        )
      ).rows[0]
      if (!probe || probe.state !== 'unknown') return null
      await lockWorkspaces(tx, probe.workspaceId)
      const held = await tx.query(`UPDATE hosted_usage SET "machineCompute"="machineCompute"||$2::jsonb,"machineComputeReviewAt"=NULL
        WHERE id=$1 AND state='unknown' AND "generationId"=$3 AND "holdMicroUsd">=$4 RETURNING id`,
      [id, JSON.stringify(usage), 'cf-cgroup:' + id, cost])
      if (held.rowCount) return settleLockedUsage(tx, id, cost, 0, 0, undefined, undefined, undefined, true)
      return null
    })
    this.emitSettledPostCommit(receipt)
  }

  /** A lost provider receipt cannot authorize an estimate or retain credits indefinitely. */
  async expireMeasuredMachine(id: string) {
    if (!this.metered) return false
    const expired = await this.pool.query(`UPDATE hosted_usage SET state='failed',"settledAt"=now(),${releaseMachineHold}
      WHERE id=$1 AND (${expiredMachineHold})`, [id])
    return Boolean(expired.rowCount)
  }

  async status(
    workspaceId: string,
    env: EnvMap = runtimeEnv(),
  ) {
    const balance = await this.balance(workspaceId)
    if (!this.metered) return { state: 'ready', balance }
    const flight = await queryWorkspaceInFlight(this.pool, workspaceId)
    const spent = balance.plan + balance.purchased <= 0 ? await queryDailyUnpaidMicroUsd(this.pool) : 0
    // Whether the next call would be admitted, by the same rules as reserve().
    const available = balance.free + balance.plan + balance.purchased
    // A billing page has no particular Project/Thread/Run. It summarizes the
    // known scopes; reserve() still requires complete execution attribution.
    const attribution = this.attribution(workspaceId)
    const withinBudget = await queryWorkspaceBudget(this.pool, workspaceId, attribution.workspaceId, attribution, HOSTED_CALL_HOLD_MICRO_USD, false)
    const overageRefusal = await checkOverageRefusal(this.pool, workspaceId, balance, flight.held, HOSTED_CALL_HOLD_MICRO_USD)
    // These pool reads retain no APP connection. Once the plan is pinned,
    // status computes the response without acquiring another APP connection.
    const quota = await this.quota?.(attribution.workspaceId)
    try {
      const state = !withinBudget ? 'usage_budget_exhausted'
        : available <= 0
          ? 'points_exhausted'
          : overageRefusal
            ? overageRefusal
            : flight.calls >= (quota?.limit ?? HOSTED_MAX_IN_FLIGHT_PER_WORKSPACE)
              ? 'usage_concurrency_limit'
              : flight.held > 0 && available - flight.held < HOSTED_CALL_HOLD_MICRO_USD
                ? 'points_exhausted'
                : spent >= abuseLimits(env).dailyMicroUsd && balance.plan + balance.purchased <= 0
                  ? 'platform_paused'
                  : 'ready'
      return { state, balance }
    } finally { await quota?.close() }
  }

  async recent(workspaceId: string, sourceWorkspaceId?: string) {
    if (!this.metered) return []
    return (
      await this.pool.query(
        `SELECT id,model,state,"costMicroUsd","freeMicroUsd","planMicroUsd","purchasedMicroUsd","inputTokens","outputTokens","createdAt","usageWorkspaceId","billingOrganizationId" FROM hosted_usage WHERE "workspaceId"=$1
          AND COALESCE("billingSource",'credits')='credits'
          AND ($2::uuid IS NULL OR COALESCE("usageWorkspaceId","workspaceId")=$2::uuid) ORDER BY "createdAt" DESC LIMIT 50`,
        [workspaceId, sourceWorkspaceId ?? null],
      )
    ).rows
  }

  /**
   * Adjusts a settled prepaid machine chunk downward after actual awake seconds are observed.
   * Refunds LIFO across allocations so available credits and monthly overage headroom recover immediately.
   */
  async adjustSettledMachineCost(
    id: string,
    workspaceId: string,
    ownerId: string,
    targetCostMicroUsd: number,
    existingTx?: Query,
  ): Promise<{ adjusted: boolean; refundedMicroUsd: number }> {
    if (!this.metered) return { adjusted: false, refundedMicroUsd: 0 }
    if (!Number.isSafeInteger(targetCostMicroUsd) || targetCostMicroUsd < 0) {
      throw new Error('invalid_usage_cost')
    }
    const apply = (tx: Query) => adjustSettledMachineCostLocked(tx, id, workspaceId, ownerId, targetCostMicroUsd)
    return existingTx ? apply(existingTx) : this.transaction(apply)
  }
}

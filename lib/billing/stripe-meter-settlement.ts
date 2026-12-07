import type { Pool } from 'pg'
import { stripeConfig, StripeRequestError, type StripeConfig } from './stripe'
import { emitStripeMeterEvent, StripeBillingError } from './stripe-meters'

/** Canonical Stripe Billing Meter event name for settled Mikka hosted usage (#4060). */
export const HOSTED_USAGE_STRIPE_METER_EVENT = 'mikka_hosted_usage_micro_usd'

const STRIPE_CUSTOMER_ID_RE = /^cus_[A-Za-z0-9]+$/

/**
 * Post-COMMIT settled usage receipt emitted by `HostedUsageStore`.
 *
 * Follows `#3639` / `#4048` funding conservation:
 * `costMicroUsd === authorizedChargedMicroUsd (plan + purchased) + platformMicroUsd (free + unauthorizedOverage)`.
 */
export interface SettledUsageReceipt {
  readonly usageId: string
  readonly workspaceId: string
  readonly model: string
  readonly billingSource: string | null
  readonly costMicroUsd: number
  readonly authorizedChargedMicroUsd: number
  readonly platformMicroUsd: number
  readonly settledAt: Date
}

export type StripeMeterSettlementStatus =
  | 'emitted'
  | 'skipped_not_configured'
  | 'skipped_non_billable'
  | 'skipped_no_customer'
  | 'failed_isolated'

export interface StripeMeterSettlementResult {
  readonly status: StripeMeterSettlementStatus
  readonly usageId: string
  readonly identifier?: string
  readonly errorName?: string
  readonly errorCode?: string
}

export interface StripeMeterSettlementFailure {
  readonly usageId: string
  readonly workspaceId: string
  readonly errorName: string
  readonly errorCode: string
}

export interface StripeMeterSettlerDeps {
  readonly resolveStripeConfig: () => StripeConfig | null
  readonly lookupCustomerId: (workspaceId: string) => Promise<string | null>
  readonly emitEvent?: typeof emitStripeMeterEvent
  readonly fetchImpl?: typeof fetch
  readonly onFailure?: (failure: StripeMeterSettlementFailure) => void
}

export interface StripeMeterSettler {
  /** Awaited emission path for deterministic tests and reconciliation callers. */
  reportSettledUsage(receipt: SettledUsageReceipt): Promise<StripeMeterSettlementResult>
  /** Non-blocking post-COMMIT hook wired into `HostedUsageStore`. */
  scheduleSettledUsage(receipt: SettledUsageReceipt): void
}

function isBillableReceipt(receipt: SettledUsageReceipt): boolean {
  if (receipt.billingSource !== null && receipt.billingSource !== 'credits') {
    return false
  }
  return (
    Number.isSafeInteger(receipt.authorizedChargedMicroUsd)
    && receipt.authorizedChargedMicroUsd > 0
  )
}

function safeErrorIdentity(error: unknown): { errorName: string; errorCode: string } {
  if (error instanceof StripeBillingError) {
    return { errorName: error.name, errorCode: error.code }
  }
  if (error instanceof StripeRequestError) {
    return { errorName: error.name, errorCode: `http_${error.status}` }
  }
  if (error instanceof Error) {
    return { errorName: error.name || 'Error', errorCode: 'unexpected_error' }
  }
  return { errorName: 'UnknownError', errorCode: 'unexpected_error' }
}

function defaultLogFailure(failure: StripeMeterSettlementFailure): void {
  console.warn(
    `[billing.stripe-meters] settlement meter emission failed usageId=${failure.usageId} workspaceId=${failure.workspaceId} name=${failure.errorName} code=${failure.errorCode}`,
  )
}

/**
 * Creates a non-blocking, idempotent, failure-isolated Stripe Billing Meter
 * emitter for settled `hosted_usage` receipts.
 *
 * Guarantees:
 * - Only emits `authorizedChargedMicroUsd` (`plan + purchased`, never `platformMicroUsd`).
 * - Never emits connected subscription (`billingSource: 'subscription'`) or BYOK (`'api_key'`) turns.
 * - Coalesces concurrent in-flight emissions for the same `usageId` and delegates
 *   Stripe-side idempotency to `emitStripeMeterEvent` (`meterEventIdempotencyKey(usageId)`).
 * - Isolates all DB/network/Stripe failures so settlement transactions never fail or block.
 */
export function createStripeMeterSettler(deps: StripeMeterSettlerDeps): StripeMeterSettler {
  const emitEvent = deps.emitEvent ?? emitStripeMeterEvent
  const onFailure = deps.onFailure ?? defaultLogFailure
  const inFlight = new Map<string, Promise<StripeMeterSettlementResult>>()

  const execute = async (receipt: SettledUsageReceipt): Promise<StripeMeterSettlementResult> => {
    if (!isBillableReceipt(receipt)) {
      return { status: 'skipped_non_billable', usageId: receipt.usageId }
    }

    const config = deps.resolveStripeConfig()
    if (!config?.secretKey?.trim()) {
      return { status: 'skipped_not_configured', usageId: receipt.usageId }
    }

    try {
      const rawCustomerId = await deps.lookupCustomerId(receipt.workspaceId)
      const customerId = rawCustomerId?.trim() ?? ''
      if (!STRIPE_CUSTOMER_ID_RE.test(customerId)) {
        return { status: 'skipped_no_customer', usageId: receipt.usageId }
      }

      const meterEvent = await emitEvent(
        config,
        {
          usageId: receipt.usageId,
          customerId,
          eventName: HOSTED_USAGE_STRIPE_METER_EVENT,
          value: receipt.authorizedChargedMicroUsd,
          occurredAt: receipt.settledAt,
        },
        deps.fetchImpl,
      )

      return {
        status: 'emitted',
        usageId: receipt.usageId,
        identifier: meterEvent.identifier,
      }
    } catch (error) {
      const { errorName, errorCode } = safeErrorIdentity(error)
      onFailure({
        usageId: receipt.usageId,
        workspaceId: receipt.workspaceId,
        errorName,
        errorCode,
      })
      return {
        status: 'failed_isolated',
        usageId: receipt.usageId,
        errorName,
        errorCode,
      }
    }
  }

  const reportSettledUsage = (
    receipt: SettledUsageReceipt,
  ): Promise<StripeMeterSettlementResult> => {
    const existing = inFlight.get(receipt.usageId)
    if (existing) {
      return existing
    }
    const pending = execute(receipt).finally(() => {
      inFlight.delete(receipt.usageId)
    })
    inFlight.set(receipt.usageId, pending)
    return pending
  }

  const scheduleSettledUsage = (receipt: SettledUsageReceipt): void => {
    void reportSettledUsage(receipt)
  }

  return {
    reportSettledUsage,
    scheduleSettledUsage,
  }
}

/** Read-only lookup of a workspace's bound Stripe customer ID without mutating Stripe. */
export async function lookupWorkspaceStripeCustomerId(
  pool: Pick<Pool, 'query'>,
  workspaceId: string,
): Promise<string | null> {
  const { rows } = await pool.query<{ id: string | null }>(
    'SELECT "stripeCustomerId" AS id FROM workspace_billing WHERE "workspaceId"=$1 AND "stripeCustomerId" IS NOT NULL LIMIT 1',
    [workspaceId],
  )
  return rows[0]?.id ?? null
}

/** Production post-COMMIT hook wired into `lib/abuse/runtime.ts`. */
export function createProductionStripeMeterSettler(
  pool: Pick<Pool, 'query'>,
): (receipt: SettledUsageReceipt) => void {
  const settler = createStripeMeterSettler({
    resolveStripeConfig: () => stripeConfig(),
    lookupCustomerId: (workspaceId) => lookupWorkspaceStripeCustomerId(pool, workspaceId),
  })
  return (receipt) => settler.scheduleSettledUsage(receipt)
}

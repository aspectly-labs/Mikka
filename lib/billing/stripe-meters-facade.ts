import { stripeConfig, type StripeConfig } from './stripe'
import {
  createStripeCreditGrant,
  creditGrantIdempotencyKey,
  emitStripeMeterEvent,
  meterEventIdempotencyKey,
  readStripeCreditBalanceMicroUsd,
  StripeBillingError,
  voidCreditGrantIdempotencyKey,
  voidStripeCreditGrant,
  type CreateCreditGrantInput,
  type EmitMeterEventInput,
  type StripeBillingErrorCode,
  type StripeCreditBalanceMicroUsd,
  type StripeCreditGrant,
  type StripeMeterEvent,
} from './stripe-meters'

export type BillingMeterOperation =
  | 'meter_events.create'
  | 'credit_grants.create'
  | 'credit_grants.void'
  | 'credit_balance_summary.retrieve'

export type BillingMeterSkipReason = 'not_configured' | 'missing_customer' | 'zero_amount'

export interface BillingMeterFailure {
  operation: BillingMeterOperation
  idempotencyKey: string | null
  code: StripeBillingErrorCode
  errorName: string
  statusCode?: number
}

export type BillingMeterResult<T> =
  | { status: 'sent'; idempotencyKey: string; value: T }
  | { status: 'skipped'; reason: BillingMeterSkipReason; idempotencyKey: string | null }
  | { status: 'failed'; idempotencyKey: string | null; code: StripeBillingErrorCode; errorName: string; statusCode?: number }

export type BackgroundDispatchOutcome =
  | { scheduled: true; idempotencyKey: string; completion: Promise<BillingMeterResult<unknown>> }
  | { scheduled: false; reason: BillingMeterSkipReason; idempotencyKey: string | null }

export interface BillingMeterFacadeOptions {
  /** Explicit Stripe config or lazy resolver; defaults to `stripeConfig()` (backed by `lib/env/server.ts`). */
  config?: StripeConfig | null | (() => StripeConfig | null)
  /** Custom fetch implementation for synthetic tests. */
  fetchImpl?: typeof fetch
  /** Optional sanitized error observer; receives name/code/status only, never secrets or raw bodies. */
  onError?: (failure: BillingMeterFailure) => void
  /** Optional background task scheduler (e.g. `waitUntil` or `after`); defaults to `queueMicrotask`. */
  schedule?: (task: () => Promise<void>) => void
}

export interface UsageMeterDispatchInput extends Omit<EmitMeterEventInput, 'customerId'> {
  customerId: string | null | undefined
}

export interface CreditGrantDispatchInput extends Omit<CreateCreditGrantInput, 'customerId'> {
  customerId: string | null | undefined
}

export interface VoidCreditGrantDispatchInput {
  grantId: string
  reason: string
}

export interface BillingMeterFacade {
  recordUsageMeter(input: UsageMeterDispatchInput): Promise<BillingMeterResult<StripeMeterEvent>>
  recordUsageMeterBackground(input: UsageMeterDispatchInput): BackgroundDispatchOutcome
  issueCreditGrant(input: CreditGrantDispatchInput): Promise<BillingMeterResult<StripeCreditGrant>>
  issueCreditGrantBackground(input: CreditGrantDispatchInput): BackgroundDispatchOutcome
  voidCreditGrant(input: VoidCreditGrantDispatchInput): Promise<BillingMeterResult<StripeCreditGrant>>
  voidCreditGrantBackground(input: VoidCreditGrantDispatchInput): BackgroundDispatchOutcome
  readCreditBalance(customerId: string | null | undefined): Promise<BillingMeterResult<StripeCreditBalanceMicroUsd>>
}

function classifyFailure(
  operation: BillingMeterOperation,
  idempotencyKey: string | null,
  error: unknown,
): BillingMeterFailure {
  if (error instanceof StripeBillingError) {
    return {
      operation,
      idempotencyKey,
      code: error.code,
      errorName: error.name,
      ...(error.status === undefined ? {} : { statusCode: error.status }),
    }
  }
  return {
    operation,
    idempotencyKey,
    code: 'stripe_request_failed',
    errorName: error instanceof Error ? error.name : 'UnknownError',
  }
}

function safeIdempotencyKey(build: () => string): string | null {
  try {
    return build()
  } catch {
    return null
  }
}

/**
 * Creates a non-blocking, failure-isolated, idempotent Stripe Billing Meters & Credit Grants facade.
 * - Deduplicates concurrent in-flight calls sharing the same deterministic idempotency key.
 * - Never throws into the main billing/settlement path; converts all errors into typed results.
 * - Supports zero-blocking background scheduling (`queueMicrotask` or host `waitUntil`).
 */
export function createBillingMeterFacade(options: BillingMeterFacadeOptions = {}): BillingMeterFacade {
  const resolveConfig = (): StripeConfig | null => {
    if (typeof options.config === 'function') return options.config()
    if (options.config !== undefined) return options.config
    return stripeConfig()
  }
  const fetchImpl = options.fetchImpl ?? fetch
  const schedule = options.schedule ?? ((task: () => Promise<void>) => {
    queueMicrotask(() => {
      void task()
    })
  })
  const inFlight = new Map<string, Promise<BillingMeterResult<unknown>>>()

  const reportError = (failure: BillingMeterFailure) => {
    if (!options.onError) return
    try {
      options.onError(failure)
    } catch {
      // Observer failures must never escape into the billing hot path.
    }
  }

  const executeIsolated = async <T>(
    operation: BillingMeterOperation,
    idempotencyKey: string | null,
    work: () => Promise<T>,
  ): Promise<BillingMeterResult<T>> => {
    const run = async (): Promise<BillingMeterResult<T>> => {
      try {
        const value = await work()
        return { status: 'sent', idempotencyKey: idempotencyKey ?? '', value }
      } catch (error) {
        const failure = classifyFailure(operation, idempotencyKey, error)
        reportError(failure)
        return {
          status: 'failed',
          idempotencyKey: failure.idempotencyKey,
          code: failure.code,
          errorName: failure.errorName,
          ...(failure.statusCode === undefined ? {} : { statusCode: failure.statusCode }),
        }
      }
    }

    if (!idempotencyKey) return run()
    const existing = inFlight.get(idempotencyKey)
    if (existing) return existing as Promise<BillingMeterResult<T>>
    const pending = run().finally(() => {
      inFlight.delete(idempotencyKey)
    })
    inFlight.set(idempotencyKey, pending)
    return pending
  }

  const scheduleBackground = <T>(
    precheckSkip: BillingMeterSkipReason | null,
    idempotencyKey: string | null,
    run: () => Promise<BillingMeterResult<T>>,
  ): BackgroundDispatchOutcome => {
    if (precheckSkip) {
      return { scheduled: false, reason: precheckSkip, idempotencyKey }
    }
    let resolveCompletion!: (result: BillingMeterResult<unknown>) => void
    const completion = new Promise<BillingMeterResult<unknown>>(resolve => {
      resolveCompletion = resolve
    })
    schedule(async () => {
      const result = await run()
      resolveCompletion(result)
    })
    return { scheduled: true, idempotencyKey: idempotencyKey ?? '', completion }
  }

  const recordUsageMeter = async (input: UsageMeterDispatchInput): Promise<BillingMeterResult<StripeMeterEvent>> => {
    const key = safeIdempotencyKey(() => meterEventIdempotencyKey(input.usageId))
    const activeConfig = resolveConfig()
    if (!activeConfig) return { status: 'skipped', reason: 'not_configured', idempotencyKey: key }
    if (!input.customerId?.trim()) return { status: 'skipped', reason: 'missing_customer', idempotencyKey: key }
    if (typeof input.value === 'number' && input.value === 0) {
      return { status: 'skipped', reason: 'zero_amount', idempotencyKey: key }
    }
    const customerId = input.customerId
    return executeIsolated('meter_events.create', key, () =>
      emitStripeMeterEvent(activeConfig, { ...input, customerId }, fetchImpl),
    )
  }

  const issueCreditGrant = async (input: CreditGrantDispatchInput): Promise<BillingMeterResult<StripeCreditGrant>> => {
    const key = safeIdempotencyKey(() => creditGrantIdempotencyKey(input.workspaceId, input.bucket, input.externalId))
    const activeConfig = resolveConfig()
    if (!activeConfig) return { status: 'skipped', reason: 'not_configured', idempotencyKey: key }
    if (!input.customerId?.trim()) return { status: 'skipped', reason: 'missing_customer', idempotencyKey: key }
    const customerId = input.customerId
    return executeIsolated('credit_grants.create', key, () =>
      createStripeCreditGrant(activeConfig, { ...input, customerId }, fetchImpl),
    )
  }

  const voidCreditGrant = async (input: VoidCreditGrantDispatchInput): Promise<BillingMeterResult<StripeCreditGrant>> => {
    const key = safeIdempotencyKey(() => voidCreditGrantIdempotencyKey(input.grantId, input.reason))
    const activeConfig = resolveConfig()
    if (!activeConfig) return { status: 'skipped', reason: 'not_configured', idempotencyKey: key }
    return executeIsolated('credit_grants.void', key, () =>
      voidStripeCreditGrant(activeConfig, input, fetchImpl),
    )
  }

  const readCreditBalance = async (
    customerId: string | null | undefined,
  ): Promise<BillingMeterResult<StripeCreditBalanceMicroUsd>> => {
    const activeConfig = resolveConfig()
    if (!activeConfig) return { status: 'skipped', reason: 'not_configured', idempotencyKey: null }
    if (!customerId?.trim()) return { status: 'skipped', reason: 'missing_customer', idempotencyKey: null }
    return executeIsolated('credit_balance_summary.retrieve', null, () =>
      readStripeCreditBalanceMicroUsd(activeConfig, customerId, fetchImpl),
    )
  }

  return {
    recordUsageMeter,
    recordUsageMeterBackground(input) {
      const key = safeIdempotencyKey(() => meterEventIdempotencyKey(input.usageId))
      const skip: BillingMeterSkipReason | null = !resolveConfig()
        ? 'not_configured'
        : !input.customerId?.trim()
          ? 'missing_customer'
          : typeof input.value === 'number' && input.value === 0
            ? 'zero_amount'
            : null
      return scheduleBackground(skip, key, () => recordUsageMeter(input))
    },
    issueCreditGrant,
    issueCreditGrantBackground(input) {
      const key = safeIdempotencyKey(() => creditGrantIdempotencyKey(input.workspaceId, input.bucket, input.externalId))
      const skip: BillingMeterSkipReason | null = !resolveConfig()
        ? 'not_configured'
        : !input.customerId?.trim()
          ? 'missing_customer'
          : null
      return scheduleBackground(skip, key, () => issueCreditGrant(input))
    },
    voidCreditGrant,
    voidCreditGrantBackground(input) {
      const key = safeIdempotencyKey(() => voidCreditGrantIdempotencyKey(input.grantId, input.reason))
      const skip: BillingMeterSkipReason | null = !resolveConfig() ? 'not_configured' : null
      return scheduleBackground(skip, key, () => voidCreditGrant(input))
    },
    readCreditBalance,
  }
}

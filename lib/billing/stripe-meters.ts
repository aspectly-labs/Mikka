import { createHash } from 'node:crypto'
import { z } from 'zod'
import { MICRO_USD_PER_POINT } from '@/lib/abuse/policy'
import { stripeGet, stripePost, StripeRequestError, type StripeConfig } from './stripe'

export type StripeBillingErrorCode =
  | 'billing_not_configured'
  | 'invalid_input'
  | 'invalid_response'
  | 'stripe_request_failed'

export class StripeBillingError extends Error {
  constructor(
    readonly code: StripeBillingErrorCode,
    message: string,
    options?: { cause?: unknown; status?: number },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'StripeBillingError'
    this.status = options?.status
  }
  readonly status?: number
}

const stripeCustomerIdSchema = z.string().regex(/^cus_[A-Za-z0-9]+$/, 'invalid Stripe customer id')
const stripeGrantIdSchema = z.string().regex(/^credgr_[A-Za-z0-9_]+$/, 'invalid Stripe credit grant id')
const meterEventNameSchema = z.string().min(1).max(100).regex(/^[a-z0-9_.-]+$/, 'invalid meter event name')
const nonEmptyIdSchema = z.string().trim().min(1).max(200)
const currencySchema = z.string().regex(/^[a-z]{3}$/, 'invalid ISO currency code')
const usdCurrencySchema = z.literal('usd')

const emitMeterEventInputSchema = z.strictObject({
  usageId: nonEmptyIdSchema,
  customerId: stripeCustomerIdSchema,
  eventName: meterEventNameSchema,
  /** Non-negative integer quantity reported to the meter (e.g. micro-USD or unit count). */
  value: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  occurredAt: z.date().optional(),
})

const createCreditGrantInputSchema = z.strictObject({
  workspaceId: z.uuid(),
  customerId: stripeCustomerIdSchema,
  bucket: z.enum(['plan', 'purchased', 'promotional']),
  externalId: nonEmptyIdSchema,
  name: z.string().trim().min(1).max(100),
  /** Positive integer amount in USD cents (= Mikka points). */
  amountCents: z.number().int().positive().max(100_000_000),
  currency: usdCurrencySchema.default('usd'),
  effectiveAt: z.date().optional(),
  expiresAt: z.date().optional(),
  priority: z.number().int().min(0).max(100).optional(),
}).refine(
  input => !input.effectiveAt || !input.expiresAt || input.expiresAt.getTime() > input.effectiveAt.getTime(),
  { message: 'expiresAt must be after effectiveAt' },
)

const voidCreditGrantInputSchema = z.strictObject({
  grantId: stripeGrantIdSchema,
  reason: nonEmptyIdSchema,
})

const stripeMeterEventResponseSchema = z.object({
  object: z.literal('billing.meter_event'),
  identifier: z.string().min(1),
  event_name: z.string().min(1),
  timestamp: z.number().int().nonnegative(),
  payload: z.record(z.string(), z.string()),
  livemode: z.boolean(),
})

const stripeMonetaryAmountSchema = z.object({
  type: z.literal('monetary'),
  monetary: z.object({
    currency: currencySchema,
    value: z.number().int().nonnegative(),
  }),
})

const stripeCreditGrantResponseSchema = z.object({
  id: stripeGrantIdSchema,
  object: z.literal('billing.credit_grant'),
  customer: stripeCustomerIdSchema,
  category: z.enum(['paid', 'promotional']),
  amount: stripeMonetaryAmountSchema,
  effective_at: z.number().int().nullable().optional(),
  expires_at: z.number().int().nullable().optional(),
  voided_at: z.number().int().nullable().optional(),
  priority: z.number().int().nullable().optional(),
  metadata: z.record(z.string(), z.string()).optional(),
})

const stripeCreditBalanceSummaryResponseSchema = z.object({
  object: z.literal('billing.credit_balance_summary'),
  customer: stripeCustomerIdSchema,
  balances: z.array(z.object({
    available_balance: stripeMonetaryAmountSchema,
    ledger_balance: stripeMonetaryAmountSchema,
  })),
})

export type EmitMeterEventInput = z.input<typeof emitMeterEventInputSchema>
export type StripeMeterEvent = z.infer<typeof stripeMeterEventResponseSchema>
export type CreateCreditGrantInput = z.input<typeof createCreditGrantInputSchema>
export type StripeCreditGrant = z.infer<typeof stripeCreditGrantResponseSchema>
export type StripeCreditBalanceSummary = z.infer<typeof stripeCreditBalanceSummaryResponseSchema>

export interface StripeCreditBalanceMicroUsd {
  customerId: string
  currency: string
  availableMicroUsd: number
  ledgerMicroUsd: number
}

function stableDigest(parts: readonly string[]): string {
  return createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 32)
}

/** Deterministic Stripe meter event identifier & Idempotency-Key for a settled usage receipt. */
export function meterEventIdempotencyKey(usageId: string): string {
  const normalized = nonEmptyIdSchema.parse(usageId)
  return `mikka_meter_${stableDigest(['meter_event', normalized])}`
}

/** Deterministic Idempotency-Key for issuing a Stripe Billing Credit Grant. */
export function creditGrantIdempotencyKey(
  workspaceId: string,
  bucket: 'plan' | 'purchased' | 'promotional',
  externalId: string,
): string {
  const ws = z.uuid().parse(workspaceId)
  const ext = nonEmptyIdSchema.parse(externalId)
  return `mikka_grant_${stableDigest(['credit_grant', ws, bucket, ext])}`
}

/** Deterministic Idempotency-Key for voiding a Stripe Billing Credit Grant. */
export function voidCreditGrantIdempotencyKey(grantId: string, reason: string): string {
  const id = stripeGrantIdSchema.parse(grantId)
  const normalizedReason = nonEmptyIdSchema.parse(reason)
  return `mikka_void_${stableDigest(['void_credit_grant', id, normalizedReason])}`
}

function requireConfig(config: StripeConfig | null | undefined): StripeConfig {
  if (!config?.secretKey?.trim()) {
    throw new StripeBillingError('billing_not_configured', 'Stripe billing configuration is required')
  }
  return config
}

function parseInput<T>(schema: z.ZodType<T>, raw: unknown, label: string): T {
  const parsed = schema.safeParse(raw)
  if (!parsed.success) {
    throw new StripeBillingError('invalid_input', `Invalid ${label}`, { cause: parsed.error })
  }
  return parsed.data
}

function parseResponse<T>(schema: z.ZodType<T>, raw: unknown, label: string): T {
  const parsed = schema.safeParse(raw)
  if (!parsed.success) {
    throw new StripeBillingError('invalid_response', `Unexpected Stripe ${label} response`, { cause: parsed.error })
  }
  return parsed.data
}

async function runStripeRequest<T>(operation: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (error) {
    if (error instanceof StripeBillingError) throw error
    if (error instanceof StripeRequestError) {
      throw new StripeBillingError(
        'stripe_request_failed',
        `Stripe ${operation} failed (${error.status})`,
        { cause: error, status: error.status },
      )
    }
    throw new StripeBillingError('stripe_request_failed', `Stripe ${operation} transport error`, { cause: error })
  }
}

function toUnixSeconds(date: Date): number {
  const ms = date.getTime()
  if (!Number.isFinite(ms) || ms < 0) {
    throw new StripeBillingError('invalid_input', 'Invalid timestamp')
  }
  return Math.floor(ms / 1000)
}

/**
 * Emits an idempotent Stripe Billing Meter Event (`POST /v1/billing/meter_events`).
 * Uses the deterministic receipt-derived key as both Stripe's `identifier` and `Idempotency-Key`.
 */
export async function emitStripeMeterEvent(
  config: StripeConfig | null | undefined,
  rawInput: EmitMeterEventInput,
  fetchImpl: typeof fetch = fetch,
): Promise<StripeMeterEvent> {
  const activeConfig = requireConfig(config)
  const input = parseInput(emitMeterEventInputSchema, rawInput, 'meter event input')
  const identifier = meterEventIdempotencyKey(input.usageId)
  const params: Record<string, unknown> = {
    event_name: input.eventName,
    identifier,
    payload: {
      stripe_customer_id: input.customerId,
      value: String(input.value),
    },
    ...(input.occurredAt ? { timestamp: toUnixSeconds(input.occurredAt) } : {}),
  }
  const response = await runStripeRequest('meter_events.create', () =>
    stripePost<unknown>(activeConfig, 'billing/meter_events', params, fetchImpl, identifier),
  )
  return parseResponse(stripeMeterEventResponseSchema, response, 'meter event')
}

/**
 * Issues an idempotent Stripe Billing Credit Grant (`POST /v1/billing/credit_grants`)
 * scoped to metered prices, preserving Mikka bucket/external provenance in metadata.
 */
export async function createStripeCreditGrant(
  config: StripeConfig | null | undefined,
  rawInput: CreateCreditGrantInput,
  fetchImpl: typeof fetch = fetch,
): Promise<StripeCreditGrant> {
  const activeConfig = requireConfig(config)
  const input = parseInput(createCreditGrantInputSchema, rawInput, 'credit grant input')
  const idempotencyKey = creditGrantIdempotencyKey(input.workspaceId, input.bucket, input.externalId)
  const category = input.bucket === 'promotional' ? 'promotional' : 'paid'
  const params: Record<string, unknown> = {
    customer: input.customerId,
    name: input.name,
    category,
    amount: {
      type: 'monetary',
      monetary: {
        currency: input.currency,
        value: input.amountCents,
      },
    },
    applicability_config: {
      scope: {
        price_type: 'metered',
      },
    },
    ...(input.effectiveAt ? { effective_at: toUnixSeconds(input.effectiveAt) } : {}),
    ...(input.expiresAt ? { expires_at: toUnixSeconds(input.expiresAt) } : {}),
    ...(input.priority === undefined ? {} : { priority: input.priority }),
    metadata: {
      mikka_workspace_id: input.workspaceId,
      mikka_bucket: input.bucket,
      mikka_external_id: input.externalId,
    },
  }
  const response = await runStripeRequest('credit_grants.create', () =>
    stripePost<unknown>(activeConfig, 'billing/credit_grants', params, fetchImpl, idempotencyKey),
  )
  return parseResponse(stripeCreditGrantResponseSchema, response, 'credit grant')
}

/**
 * Voids an existing Stripe Billing Credit Grant (`POST /v1/billing/credit_grants/:id/void`)
 * idempotently (e.g., on subscription refund or chargeback).
 */
export async function voidStripeCreditGrant(
  config: StripeConfig | null | undefined,
  rawInput: z.input<typeof voidCreditGrantInputSchema>,
  fetchImpl: typeof fetch = fetch,
): Promise<StripeCreditGrant> {
  const activeConfig = requireConfig(config)
  const input = parseInput(voidCreditGrantInputSchema, rawInput, 'void credit grant input')
  const idempotencyKey = voidCreditGrantIdempotencyKey(input.grantId, input.reason)
  const response = await runStripeRequest('credit_grants.void', () =>
    stripePost<unknown>(activeConfig, `billing/credit_grants/${input.grantId}/void`, {}, fetchImpl, idempotencyKey),
  )
  return parseResponse(stripeCreditGrantResponseSchema, response, 'credit grant')
}

/** Maps a validated Stripe Credit Balance Summary into Mikka's micro-USD scale (fail-closed, USD only). */
export function mapStripeCreditBalanceToMicroUsd(
  rawSummary: unknown,
  currency: 'usd' = 'usd',
): StripeCreditBalanceMicroUsd {
  const targetCurrency = parseInput(usdCurrencySchema, currency, 'currency')
  const summary = parseResponse(stripeCreditBalanceSummaryResponseSchema, rawSummary, 'credit balance summary')
  let availableCents = 0
  let ledgerCents = 0
  for (const entry of summary.balances) {
    if (entry.available_balance.monetary.currency === targetCurrency) {
      availableCents += entry.available_balance.monetary.value
    }
    if (entry.ledger_balance.monetary.currency === targetCurrency) {
      ledgerCents += entry.ledger_balance.monetary.value
    }
  }
  return {
    customerId: summary.customer,
    currency: targetCurrency,
    availableMicroUsd: availableCents * MICRO_USD_PER_POINT,
    ledgerMicroUsd: ledgerCents * MICRO_USD_PER_POINT,
  }
}

/**
 * Reads a customer's metered credit balance summary from Stripe
 * (`GET /v1/billing/credit_balance_summary`) and converts it to Mikka micro-USD.
 */
export async function readStripeCreditBalanceMicroUsd(
  config: StripeConfig | null | undefined,
  customerId: string,
  fetchImpl: typeof fetch = fetch,
  currency: 'usd' = 'usd',
): Promise<StripeCreditBalanceMicroUsd> {
  const activeConfig = requireConfig(config)
  const validCustomerId = parseInput(stripeCustomerIdSchema, customerId, 'customerId')
  const query = new URLSearchParams({
    customer: validCustomerId,
    'filter[type]': 'applicability_scope',
    'filter[applicability_scope][price_type]': 'metered',
  })
  const response = await runStripeRequest('credit_balance_summary.retrieve', () =>
    stripeGet<unknown>(activeConfig, `billing/credit_balance_summary?${query.toString()}`, fetchImpl),
  )
  return mapStripeCreditBalanceToMicroUsd(response, currency)
}

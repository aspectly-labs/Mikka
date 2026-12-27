import { createHash } from 'node:crypto'
import { z } from 'zod'
import { stripePost, StripeRequestError, type StripeConfig } from './stripe'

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
const meterEventNameSchema = z.string().min(1).max(100).regex(/^[a-z0-9_.-]+$/, 'invalid meter event name')
const nonEmptyIdSchema = z.string().trim().min(1).max(200)

const emitMeterEventInputSchema = z.strictObject({
  usageId: nonEmptyIdSchema,
  customerId: stripeCustomerIdSchema,
  eventName: meterEventNameSchema,
  /** Non-negative integer quantity reported to the meter (e.g. micro-USD or unit count). */
  value: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  occurredAt: z.date().optional(),
})

const stripeMeterEventResponseSchema = z.object({
  object: z.literal('billing.meter_event'),
  identifier: z.string().min(1),
  event_name: z.string().min(1),
  timestamp: z.number().int().nonnegative(),
  payload: z.record(z.string(), z.string()),
  livemode: z.boolean(),
})

export type EmitMeterEventInput = z.input<typeof emitMeterEventInputSchema>
export type StripeMeterEvent = z.infer<typeof stripeMeterEventResponseSchema>

function stableDigest(parts: readonly string[]): string {
  return createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 32)
}

/** Deterministic Stripe meter event identifier & Idempotency-Key for a settled usage receipt. */
function meterEventIdempotencyKey(usageId: string): string {
  const normalized = nonEmptyIdSchema.parse(usageId)
  return `mikka_meter_${stableDigest(['meter_event', normalized])}`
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

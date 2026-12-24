import 'server-only'
import { z } from 'zod'
import { stripeGet, type StripeConfig } from './stripe'
import { nativePointsPurchaseMetadataSchema, nativePointsSessionId } from './native-points-checkout-contract'

const stripeId = (prefix: 'cus' | 'pi' | 'price' | 'prod') => z.string().regex(new RegExp('^' + prefix + '_[A-Za-z0-9_]+$'))
const expandableId = (id: z.ZodString) => z.union([id, z.object({ id })]).transform(value => typeof value === 'string' ? value : value.id)
// Same numeric storage domain as workspace_credit_grants.amountCents/points.
const nonnegative = z.number().int().min(0).max(2_147_483_647)
const positive = nonnegative.min(1)
const currency = z.literal('usd')
const completed = 'checkout.session.completed'
const asyncPaid = 'checkout.session.async_payment_succeeded'
const eventSchema = z.object({ type: z.enum([completed, asyncPaid]), livemode: z.boolean(),
  data: z.object({ object: z.object({ object: z.literal('checkout.session'), id: nativePointsSessionId }) }) })

const committedOrder = z.object({
  orderId: z.uuid(), workspaceId: z.uuid(), sessionId: nativePointsSessionId,
  customerId: stripeId('cus'), priceId: stripeId('price'), productId: stripeId('prod'),
  providerLiveMode: z.boolean(), providerAccountId: z.string().regex(/^acct_[A-Za-z0-9_]+$/), netAmountCents: positive, grantedPoints: positive, currency, quantity: z.literal(1),
})

/** Private readonly snapshot resolved by an existing signed-webhook caller, never a client DTO. */
export type NativePointsOrder = Readonly<z.infer<typeof committedOrder>>
/** Known native only. Calling code must not catch failures and fall through to historical settlement. */
export type NativePointsBinding = Readonly<{ kind: 'pending' } | { kind: 'bound'; order: NativePointsOrder }>

const sessionSchema = z.object({
  id: nativePointsSessionId, object: z.literal('checkout.session'), mode: z.literal('payment'),
  status: z.enum(['open', 'complete', 'expired']), payment_status: z.enum(['paid', 'unpaid', 'no_payment_required']),
  livemode: z.boolean(), customer: expandableId(stripeId('cus')), client_reference_id: z.uuid(),
  payment_intent: expandableId(stripeId('pi')).nullish(), currency,
  metadata: nativePointsPurchaseMetadataSchema,
})
const price = z.object({
  id: stripeId('price'), object: z.literal('price'), product: expandableId(stripeId('prod')),
  unit_amount: positive, unit_amount_decimal: z.string().regex(/^[1-9][0-9]*(?:\.0+)?$/).nullish(),
  type: z.literal('one_time'), billing_scheme: z.literal('per_unit'), currency, livemode: z.boolean(),
  tax_behavior: z.enum(['exclusive', 'unspecified']).nullable(),
  custom_unit_amount: z.null(), recurring: z.null(), transform_quantity: z.null(),
})
const singleLine = z.object({
  object: z.literal('item'), quantity: z.literal(1), currency,
  amount_subtotal: positive, amount_total: positive, amount_tax: nonnegative, amount_discount: z.literal(0),
  price,
})
const paidReceiptSchema = z.object({
  amount_subtotal: positive, amount_total: positive,
  total_details: z.object({ amount_tax: nonnegative, amount_discount: z.literal(0), amount_shipping: z.literal(0) }),
  // An expanded first page suffices only when complete, and when exactly one line was bought.
  line_items: z.object({ object: z.literal('list'), has_more: z.literal(false), data: z.tuple([singleLine]) }),
})

type NativeVerificationFailure =
  | 'points_topup_native_binding_pending'
  | 'points_topup_native_state_pending'
  | 'points_topup_native_receipt_invalid'
class NativePointsVerificationError extends Error {
  constructor(readonly code: NativeVerificationFailure, cause?: unknown) {
    super(code, { cause })
    this.name = 'NativePointsVerificationError'
  }
}
const invalid = (cause?: unknown) => new NativePointsVerificationError('points_topup_native_receipt_invalid', cause)
const pending = () => new NativePointsVerificationError('points_topup_native_state_pending')
function validated<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input)
  if (!result.success) throw invalid(result.error)
  return result.data
}

/**
 * Detached pure-reading candidate to be called only after the existing raw-body signature gate.
 * Get an exact canonical receipt via the existing Stripe client. Only the already bound order
 * authorizes any points and Workspace; Stripe's canonical receipt proves what was paid.
 * No routing policy, current catalog, metadata amounts, database writes or legacy fallback here.
 */
export async function verifyNativePointsFulfillment(
  signedEvent: unknown, binding: NativePointsBinding, config: StripeConfig, fetchImpl?: typeof fetch,
) {
  if (binding.kind !== 'bound') throw new NativePointsVerificationError('points_topup_native_binding_pending')
  const order = validated(committedOrder, binding.order)
  const event = validated(eventSchema, signedEvent)
  if (event.data.object.id !== order.sessionId || event.livemode !== order.providerLiveMode) throw invalid()

  const query = new URLSearchParams([['expand[]', 'line_items']])
  const raw = await stripeGet<unknown>(config, 'checkout/sessions/' + encodeURIComponent(order.sessionId) + '?' + query, fetchImpl)
  const session = validated(sessionSchema, raw)
  if (session.id !== order.sessionId || session.customer !== order.customerId || session.client_reference_id !== order.workspaceId
    || session.currency !== order.currency || session.livemode !== order.providerLiveMode
    || session.status === 'expired' || session.payment_status === 'no_payment_required') throw invalid()
  // The provider's copy correlates the canonical receipt with the server's
  // immutable request. The server snapshot supplies the charge terms/credits.
  const correlation = session.metadata
  if (correlation.checkoutRequestId !== order.orderId || correlation.workspaceId !== order.workspaceId
    || correlation.productId !== order.productId || correlation.providerAccountId !== order.providerAccountId
    || correlation.providerLivemode !== String(order.providerLiveMode) || correlation.currency !== order.currency
    || Number(correlation.netAmountCents) !== order.netAmountCents || Number(correlation.points) !== order.grantedPoints) throw invalid()
  if (session.status !== 'complete') throw pending()
  if (session.payment_status === 'unpaid') {
    if (event.type === asyncPaid) throw pending()
    return { kind: 'awaiting_payment' } as const
  }
  if (!session.payment_intent) throw pending()

  const receipt = validated(paidReceiptSchema, raw)
  const [line] = receipt.line_items.data
  const canonical = line.price
  const tax = receipt.total_details.amount_tax
  const gross = order.netAmountCents + tax
  if (canonical.id !== order.priceId || canonical.product !== order.productId || canonical.currency !== order.currency
    || canonical.livemode !== order.providerLiveMode || canonical.unit_amount !== order.netAmountCents
    || (canonical.unit_amount_decimal != null && Number(canonical.unit_amount_decimal) !== order.netAmountCents)
    || line.quantity !== order.quantity || line.currency !== order.currency || line.amount_subtotal !== order.netAmountCents
    || receipt.amount_subtotal !== order.netAmountCents || line.amount_tax !== tax
    || line.amount_total !== gross || receipt.amount_total !== gross) throw invalid()

  return { kind: 'paid', grant: {
    externalId: order.sessionId, stripePaymentIntentId: session.payment_intent, workspaceId: order.workspaceId,
    points: order.grantedPoints, amountCents: receipt.amount_total, currency: order.currency,
  } } as const
}

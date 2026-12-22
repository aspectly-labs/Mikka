import 'server-only'
import { randomUUID } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { db } from '@/lib/db'
import { workspaceCreditGrants } from '@/lib/db/schema'
import { POINTS_PURCHASE_AMOUNTS, purchasedGrantExpiresAt } from './points'
import { stripeConfig, stripeGet } from './stripe'
import { NATIVE_POINTS_PURCHASE_PURPOSE } from './native-points-checkout-contract'
import { closeNativePointsRequest, resolveNativePointsPayment } from './native-points-fulfillment'
import { hostedBillingChanged } from '@/lib/live/billing'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
export interface PointsWebhookOptions {
  env?: Readonly<Record<string, string | undefined>>
  fetchImpl?: typeof fetch
}
const stripeId = z.string().regex(/^[a-z]+_[A-Za-z0-9_]+$/)
const metadata = z.object({ workspaceId: z.uuid(), points: z.string().regex(/^\d+$/), purpose: z.literal('points_purchase') })
const chargeDetails = z.object({
  receipt_url: z.url().nullish(),
  balance_transaction: z.union([z.string(), z.object({ fee: z.number().int().nonnegative(), currency: z.string() })]).nullish(),
}).loose()
const refund = z.object({ id: stripeId, amount: z.number().int().positive(), currency: z.literal('usd'), status: z.string() })
const refundList = z.object({ data: z.array(refund), has_more: z.boolean() })

const isPointsPurchasePurpose = (value: unknown) => value === 'points_purchase' || value === NATIVE_POINTS_PURCHASE_PURPOSE
type ProviderGet = <T>(path: string) => Promise<T>

async function purchaseReceiptDetails(paymentIntentId: string, get: ProviderGet) {
  const payment = z.object({ latest_charge: chargeDetails.nullable() }).parse(
    await get('payment_intents/' + paymentIntentId + '?expand%5B%5D=latest_charge.balance_transaction'),
  )
  const charge = payment.latest_charge
  const fee = charge?.balance_transaction
  return { receiptUrl: charge?.receipt_url ?? null, stripeFeeCents: typeof fee === 'object' && fee?.currency === 'usd' ? fee.fee : null }
}

type NativePaidPoints = Extract<Awaited<ReturnType<typeof resolveNativePointsPayment>>, { kind: 'paid' }>
async function grantVerifiedNativePoints(tx: Transaction, receipt: NativePaidPoints, get: ProviderGet) {
  const { grant, requestId } = receipt
  const grantFields = {
    workspaceId: workspaceCreditGrants.workspaceId, bucket: workspaceCreditGrants.bucket, reason: workspaceCreditGrants.reason,
    stripePaymentIntentId: workspaceCreditGrants.stripePaymentIntentId, points: workspaceCreditGrants.points,
    amountCents: workspaceCreditGrants.amountCents, currency: workspaceCreditGrants.currency,
  }
  const readExisting = async () => (await tx.select(grantFields).from(workspaceCreditGrants)
    .where(eq(workspaceCreditGrants.externalId, grant.externalId)).limit(1))[0]
  const verifyExisting = (row: Awaited<ReturnType<typeof readExisting>> | undefined) => {
    if (!row || row.workspaceId !== grant.workspaceId || row.bucket !== 'purchased' || row.reason !== 'purchase'
      || row.stripePaymentIntentId !== grant.stripePaymentIntentId || row.points !== grant.points
      || row.amountCents !== grant.amountCents || row.currency !== grant.currency) throw new Error('billing_native_points_grant_scope_mismatch')
  }

  const intentPurchases = await tx.select({ externalId: workspaceCreditGrants.externalId }).from(workspaceCreditGrants)
    .where(and(eq(workspaceCreditGrants.stripePaymentIntentId, grant.stripePaymentIntentId), eq(workspaceCreditGrants.reason, 'purchase'))).limit(2)
  if (intentPurchases.some(row => row.externalId !== grant.externalId)) {
    throw new Error('billing_native_points_grant_scope_mismatch')
  }
  const existing = await readExisting()
  let newGrant = false
  if (existing) verifyExisting(existing)
  else {
    const details = await purchaseReceiptDetails(grant.stripePaymentIntentId, get)
      .catch(error => { throw new Error('billing_native_points_receipt_enrichment_unavailable', { cause: error }) })
    const grantedAt = new Date()
    const [created] = await tx.insert(workspaceCreditGrants).values({
      id: randomUUID(), ...grant, ...details, bucket: 'purchased', reason: 'purchase',
      createdAt: grantedAt, expiresAt: purchasedGrantExpiresAt(grantedAt),
    }).onConflictDoNothing({ target: workspaceCreditGrants.externalId }).returning({ id: workspaceCreditGrants.id })
    if (created) newGrant = true
    else verifyExisting(await readExisting())
  }
  await closeNativePointsRequest(tx, requestId, grant.workspaceId, grant.externalId)
  if (newGrant) await hostedBillingChanged(tx, grant.workspaceId)
}

/** Called inside the event transaction, after raw-body signature verification. */
export async function applyPointsEvent(tx: Transaction, type: string, object: Record<string, unknown>, options: PointsWebhookOptions, signedEvent?: unknown): Promise<void> {
  const get = async <T>(path: string): Promise<T> => {
    const config = stripeConfig(options.env)
    if (!config) throw new Error('Stripe is unavailable for webhook enrichment')
    return stripeGet<T>(config, path, options.fetchImpl)
  }
  if (type === 'checkout.session.completed' || type === 'checkout.session.async_payment_succeeded') {
    const native = await resolveNativePointsPayment(tx, object, signedEvent, options)
    if (native.kind === 'paid') {
      await grantVerifiedNativePoints(tx, native, get)
      return
    }
    if (native.kind !== 'unrelated') return
    if (object.mode !== 'payment' || object.payment_status !== 'paid') return
    if ((object.metadata as Record<string, unknown> | undefined)?.purpose !== 'points_purchase') return
    const session = z.object({ id: stripeId, payment_intent: stripeId, amount_total: z.number().int().positive(),
      amount_subtotal: z.number().int().nonnegative().optional(), total_details: z.object({ amount_tax: z.number().int().nonnegative(),
        amount_discount: z.number().int().nonnegative(), amount_shipping: z.number().int().nonnegative() }).optional(),
      currency: z.literal('usd'), metadata }).parse(object)
    const points = Number(session.metadata.points)
    // Managed Payments can add tax. Credit the server-priced product, retain the
    // actual taxed receipt, and never mistake tax for extra purchased points.
    const subtotal = session.amount_subtotal ?? session.amount_total, tax = session.total_details?.amount_tax ?? 0
    if (!POINTS_PURCHASE_AMOUNTS.some(amount => amount * 100 === points) || subtotal !== points
      || (session.total_details?.amount_discount ?? 0) !== 0 || (session.total_details?.amount_shipping ?? 0) !== 0
      || ![subtotal, subtotal + tax].includes(session.amount_total)) throw new Error('Invalid points purchase amount')
    const [existing] = await tx.select({ id: workspaceCreditGrants.id }).from(workspaceCreditGrants).where(eq(workspaceCreditGrants.externalId, session.id)).limit(1)
    if (existing) return
    const details = await purchaseReceiptDetails(session.payment_intent, get)
    const grantedAt = new Date()
    await tx.insert(workspaceCreditGrants).values({
      id: randomUUID(), workspaceId: session.metadata.workspaceId, bucket: 'purchased', points, reason: 'purchase', externalId: session.id,
      stripePaymentIntentId: session.payment_intent, amountCents: session.amount_total, currency: session.currency,
      ...details, createdAt: grantedAt, expiresAt: purchasedGrantExpiresAt(grantedAt),
    }).onConflictDoNothing({ target: workspaceCreditGrants.externalId })
    // The refused turn waiting on these points reads its balance again after COMMIT (#1212).
    await hostedBillingChanged(tx, session.metadata.workspaceId)
    return
  }
  if (!object.payment_intent) return
  if (type === 'refund.updated') {
    if (object.status !== 'succeeded') return
    const item = refund.extend({ charge: stripeId, payment_intent: stripeId }).parse(object)
    object = { id: item.charge, payment_intent: item.payment_intent, currency: item.currency, refunds: { data: [item], has_more: false } }
  } else if (type !== 'charge.refunded') return
  const charge = z.object({ id: stripeId, payment_intent: stripeId, currency: z.string(), refunds: refundList.optional(), metadata: z.record(z.string(), z.string()).optional() }).parse(object)
  const [purchase] = await tx.select().from(workspaceCreditGrants).where(and(eq(workspaceCreditGrants.stripePaymentIntentId, charge.payment_intent), eq(workspaceCreditGrants.reason, 'purchase'))).limit(1).for('update')
  if (!purchase) {
    const details = isPointsPurchasePurpose(charge.metadata?.purpose) ? charge : z.object({ metadata: z.record(z.string(), z.string()) }).parse(await get(`payment_intents/${charge.payment_intent}`))
    if (isPointsPurchasePurpose(details.metadata?.purpose)) throw new Error('Points purchase has not arrived; retry refund')
    return
  }
  if (charge.currency !== 'usd') throw new Error('Unexpected points refund currency')
  let page = charge.refunds ?? refundList.parse(await get(`refunds?charge=${charge.id}&limit=100`))
  const cursors = new Set<string>()
  // Incomplete provider traversal must release the purchase lock via rollback.
  for (let pageNumber = 1; ; pageNumber++) {
    for (const snapshot of page.data) {
      const item = snapshot.status === 'pending' || snapshot.status === 'requires_action' ? refund.parse(await get(`refunds/${snapshot.id}`)) : snapshot
      if (item.status === 'failed' || item.status === 'canceled') continue
      if (item.status !== 'succeeded') throw new Error('Points refund is pending; retry refund')
      const [existing] = await tx.select({ id: workspaceCreditGrants.id }).from(workspaceCreditGrants).where(eq(workspaceCreditGrants.externalId, item.id)).limit(1)
      if (existing) continue
      const [refunded] = await tx.select({ points: sql<number>`coalesce(-sum(${workspaceCreditGrants.points}), 0)::int`,
        cents: sql<number>`coalesce(-sum(coalesce(${workspaceCreditGrants.amountCents},${workspaceCreditGrants.points})), 0)::int` }).from(workspaceCreditGrants).where(and(eq(workspaceCreditGrants.stripePaymentIntentId, charge.payment_intent), eq(workspaceCreditGrants.reason, 'refund')))
      const paidCents = purchase.amountCents ?? purchase.points, refundedCents = (refunded?.cents ?? 0) + item.amount
      if (paidCents <= 0 || refundedCents > paidCents) throw new Error('Refund exceeds purchased points')
      const debit = Number(BigInt(purchase.points) * BigInt(refundedCents) / BigInt(paidCents)) - (refunded?.points ?? 0)
      if (debit < 0) throw new Error('Points refund reconciliation regressed')
      await tx.insert(workspaceCreditGrants).values({
        id: randomUUID(), workspaceId: purchase.workspaceId, bucket: 'purchased', points: -debit, reason: 'refund', externalId: item.id, parentGrantId: purchase.id,
        stripePaymentIntentId: charge.payment_intent, amountCents: -item.amount, currency: item.currency, receiptUrl: purchase.receiptUrl,
        expiresAt: purchase.expiresAt,
      }).onConflictDoNothing({ target: workspaceCreditGrants.externalId })
      await hostedBillingChanged(tx, purchase.workspaceId)
    }
    if (!page.has_more) break
    const cursor = page.data.at(-1)?.id
    if (!cursor) throw new Error('Stripe refund pagination is empty')
    if (cursors.has(cursor) || pageNumber >= 20) throw new Error('billing_refund_pagination_incomplete')
    cursors.add(cursor)
    page = refundList.parse(await get(`refunds?charge=${charge.id}&limit=100&starting_after=${cursor}`))
  }
}

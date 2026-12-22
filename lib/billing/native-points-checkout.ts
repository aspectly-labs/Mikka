import 'server-only'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import { authTrustedOrigins, resolveAppOrigin } from '@/lib/auth-config'
import { withBasePath } from '@/lib/base-path'
import { db } from '@/lib/db'
import { billingCheckoutRequests, workspaceBilling, workspaceCreditGrants } from '@/lib/db/schema'
import { runtimeEnv, type EnvMap } from '@/lib/env/server'
import type { EnterprisePrincipal } from '@/lib/enterprise/principal'
import { WorkspaceError } from '@/lib/workspace-access'
import { withBillingAuthority } from './authority'
import { ensureBillingCustomer } from './customer'
import {
  NATIVE_POINTS_PURCHASE_PURPOSE, nativePointsCustomerId, nativePointsPriceId, nativePointsPurchaseMetadataSchema,
  nativePointsSessionId, readNativePointsProviderAccount, verifiedNativePointsPriceSchema, type VerifiedNativePointsPrice,
} from './native-points-checkout-contract'
import { stripeConfig, stripeGet, stripePost, StripeRequestError, type StripeConfig } from './stripe'
import type { BillingTopUpCheckoutStatus } from './top-up-checkout-client'

type Receipt = typeof billingCheckoutRequests.$inferSelect
type DBReader = Pick<typeof db, 'select'>
type PriceResolver = (config: StripeConfig, expectedPriceId: string, fetchImpl: typeof fetch) => Promise<VerifiedNativePointsPrice | null>
type StartOptions = { resolvePrice: PriceResolver; env?: EnvMap; fetchImpl?: typeof fetch; clock?: () => number }
const selection = z.strictObject({ requestId: z.uuid().transform(id => id.toLowerCase()), priceId: nativePointsPriceId })
const statusSelection = z.strictObject({ requestId: selection.shape.requestId, expectedActorId: z.string().min(1) })
const checkoutLifetimeSeconds = 2 * 60 * 60
const minPostRunwaySeconds = 31 * 60
const recoverySkewSeconds = 60
const pending = (cause?: unknown) => new WorkspaceError('billingCheckoutPending', cause === undefined ? undefined : { cause })
const changed = () => new WorkspaceError('billingPolicyChanged')

const paramsSchema = z.strictObject({
  mode: z.literal('payment'), managed_payments: z.strictObject({ enabled: z.literal(true) }),
  customer: nativePointsCustomerId, client_reference_id: z.uuid(), expires_at: z.number().int().positive(),
  line_items: z.tuple([z.strictObject({ price: nativePointsPriceId, quantity: z.literal(1) })]),
  metadata: nativePointsPurchaseMetadataSchema,
  payment_intent_data: z.strictObject({ metadata: nativePointsPurchaseMetadataSchema }),
  success_url: z.url(), cancel_url: z.url(),
})
const postResponse = z.object({ id: nativePointsSessionId })
const sessionSchema = z.object({
  id: nativePointsSessionId, status: z.enum(['open', 'complete', 'expired']),
  mode: z.literal('payment'), customer: nativePointsCustomerId,
  client_reference_id: z.uuid(), livemode: z.boolean(), currency: z.literal('usd'),
  expires_at: z.number().int().positive(), created: z.number().int().positive(),
  amount_subtotal: z.number().int().positive(), url: z.url().nullable(),
  metadata: z.record(z.string(), z.string()),
})
const sessionPaymentSchema = z.object({
  object: z.literal('checkout.session'), payment_status: z.enum(['paid', 'unpaid', 'no_payment_required']),
})
const linesSchema = z.object({ has_more: z.literal(false), data: z.tuple([z.object({
  quantity: z.literal(1), currency: z.literal('usd'), amount_subtotal: z.number().int().positive(),
  price: z.object({ id: nativePointsPriceId, product: z.string() }),
})]) })
const listSchema = z.object({
  has_more: z.boolean(),
  data: z.array(z.object({ id: nativePointsSessionId, metadata: z.record(z.string(), z.string()).nullish() })).max(100),
})

const scope = (requestId: string, workspaceId: string) => and(eq(billingCheckoutRequests.id, requestId), eq(billingCheckoutRequests.workspaceId, workspaceId))
async function findReceipt(executor: DBReader, requestId: string, workspaceId: string): Promise<Receipt | undefined> {
  return (await executor.select().from(billingCheckoutRequests).where(scope(requestId, workspaceId)).limit(1))[0]
}

function readFrozen(receipt: Receipt, actorId: string, priceId: string) {
  if (receipt.actorId !== actorId || receipt.priceId !== priceId) throw changed()
  const parsed = paramsSchema.safeParse(receipt.params)
  if (!parsed.success) throw changed()
  const form = parsed.data
  const issued = Math.floor(receipt.createdAt.getTime() / 1000)
  const expiry = receipt.expiresAt.getTime() / 1000
  if (expiry !== issued + checkoutLifetimeSeconds || form.expires_at !== expiry || form.customer !== receipt.customerId
    || form.client_reference_id !== receipt.workspaceId || form.line_items[0].price !== receipt.priceId
    || form.metadata.workspaceId !== receipt.workspaceId || form.metadata.checkoutRequestId !== receipt.id
    || Object.entries(form.metadata).some(([k, v]) => form.payment_intent_data.metadata[k as keyof typeof form.metadata] !== v)) throw changed()
  return { form, issued, expiry }
}

type Get = (path: string) => Promise<unknown>
async function findProviderSession(receipt: Receipt, issued: number, expiry: number, get: Get): Promise<string | null> {
  let found: string | undefined, cursor: string | undefined
  const seen = new Set<string>()
  for (let page = 0; page < 20; page++) {
    const query = new URLSearchParams({
      customer: receipt.customerId, limit: '100',
      'created[gte]': String(issued - recoverySkewSeconds), 'created[lte]': String(expiry + recoverySkewSeconds),
      ...(cursor ? { starting_after: cursor } : {}),
    })
    const result = listSchema.parse(await get(`checkout/sessions?${query}`))
    for (const session of result.data) {
      if (seen.has(session.id)) throw pending()
      seen.add(session.id)
      if (session.metadata?.checkoutRequestId !== receipt.id) continue
      if (found) throw pending()
      found = session.id
    }
    if (!result.has_more) return found ?? null
    cursor = result.data.at(-1)?.id
    if (!cursor) throw pending()
  }
  throw pending()
}

async function readCanonicalCheckout(receipt: Receipt, frozen: ReturnType<typeof readFrozen>, sessionId: string, get: Get) {
  const { form, issued, expiry } = frozen
  const raw = await get(`checkout/sessions/${sessionId}`)
  const session = sessionSchema.parse(raw)
  if (session.id !== sessionId || session.customer !== receipt.customerId || session.client_reference_id !== receipt.workspaceId
    || session.currency !== form.metadata.currency || String(session.livemode) !== form.metadata.providerLivemode
    || session.created < issued - recoverySkewSeconds || session.created > expiry
    || session.expires_at > expiry || (session.status !== 'expired' && session.expires_at !== expiry)
    || session.amount_subtotal !== Number(form.metadata.netAmountCents)
    || Object.entries(form.metadata).some(([key, value]) => session.metadata[key] !== value)) throw pending()
  const { data: [line] } = linesSchema.parse(await get(`checkout/sessions/${sessionId}/line_items?limit=2`))
  if (line.price.id !== receipt.priceId || line.price.product !== form.metadata.productId
    || line.amount_subtotal !== Number(form.metadata.netAmountCents)) throw pending()
  return { raw, session }
}

function checkoutReadFailed(error: unknown) {
  return error instanceof StripeRequestError || error instanceof SyntaxError || error instanceof TypeError || error instanceof z.ZodError
    || (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError'))
}

async function bindSession(receipt: Receipt, sessionId: string) {
  try {
    const [saved] = await db.update(billingCheckoutRequests).set({ sessionId }).where(and(
      scope(receipt.id, receipt.workspaceId),
      eq(billingCheckoutRequests.actorId, receipt.actorId),
      eq(billingCheckoutRequests.priceId, receipt.priceId),
      eq(billingCheckoutRequests.customerId, receipt.customerId),
      isNull(billingCheckoutRequests.sessionId), isNull(billingCheckoutRequests.closedAt),
    )).returning()
    const current = saved ?? await findReceipt(db, receipt.id, receipt.workspaceId)
    if (!current || current.sessionId !== sessionId || current.closedAt || current.actorId !== receipt.actorId
      || current.priceId !== receipt.priceId || current.customerId !== receipt.customerId) throw pending()
  } catch (error) {
    if (error instanceof WorkspaceError) throw error
    throw pending(error)
  }
}

/** Hosted-only native Price start primitive. A later route must retain one requestId
 * per deliberate click and must not enable this before the signed native reader.
 * Never retry a new Stripe create on a possibly completed operation. */
export async function startNativePointsCheckout(actorId: string, candidateWorkspaceId: string, rawSelection: unknown, options: StartOptions): Promise<{ url: string }> {
  const { requestId, priceId } = selection.parse(rawSelection)
  const workspaceId = z.uuid().parse(candidateWorkspaceId).toLowerCase()
  return withBillingAuthority(actorId, workspaceId, async () => {
    const env = options.env ?? runtimeEnv(), config = stripeConfig(env), origin = resolveAppOrigin(env)
    if (!config?.webhookSecret || !origin) throw new WorkspaceError('billingNotConfigured')
    const now = options.clock ?? Date.now
    const send = options.fetchImpl ?? fetch
    const get = (path: string) => stripeGet<unknown>(config, path, send)
    let receipt = await findReceipt(db, requestId, workspaceId)
    if (receipt) readFrozen(receipt, actorId, priceId)
    try {
      const account = await readNativePointsProviderAccount(config, send)
      let inserted = false
      if (!receipt) {
        const verified = verifiedNativePointsPriceSchema.safeParse(await options.resolvePrice(config, priceId, send))
        if (!verified.success || verified.data.priceId !== priceId) throw changed()
        const price = verified.data
        const customerId = await ensureBillingCustomer(workspaceId, config, send)
        const [trustedOrigin] = authTrustedOrigins({ BETTER_AUTH_URL: origin, NODE_ENV: env.NODE_ENV, CI: env.CI })
        const back = new URL(withBasePath('/settings'), trustedOrigin)
        back.searchParams.set('section', 'billing')
        back.searchParams.set('workspace', workspaceId)
        back.searchParams.set('topup', 'success')
        const successUrl = `${back.href}&session_id={CHECKOUT_SESSION_ID}`
        back.searchParams.set('topup', 'cancelled')
        receipt = await db.transaction(async tx => {
          await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`billing:${workspaceId}`},0))`)
          const [binding] = await tx.select({ customerId: workspaceBilling.stripeCustomerId }).from(workspaceBilling)
            .where(eq(workspaceBilling.workspaceId, workspaceId)).for('update').limit(1)
          if (binding?.customerId !== customerId) throw changed()
          const prior = await findReceipt(tx, requestId, workspaceId)
          if (prior) return prior
          const createdAt = new Date(now()), expiry = Math.floor(createdAt.getTime() / 1000) + checkoutLifetimeSeconds
          const metadata = {
            purpose: NATIVE_POINTS_PURCHASE_PURPOSE, checkoutRequestId: requestId, workspaceId,
            productId: price.productId, currency: price.currency, netAmountCents: String(price.amountCents),
            points: String(price.amountCents), providerAccountId: account, providerLivemode: String(price.livemode),
          }
          const params = paramsSchema.parse({
            mode: 'payment', managed_payments: { enabled: true }, customer: customerId, client_reference_id: workspaceId,
            expires_at: expiry, line_items: [{ price: priceId, quantity: 1 }], metadata, payment_intent_data: { metadata },
            success_url: successUrl, cancel_url: back.href,
          })
          const [row] = await tx.insert(billingCheckoutRequests).values({
            id: requestId, workspaceId, actorId, customerId, priceId, params, createdAt, expiresAt: new Date(expiry * 1000),
          }).onConflictDoNothing({ target: billingCheckoutRequests.id }).returning()
          if (!row) throw changed()
          inserted = true
          return row
        })
      }

      const { form, issued, expiry } = readFrozen(receipt, actorId, priceId)
      if (receipt.closedAt || now() < receipt.createdAt.getTime() || account !== form.metadata.providerAccountId) throw pending()
      const [currentCustomer] = await db.select({ id: workspaceBilling.stripeCustomerId }).from(workspaceBilling)
        .where(eq(workspaceBilling.workspaceId, workspaceId)).limit(1)
      if (currentCustomer?.id !== receipt.customerId) throw changed()
      const customer = z.object({ id: nativePointsCustomerId, livemode: z.boolean() })
        .parse(await get(`customers/${encodeURIComponent(receipt.customerId)}`))
      if (customer.id !== receipt.customerId || String(customer.livemode) !== form.metadata.providerLivemode) throw changed()

      // Bound all pages and both canonical reads by one additional deadline, not
      // 20 independent request timeouts under the workspace authorization lease.
      const recoveryDeadline = AbortSignal.timeout(15_000)
      const recoverGet: Get = path => stripeGet<unknown>(config, path, (input, init) =>
        send(input, { ...init, signal: AbortSignal.any(init?.signal ? [recoveryDeadline, init.signal] : [recoveryDeadline]) }))
      let sessionId = receipt.sessionId ? nativePointsSessionId.parse(receipt.sessionId) : null
      if (!sessionId && !inserted) sessionId = await findProviderSession(receipt, issued, expiry, recoverGet)
      if (!sessionId) {
        if (expiry - Math.floor(now() / 1000) < minPostRunwaySeconds) throw pending()
        // POST the exact row returned from PG, with the same key, including the
        // original expiration and redirects. A timeout/500 never admits a new row.
        const response = await stripePost<unknown>(config, 'checkout/sessions', receipt.params, send, `points-checkout:${receipt.id}`)
        sessionId = postResponse.parse(response).id
      }

      const { session } = await readCanonicalCheckout(receipt, { form, issued, expiry }, sessionId, recoverGet)
      if (session.status === 'open' && (!session.url || new URL(session.url).origin !== 'https://checkout.stripe.com')) throw pending()
      await bindSession(receipt, sessionId)
      if (session.status !== 'open' || session.expires_at * 1000 <= now() || !session.url) throw pending()
      return { url: session.url }
    } catch (error) {
      if (checkoutReadFailed(error)) throw pending(error)
      throw error
    }
  }, { ownPlatformAccount: true })
}

type StatusOptions = {
  env?: EnvMap
  fetchImpl?: typeof fetch
  clock?: () => number
  /** Trusted human session from the route, not from the attempt. */
  principal?: Extract<EnterprisePrincipal, { kind: 'session' }>
}

/** The caller supplies the current, freshly authenticated human actor. The
 * expected actor is only a stale browser guard, never a source of identity.
 * This read cannot replace, bind, cancel or settle a Checkout. */
export async function readNativePointsCheckoutStatus(
  actorId: string, candidateWorkspaceId: string, rawLookup: unknown, options: StatusOptions = {},
): Promise<BillingTopUpCheckoutStatus> {
  const { requestId, expectedActorId } = statusSelection.parse(rawLookup)
  if (actorId !== expectedActorId) return { state: 'not_found' }
  const workspaceId = z.uuid().parse(candidateWorkspaceId).toLowerCase()

  return withBillingAuthority<BillingTopUpCheckoutStatus>(actorId, workspaceId, async () => {
    // One APP snapshot: the signed writer inserts the grant and closes this
    // exact receipt in one transaction. Never project a partial match as paid.
    const [local] = await db.select({
      receipt: billingCheckoutRequests,
      currentCustomer: workspaceBilling.stripeCustomerId,
      grant: {
        bucket: workspaceCreditGrants.bucket, reason: workspaceCreditGrants.reason, points: workspaceCreditGrants.points,
        currency: workspaceCreditGrants.currency, amountCents: workspaceCreditGrants.amountCents,
        paymentId: workspaceCreditGrants.stripePaymentIntentId, parent: workspaceCreditGrants.parentGrantId,
      },
    }).from(billingCheckoutRequests)
      .innerJoin(workspaceBilling, eq(workspaceBilling.workspaceId, billingCheckoutRequests.workspaceId))
      .leftJoin(workspaceCreditGrants, and(eq(workspaceCreditGrants.externalId, billingCheckoutRequests.sessionId),
        eq(workspaceCreditGrants.workspaceId, billingCheckoutRequests.workspaceId)))
      .where(and(scope(requestId, workspaceId), eq(billingCheckoutRequests.actorId, actorId))).limit(1)
    if (!local) return { state: 'not_found' }
    const { receipt, grant } = local
    try {
      const frozen = readFrozen(receipt, actorId, receipt.priceId)
      const terms = frozen.form.metadata
      if (receipt.closedAt || grant) {
        const complete = receipt.closedAt && receipt.sessionId && grant?.bucket === 'purchased'
          && grant.reason === 'purchase' && grant.parent === null && grant.paymentId
          && grant.points === Number(terms.points) && grant.currency === terms.currency
          && (grant.amountCents ?? 0) >= Number(terms.netAmountCents)
        return { state: complete ? 'credited' : 'unknown' }
      }
      const config = stripeConfig(options.env)
      if (!config?.webhookSecret || local.currentCustomer !== receipt.customerId) return { state: 'unknown' }
      const timeout = AbortSignal.timeout(15_000)
      const send = options.fetchImpl ?? fetch
      const bounded: typeof fetch = (input, init) => send(input, {
        ...init, signal: AbortSignal.any(init?.signal ? [timeout, init.signal] : [timeout]),
      })
      if (await readNativePointsProviderAccount(config, bounded) !== terms.providerAccountId) return { state: 'unknown' }
      const get: Get = path => stripeGet(config, path, bounded)
      const sessionId = receipt.sessionId ? nativePointsSessionId.parse(receipt.sessionId)
        : await findProviderSession(receipt, frozen.issued, frozen.expiry, get)
      if (!sessionId) return { state: 'unknown' }
      const { raw, session } = await readCanonicalCheckout(receipt, frozen, sessionId, get)
      const { payment_status: payment } = sessionPaymentSchema.parse(raw)
      // Provider correlation is not an APP binding. The signed writer cannot
      // settle an unbound Session until an explicit retry of the same attempt.
      if (!receipt.sessionId || payment === 'no_payment_required') return { state: 'unknown' }
      if (session.status === 'complete') return { state: 'processing' }
      if (payment !== 'unpaid') return { state: 'unknown' }
      if (session.status === 'expired') return { state: 'expired' }
      if (!session.url || session.expires_at * 1000 <= (options.clock ?? Date.now)()) return { state: 'unknown' }
      const url = new URL(session.url)
      if (url.origin !== 'https://checkout.stripe.com' || url.username || url.password) return { state: 'unknown' }
      return { state: 'open', url: session.url }
    } catch (error) {
      if (checkoutReadFailed(error) || (error instanceof WorkspaceError
        && (error.code === 'billingCheckoutPending' || error.code === 'billingPolicyChanged'))) return { state: 'unknown' }
      throw error
    }
  }, { ownPlatformAccount: true, principal: options.principal })
}

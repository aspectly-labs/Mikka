import 'server-only'
/**
 * Server-side promotional offer verification and Stripe coupon validation
 * shared by billing catalog resolution and Checkout.
 */
import { z } from 'zod'
import { looksLikeSecretValue } from '@/lib/audit/events'
import { runtimeEnv, type EnvMap } from '@/lib/env'
import {
  billingActiveOfferPayloadSchema,
  ensureRuntimeConfigLoaded,
  getRuntimeConfig,
  type BillingActiveOfferPayload,
} from '@/lib/runtime-config'
import type { BillingPlanCatalogEntry } from './catalog-client'
import {
  checkWorkspaceOfferEligibility,
  evaluateOfferEligibility,
  type DrizzleExecuteLike,
} from './catalog-offer-eligibility'
import { stripeConfig, stripeGet, StripeRequestError, type StripeConfig } from './stripe'

export const BILLING_CATALOG_PRICE_CACHE_TTL_MS = 60_000
/**
 * Minimum remaining offer validity required to admit an offer into catalog or
 * Checkout. Kept strictly above `plan-checkout.ts`'s 31m post-transaction
 * Stripe POST cutoff (4m headroom for floor truncation + `requireNoSubscription`).
 */
export const MIN_OFFER_CHECKOUT_WINDOW_MS = 35 * 60_000

const STRIPE_COUPON_ID_RE = /^[A-Za-z0-9_-]{1,255}$/

const stripeCouponSchema = z.object({
  id: z.string().min(1),
  valid: z.boolean(),
  duration: z.enum(['forever', 'once', 'repeating']),
  amount_off: z.number().int().positive().nullish(),
  percent_off: z.number().gt(0).lte(100).nullish(),
  currency: z.string().min(1).nullish(),
  redeem_by: z.number().int().positive().nullish(),
  max_redemptions: z.number().int().positive().nullish(),
  times_redeemed: z.number().int().nonnegative().nullish(),
  applies_to: z.object({ products: z.array(z.string().min(1)).optional() }).loose().nullish(),
  deleted: z.boolean().optional(),
}).loose()

type StripeCoupon = z.infer<typeof stripeCouponSchema>

interface CachedCouponEntry {
  coupon: StripeCoupon
  fetchedAtMs: number
}

const couponCache = new Map<string, CachedCouponEntry>()

export function clearBillingCouponCache(): void {
  couponCache.clear()
}

async function fetchCachedStripeCoupon(
  config: StripeConfig,
  couponId: string,
  nowMs: number,
  fetchImpl: typeof fetch,
  bypassCache: boolean,
): Promise<StripeCoupon | null> {
  if (!STRIPE_COUPON_ID_RE.test(couponId)) {
    console.error('[billing] catalog coupon lookup rejected invalid coupon id')
    return null
  }
  if (!bypassCache) {
    const cached = couponCache.get(couponId)
    if (cached && Math.abs(nowMs - cached.fetchedAtMs) < BILLING_CATALOG_PRICE_CACHE_TTL_MS) {
      return cached.coupon
    }
  }

  try {
    const raw = await stripeGet<unknown>(
      config,
      `coupons/${encodeURIComponent(couponId)}?expand[]=applies_to`,
      fetchImpl,
    )
    const parsed = stripeCouponSchema.safeParse(raw)
    if (!parsed.success || parsed.data.deleted || !parsed.data.valid) {
      couponCache.delete(couponId)
      return null
    }
    couponCache.set(couponId, { coupon: parsed.data, fetchedAtMs: nowMs })
    return parsed.data
  } catch (error) {
    couponCache.delete(couponId)
    console.error('[billing] catalog coupon lookup failed', {
      name: error instanceof Error ? error.name : 'UnknownError',
      status: error instanceof StripeRequestError ? error.status : null,
    })
    return null
  }
}

function couponMatchesOffer(
  coupon: StripeCoupon,
  offer: BillingActiveOfferPayload,
  plan: BillingPlanCatalogEntry,
  planProductId: string | null,
  nowMs: number,
): { ok: true; effectiveEndMs: number } | { ok: false } {
  if (coupon.deleted || !coupon.valid) return { ok: false }
  if (coupon.max_redemptions != null && (coupon.times_redeemed ?? 0) >= coupon.max_redemptions) {
    return { ok: false }
  }
  if (coupon.id !== offer.stripeCouponId) return { ok: false }
  // First-invoice intro offers must never attach repeating/forever coupons.
  if (coupon.duration !== 'once') return { ok: false }

  const restrictedProducts = coupon.applies_to?.products
  if (restrictedProducts && restrictedProducts.length > 0) {
    if (!planProductId || !restrictedProducts.includes(planProductId)) return { ok: false }
  }

  const offerEndMs = Date.parse(offer.endAt)
  const effectiveEndMs = coupon.redeem_by != null
    ? Math.min(offerEndMs, coupon.redeem_by * 1000)
    : offerEndMs
  if (!Number.isFinite(effectiveEndMs) || effectiveEndMs - nowMs < MIN_OFFER_CHECKOUT_WINDOW_MS) {
    return { ok: false }
  }

  const hasAmountOff = coupon.amount_off != null
  const hasPercentOff = coupon.percent_off != null
  if (hasAmountOff === hasPercentOff) return { ok: false }

  let discountedAmountCents: number
  if (hasAmountOff) {
    if (!coupon.currency || coupon.currency.toLowerCase() !== plan.currency.toLowerCase()) {
      return { ok: false }
    }
    discountedAmountCents = Math.max(0, plan.amountCents - coupon.amount_off!)
  } else {
    // Stripe stores percent_off to 2 decimal places (basis points); use exact integer
    // half-up rounding to avoid IEEE-754 float drift (e.g. 100 * (14.5 / 100) < 14.5).
    const scaled = coupon.percent_off! * 100
    const percentBps = Math.round(scaled)
    if (!Number.isSafeInteger(percentBps) || Math.abs(scaled - percentBps) > 1e-6) {
      return { ok: false }
    }
    const discountCents = Math.floor((plan.amountCents * percentBps + 5_000) / 10_000)
    discountedAmountCents = Math.max(0, plan.amountCents - discountCents)
  }

  if (discountedAmountCents !== offer.introAmountCents) return { ok: false }
  return { ok: true, effectiveEndMs }
}

function matchActivePlanForOffer(
  offer: BillingActiveOfferPayload,
  plans: readonly BillingPlanCatalogEntry[],
): BillingPlanCatalogEntry | null {
  const matchedPlan = plans.find(plan => plan.active && plan.id === offer.planId)
  if (!matchedPlan) return null
  // Intro-period/discount offers and mikka_intro_credit_cents are validated for a
  // single-unit per_workspace subscription; never apply them to per_seat checkouts.
  if (matchedPlan.seatModel !== 'per_workspace') return null
  // Coupon-only Checkout on a recurring resourcePriceId can only fulfill
  // intro_period / discount offers whose billing cadence matches the plan's
  // recurring interval (no separate intro price or trial_period_days yet).
  if (offer.kind === 'trial' || offer.stripeIntroPriceId || offer.introInterval !== matchedPlan.interval) return null
  // Discounted intro offers require a verified coupon; un-discounted offers
  // must NEVER attach a coupon (prevents catalog/Checkout price mismatch).
  if (offer.introAmountCents < matchedPlan.amountCents && !offer.stripeCouponId) return null
  if (offer.introAmountCents === matchedPlan.amountCents && offer.stripeCouponId) return null
  if (
    offer.regularAmountCents !== matchedPlan.amountCents
    || offer.regularInterval !== matchedPlan.interval
    || offer.introCreditCents > matchedPlan.includedCreditCents
    || offer.introAmountCents > matchedPlan.amountCents
  ) {
    return null
  }
  return matchedPlan
}

function isOfferWindowActive(offer: BillingActiveOfferPayload, nowMs: number): boolean {
  if (!Number.isFinite(nowMs)) return false
  const endMs = Date.parse(offer.endAt)
  if (Number.isNaN(endMs) || endMs - nowMs < MIN_OFFER_CHECKOUT_WINDOW_MS) return false
  if (offer.startAt !== undefined) {
    const startMs = Date.parse(offer.startAt)
    if (Number.isNaN(startMs) || startMs >= endMs || nowMs < startMs) return false
  }
  return true
}

interface VerifiedCandidateOffer {
  readonly payload: BillingActiveOfferPayload
  readonly endsAt: string
  readonly endsAtMs: number
}

export async function verifyCandidateOffer(input: {
  rawCandidate: unknown
  plans: readonly BillingPlanCatalogEntry[]
  planProductIds?: ReadonlyMap<string, string | null>
  config: StripeConfig | null
  fetchImpl: typeof fetch
  nowMs: number
  bypassCache: boolean
}): Promise<VerifiedCandidateOffer | null> {
  if (input.rawCandidate === null || input.rawCandidate === undefined) return null
  const parsedOffer = billingActiveOfferPayloadSchema.safeParse(input.rawCandidate)
  if (!parsedOffer.success) return null
  const offer = parsedOffer.data
  // Reject secret-shaped offer IDs up front so `recordAudit` never throws during Checkout.
  if (looksLikeSecretValue(offer.id) || !isOfferWindowActive(offer, input.nowMs)) return null
  const matchedPlan = matchActivePlanForOffer(offer, input.plans)
  if (!matchedPlan) return null

  const offerEndMs = Date.parse(offer.endAt)
  let effectiveEndMs = offerEndMs
  if (offer.stripeCouponId) {
    if (!input.config) return null
    const coupon = await fetchCachedStripeCoupon(
      input.config,
      offer.stripeCouponId,
      input.nowMs,
      input.fetchImpl,
      input.bypassCache,
    )
    if (!coupon) return null
    const planProductId = matchedPlan.stripePriceId
      ? (input.planProductIds?.get(matchedPlan.stripePriceId) ?? null)
      : null
    const matched = couponMatchesOffer(coupon, offer, matchedPlan, planProductId, input.nowMs)
    if (!matched.ok) return null
    effectiveEndMs = matched.effectiveEndMs
  }

  const endsAt = effectiveEndMs === offerEndMs
    ? offer.endAt
    : new Date(effectiveEndMs).toISOString()

  return { payload: offer, endsAt, endsAtMs: effectiveEndMs }
}

async function loadRawOfferCandidate(input: {
  env: EnvMap
  explicitNow: boolean
  nowMs: number
  activeOfferOverride?: BillingActiveOfferPayload | null
}): Promise<{ rawCandidate: unknown; evalNowMs: number }> {
  if (input.activeOfferOverride === undefined) {
    await ensureRuntimeConfigLoaded({ env: input.env, ...(input.explicitNow ? { now: input.nowMs } : {}) })
  }
  const evalNowMs = input.explicitNow ? input.nowMs : Date.now()
  const rawCandidate = input.activeOfferOverride !== undefined
    ? input.activeOfferOverride
    : getRuntimeConfig('billingActiveOffer', { env: input.env, now: evalNowMs })
  return { rawCandidate, evalNowMs }
}

/**
 * Warms runtime config on cold containers and Stripe-verifies any active
 * promotional offer BEFORE entering `resourcePlanCheckout`'s advisory-locked DB
 * transaction so no network I/O ever runs while holding a DB lock.
 */
export async function prepareCheckoutOfferCandidate(input: {
  plan: BillingPlanCatalogEntry
  planProductId?: string | null
  config: StripeConfig
  env?: EnvMap
  fetchImpl?: typeof fetch
  now?: Date | number
  activeOfferOverride?: BillingActiveOfferPayload | null
  bypassCache?: boolean
}): Promise<VerifiedCandidateOffer | null> {
  const env = input.env ?? runtimeEnv()
  const explicitNow = input.now !== undefined
  const initialNowMs = input.now instanceof Date ? input.now.getTime() : (input.now ?? Date.now())
  const { rawCandidate, evalNowMs } = await loadRawOfferCandidate({
    env,
    explicitNow,
    nowMs: initialNowMs,
    activeOfferOverride: input.activeOfferOverride,
  })
  const planProductIds = input.planProductId !== undefined && input.plan.stripePriceId
    ? new Map<string, string | null>([[input.plan.stripePriceId, input.planProductId]])
    : undefined
  return verifyCandidateOffer({
    rawCandidate,
    plans: [input.plan],
    planProductIds,
    config: input.config,
    fetchImpl: input.fetchImpl ?? fetch,
    nowMs: evalNowMs,
    bypassCache: input.bypassCache ?? true,
  })
}

interface CheckoutOfferTerms {
  readonly id: string
  readonly introCreditCents: number
  readonly stripeCouponId?: string
  readonly endsAt: string
}

/**
 * Resolves server-verified promotional offer terms for an active Checkout
 * creation using the exact same validation and eligibility rules as
 * `resolveBillingCatalog`. Must be called inside `resourcePlanCheckout`'s
 * `pg_advisory_xact_lock` transaction (`queryTx`) with a `preverifiedOffer`
 * prepared before the transaction so eligibility and Checkout creation are
 * serialized atomically without network I/O inside the lock.
 */
export async function resolveEligibleCheckoutOffer(input: {
  workspaceId: string
  plan: BillingPlanCatalogEntry
  planProductId?: string | null
  env?: EnvMap
  now?: Date | number
  queryTx?: DrizzleExecuteLike
  skipOrgScopeCheck?: boolean
  activeOfferOverride?: BillingActiveOfferPayload | null
  preverifiedOffer?: VerifiedCandidateOffer | null
  stripeConfig?: StripeConfig | null
  fetchImpl?: typeof fetch
  bypassCache?: boolean
  checkOfferEligibility?: (workspaceId: string) => Promise<boolean> | boolean
}): Promise<CheckoutOfferTerms | null> {
  const env = input.env ?? runtimeEnv()
  const explicitNow = input.now !== undefined
  const nowMs = input.now instanceof Date ? input.now.getTime() : (input.now ?? Date.now())

  let verified: VerifiedCandidateOffer | null
  if (input.preverifiedOffer !== undefined) {
    if (
      input.preverifiedOffer === null
      || !Number.isFinite(nowMs)
      || input.preverifiedOffer.endsAtMs - nowMs < MIN_OFFER_CHECKOUT_WINDOW_MS
      || looksLikeSecretValue(input.preverifiedOffer.payload.id)
      || !matchActivePlanForOffer(input.preverifiedOffer.payload, [input.plan])
    ) {
      return null
    }
    verified = input.preverifiedOffer
  } else {
    const { rawCandidate, evalNowMs } = await loadRawOfferCandidate({
      env,
      explicitNow,
      nowMs,
      activeOfferOverride: input.activeOfferOverride,
    })
    const config = input.stripeConfig !== undefined ? input.stripeConfig : stripeConfig(env)
    const planProductIds = input.planProductId !== undefined && input.plan.stripePriceId
      ? new Map<string, string | null>([[input.plan.stripePriceId, input.planProductId]])
      : undefined
    verified = await verifyCandidateOffer({
      rawCandidate,
      plans: [input.plan],
      planProductIds,
      config,
      fetchImpl: input.fetchImpl ?? fetch,
      nowMs: evalNowMs,
      bypassCache: input.bypassCache ?? false,
    })
  }
  if (!verified) return null

  const eligible = await evaluateOfferEligibility(
    input.workspaceId,
    input.checkOfferEligibility ?? ((id: string) => checkWorkspaceOfferEligibility(id, {
      env,
      queryTx: input.queryTx,
      skipOrgScopeCheck: input.skipOrgScopeCheck,
    })),
  )
  if (!eligible) return null
  return {
    id: verified.payload.id,
    introCreditCents: verified.payload.introCreditCents,
    endsAt: verified.endsAt,
    ...(verified.payload.stripeCouponId ? { stripeCouponId: verified.payload.stripeCouponId } : {}),
  }
}

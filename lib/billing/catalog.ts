import 'server-only'
/**
 * T3 — Server-side Billing Catalog resolver.
 *
 * Reads live plan pricing from Stripe (short 60s in-memory cache keyed by
 * priceId), derives machine SKUs from `lib/cloud-computer/machine-pricing.ts`,
 * and evaluates promotional offers strictly server-side against runtime config
 * (`billingActiveOffer`), time bounds, plan alignment, prior-subscription
 * history, and abuse/platform-pause eligibility.
 */
import { resolveAppOrigin } from '@/lib/auth-config'
import { runtimeEnv, type EnvMap } from '@/lib/env'
import {
  ensureRuntimeConfigLoaded,
  getRuntimeConfig,
  type BillingActiveOfferPayload,
} from '@/lib/runtime-config'
import {
  billingActiveOfferSchema,
  billingCatalogViewSchema,
  billingPlanCatalogEntrySchema,
  DEFAULT_CREDIT_CONVERSION,
  deriveE2BMachineSkuCatalog,
  deriveMachineSkuCatalog,
  type BillingActiveOffer,
  type BillingCatalogView,
  type BillingPlanCatalogEntry,
} from './catalog-client'
import {
  checkWorkspaceOfferEligibility,
  evaluateOfferEligibility,
} from './catalog-offer-eligibility'
import {
  BILLING_CATALOG_PRICE_CACHE_TTL_MS,
  clearBillingCouponCache,
  MIN_OFFER_CHECKOUT_WINDOW_MS,
  prepareCheckoutOfferCandidate,
  resolveEligibleCheckoutOffer,
  verifyCandidateOffer,
} from './catalog-offers'
import { pointsToCreditCents } from './hosted-usage'
import { resourcePrice } from './resource-plan'
import { configuredResourcePriceIds, pointsCheckoutConfig, stripeConfig, stripeGet, StripeRequestError, type StripeConfig } from './stripe'

export {
  BILLING_CATALOG_PRICE_CACHE_TTL_MS,
  checkWorkspaceOfferEligibility,
  MIN_OFFER_CHECKOUT_WINDOW_MS,
  prepareCheckoutOfferCandidate,
  resolveEligibleCheckoutOffer,
}

const STRIPE_PRODUCT_ID_RE = /^prod_[A-Za-z0-9_]+$/
const STRIPE_PRICE_ID_RE = /^price_[A-Za-z0-9_]+$/

/** Extracts the Stripe product ID from a raw Stripe Price object (string or expanded object). */
export function extractStripeProductId(rawPrice: unknown): string | null {
  if (!rawPrice || typeof rawPrice !== 'object') return null
  const product = (rawPrice as { product?: unknown }).product
  if (typeof product === 'string' && STRIPE_PRODUCT_ID_RE.test(product)) return product
  if (product && typeof product === 'object') {
    const id = (product as { id?: unknown }).id
    if (typeof id === 'string' && STRIPE_PRODUCT_ID_RE.test(id)) return id
  }
  return null
}

interface CachedPriceEntry {
  plan: BillingPlanCatalogEntry
  productId: string | null
  fetchedAtMs: number
}

const priceCache = new Map<string, CachedPriceEntry>()

/** Clears the in-memory Stripe price and coupon catalog caches (primarily for deterministic tests). */
export function clearBillingCatalogCache(): void {
  priceCache.clear()
  clearBillingCouponCache()
}

const DEFAULT_PLAN_DISPLAY_NAMES: Readonly<Record<'pro' | 'team' | 'enterprise', string>> = {
  pro: 'Mikka Pro',
  team: 'Mikka Team',
  enterprise: 'Mikka Enterprise',
}

export function billingCatalogPlanId(plan: 'pro' | 'enterprise', seatModel: 'per_workspace' | 'per_seat'): 'pro' | 'team' | 'enterprise' {
  return plan === 'pro' && seatModel === 'per_seat' ? 'team' : plan
}

function toPlanCatalogEntry(rawPrice: unknown, configuredPriceId: string): BillingPlanCatalogEntry {
  const approved = resourcePrice(rawPrice, configuredPriceId)
  const rawNickname = typeof (rawPrice as { nickname?: unknown } | null)?.nickname === 'string'
    ? (rawPrice as { nickname: string }).nickname.trim()
    : ''
  const includedCreditCents = pointsToCreditCents(approved.monthlyPoints)
  const id = billingCatalogPlanId(approved.plan, approved.seatModel)
  return billingPlanCatalogEntrySchema.parse({
    id,
    plan: approved.plan,
    name: rawNickname || DEFAULT_PLAN_DISPLAY_NAMES[id],
    stripePriceId: approved.id,
    amountCents: approved.amountCents,
    currency: approved.currency,
    interval: 'month',
    includedCreditCents,
    includedPoints: approved.monthlyPoints,
    seatModel: approved.seatModel,
    active: true,
  })
}

async function fetchCachedResourcePlan(
  config: StripeConfig,
  priceId: string,
  nowMs: number,
  fetchImpl: typeof fetch,
  bypassCache: boolean,
): Promise<{ plan: BillingPlanCatalogEntry; productId: string | null } | null> {
  if (!STRIPE_PRICE_ID_RE.test(priceId)) {
    console.error('[billing] catalog price lookup rejected invalid price id')
    return null
  }
  if (!bypassCache) {
    const cached = priceCache.get(priceId)
    if (cached && Math.abs(nowMs - cached.fetchedAtMs) < BILLING_CATALOG_PRICE_CACHE_TTL_MS) {
      return { plan: cached.plan, productId: cached.productId }
    }
  }

  try {
    const raw = await stripeGet<unknown>(config, `prices/${encodeURIComponent(priceId)}`, fetchImpl)
    const entry = toPlanCatalogEntry(raw, priceId)
    const productId = extractStripeProductId(raw)
    priceCache.set(priceId, { plan: entry, productId, fetchedAtMs: nowMs })
    return { plan: entry, productId }
  } catch (error) {
    console.error('[billing] catalog price lookup failed', {
      name: error instanceof Error ? error.name : 'UnknownError',
      status: error instanceof StripeRequestError ? error.status : null,
    })
    return null
  }
}

export interface ResolveBillingCatalogOptions {
  workspaceId?: string | null
  env?: EnvMap
  fetchImpl?: typeof fetch
  now?: Date | number
  activeOfferOverride?: BillingActiveOfferPayload | null
  checkOfferEligibility?: (workspaceId: string) => Promise<boolean> | boolean
  bypassCache?: boolean
  includeE2BMachineSkus?: boolean
}

/**
 * Resolves the authoritative server-side billing catalog for the requested
 * workspace. Never fabricates Stripe prices when billing is unconfigured or
 * Stripe is unreachable, and evaluates promotional offers strictly server-side.
 */
export async function resolveBillingCatalog(
  options: ResolveBillingCatalogOptions = {},
): Promise<BillingCatalogView> {
  const env = options.env ?? runtimeEnv()
  const fetchImpl = options.fetchImpl ?? fetch
  const explicitNow = options.now !== undefined
  const nowMs = options.now instanceof Date ? options.now.getTime() : (options.now ?? Date.now())
  const config = stripeConfig(env)
  const plans: BillingPlanCatalogEntry[] = []
  const planProductIds = new Map<string, string | null>()

  const priceIds = configuredResourcePriceIds(config)
  if (config && priceIds.length > 0) {
    const fetchedPlans = await Promise.all(
      priceIds.map(priceId => fetchCachedResourcePlan(
        config,
        priceId,
        nowMs,
        fetchImpl,
        options.bypassCache ?? false,
      )),
    )
    for (const fetched of fetchedPlans) {
      if (!fetched) continue
      plans.push(fetched.plan)
      if (fetched.plan.stripePriceId) {
        planProductIds.set(fetched.plan.stripePriceId, fetched.productId)
      }
    }
  }

  let activeOffer: BillingActiveOffer | null = null
  if (plans.length > 0 && options.workspaceId) {
    if (options.activeOfferOverride === undefined) {
      await ensureRuntimeConfigLoaded({ env, ...(explicitNow ? { now: nowMs } : {}) })
    }
    const offerNowMs = explicitNow ? nowMs : Date.now()
    const rawCandidate = options.activeOfferOverride !== undefined
      ? options.activeOfferOverride
      : getRuntimeConfig('billingActiveOffer', { env, now: offerNowMs })
    const verified = await verifyCandidateOffer({
      rawCandidate,
      plans,
      planProductIds,
      config,
      fetchImpl,
      nowMs: offerNowMs,
      bypassCache: options.bypassCache ?? false,
    })
    if (verified) {
      const eligible = await evaluateOfferEligibility(
        options.workspaceId,
        options.checkOfferEligibility ?? ((id: string) => checkWorkspaceOfferEligibility(id, {
          env,
          matchingOfferId: verified.payload.id,
        })),
      )
      if (eligible) {
        activeOffer = billingActiveOfferSchema.parse({
          id: verified.payload.id,
          kind: verified.payload.kind,
          planId: verified.payload.planId,
          introAmountCents: verified.payload.introAmountCents,
          introInterval: verified.payload.introInterval,
          regularAmountCents: verified.payload.regularAmountCents,
          regularInterval: verified.payload.regularInterval,
          introCreditCents: verified.payload.introCreditCents,
          endsAt: verified.endsAt,
        })
      }
    }
  }

  return billingCatalogViewSchema.parse({
    currency: plans[0]?.currency ?? DEFAULT_CREDIT_CONVERSION.currency,
    configured: Boolean(config),
    plans,
    creditConversion: pointsCheckoutConfig(config, resolveAppOrigin(env))
      ? DEFAULT_CREDIT_CONVERSION
      : { ...DEFAULT_CREDIT_CONVERSION, topUpAmountsUsd: [] },
    machineSkus: deriveMachineSkuCatalog(),
    ...(options.includeE2BMachineSkus ? { e2bMachineSkus: deriveE2BMachineSkuCatalog() } : {}),
    activeOffer,
    fetchedAt: new Date(nowMs).toISOString(),
  })
}

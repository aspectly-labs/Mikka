import 'server-only'
import { z } from 'zod'
import { stripeProductIdSchema } from '@/lib/env/server'
import { billingTopUpPriceSchema, type BillingTopUpPrice } from './catalog-client'
import { stripeGet, StripeRequestError, type StripeConfig } from './stripe'

/** Existing Managed Payments classification for Mikka credits (AIaaS, business use). */
export const POINTS_TAX_CODE = 'txcd_10105002'

const FIXED_UNIT_TERMS = {
  unit_amount: billingTopUpPriceSchema.shape.amountCents, // Receipt amounts are database integers.
  unit_amount_decimal: z.string().nullable(),
  custom_unit_amount: z.null(),
  tax_behavior: z.enum(['exclusive', 'unspecified']).nullable(),
}

const usdTerms = z.object(FIXED_UNIT_TERMS).loose()
const priceSchema = usdTerms.extend({
  id: billingTopUpPriceSchema.shape.priceId,
  object: z.literal('price'),
  active: z.literal(true),
  livemode: z.boolean(),
  type: z.literal('one_time'),
  recurring: z.null(),
  currency: billingTopUpPriceSchema.shape.currency,
  currency_options: z.object({ usd: usdTerms.optional() }).strict().nullable(),
  billing_scheme: z.literal('per_unit'),
  tiers_mode: z.null(),
  transform_quantity: z.null(),
  product: z.object({
    id: z.string(),
    object: z.literal('product'),
    active: z.literal(true),
    livemode: z.boolean(),
    tax_code: z.literal(POINTS_TAX_CODE),
  }).loose(),
})

// This dedicated product is bounded to one complete Stripe page. A partial
// response could hide a duplicate amount or an ineligible price: do not sell it.
const MAX_TOP_UP_PRICES = 100
const priceListSchema = z.object({
  object: z.literal('list'),
  data: z.array(priceSchema).max(MAX_TOP_UP_PRICES),
  has_more: z.literal(false),
}).loose()

export interface StripeTopUpPrice extends Readonly<BillingTopUpPrice> {
  readonly productId: string
  readonly livemode: boolean
}

function exactWholeCents(terms: z.infer<typeof usdTerms>): boolean {
  // Never parse or round a fractional fallback; unit_amount is already integer cents.
  return terms.unit_amount_decimal === null || terms.unit_amount_decimal.replace(/\.0+$/, '') === String(terms.unit_amount)
}

/** Read authoritative Stripe prices for the explicitly configured account/mode product. */
export async function resolveStripeTopUpPrices(config: StripeConfig | null, fetchImpl: typeof fetch = fetch): Promise<readonly StripeTopUpPrice[]> {
  if (!config?.webhookSecret) return []
  const product = stripeProductIdSchema.safeParse(config.pointsProductId)
  const keyMode = /^(?:sk|rk)_(live|test)_/.exec(config.secretKey)?.[1]
  if (!product.success || !keyMode) return []
  const productId = product.data
  const livemode = keyMode === 'live'
  const options = new URLSearchParams({ product: productId, active: 'true', type: 'one_time', currency: 'usd', limit: String(MAX_TOP_UP_PRICES) })
  options.append('expand[]', 'data.product')
  options.append('expand[]', 'data.currency_options')

  try {
    const { data } = priceListSchema.parse(await stripeGet<unknown>(config, `prices?${options}`, fetchImpl))
    const ids = new Set<string>(), amounts = new Set<number>()
    const prices: StripeTopUpPrice[] = []
    for (const price of data) {
      const usd = price.currency_options?.usd
      if (price.product.id !== productId || price.livemode !== livemode || price.product.livemode !== livemode ||
          !exactWholeCents(price) || (usd && (usd.unit_amount !== price.unit_amount || usd.tax_behavior !== price.tax_behavior || !exactWholeCents(usd))) ||
          ids.has(price.id) || amounts.has(price.unit_amount)) return []
      ids.add(price.id)
      amounts.add(price.unit_amount)
      prices.push({ priceId: price.id, productId, amountCents: price.unit_amount, currency: price.currency, livemode })
    }
    return prices.sort((left, right) => left.amountCents - right.amountCents)
  } catch (error) {
    console.error('[billing] top-up catalog lookup failed', {
      name: error instanceof Error ? error.name : 'UnknownError',
      status: error instanceof StripeRequestError ? error.status : null,
    })
    return []
  }
}

/** The displayed amount and selectable identity project the very same Stripe offer. */
export function projectStripeTopUpCatalog(prices: readonly StripeTopUpPrice[]) {
  const topUpPrices = prices.map(({ priceId, amountCents, currency }) => ({ priceId, amountCents, currency }))
  return { topUpPrices, topUpAmountsUsd: topUpPrices.map(price => price.amountCents / 100) }
}

/** Fresh checkout only. Retries use their durable receipt, never a new selection. */
export async function resolveStripeTopUpPrice(
  config: StripeConfig | null,
  priceId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<StripeTopUpPrice | null> {
  if (!billingTopUpPriceSchema.shape.priceId.safeParse(priceId).success) return null
  return (await resolveStripeTopUpPrices(config, fetchImpl)).find(price => price.priceId === priceId) ?? null
}

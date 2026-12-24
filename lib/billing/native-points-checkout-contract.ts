import 'server-only'
import { z } from 'zod'
import { stripeGet, type StripeConfig } from './stripe'

export const NATIVE_POINTS_PURCHASE_PURPOSE = 'points_purchase_native_v1'
export const nativePointsPriceId = z.string().regex(/^price_[A-Za-z0-9_]+$/)
export const nativePointsCustomerId = z.string().regex(/^cus_[A-Za-z0-9_]+$/)
export const nativePointsSessionId = z.string().regex(/^cs_[A-Za-z0-9_]+$/)
const accountId = z.string().regex(/^acct_[A-Za-z0-9_]+$/)

// workspace_credit_grants.points is a PostgreSQL integer. These are immutable
// snapshots of Stripe values, not a default price list or amount selector.
const netCents = z.number().int().positive().max(2_147_483_647)
const centsString = z.string().regex(/^[1-9][0-9]{0,9}$/).refine(value => netCents.safeParse(Number(value)).success)
export const nativePointsPurchaseMetadataSchema = z.strictObject({
  purpose: z.literal(NATIVE_POINTS_PURCHASE_PURPOSE),
  checkoutRequestId: z.uuid(),
  workspaceId: z.uuid(),
  productId: z.string().regex(/^prod_[A-Za-z0-9_]+$/),
  currency: z.literal('usd'),
  netAmountCents: centsString,
  points: centsString,
  providerAccountId: accountId,
  providerLivemode: z.enum(['true', 'false']),
}).refine(value => value.points === value.netAmountCents)
export type NativePointsPurchaseMetadata = z.infer<typeof nativePointsPurchaseMetadataSchema>

export const verifiedNativePointsPriceSchema = z.object({
  priceId: nativePointsPriceId,
  productId: z.string().regex(/^prod_[A-Za-z0-9_]+$/),
  amountCents: netCents,
  currency: z.literal('usd'),
  livemode: z.boolean(),
})
export type VerifiedNativePointsPrice = z.infer<typeof verifiedNativePointsPriceSchema>

export async function readNativePointsProviderAccount(config: StripeConfig, fetchImpl: typeof fetch) {
  return z.object({ id: accountId }).parse(await stripeGet<unknown>(config, 'account', fetchImpl)).id
}

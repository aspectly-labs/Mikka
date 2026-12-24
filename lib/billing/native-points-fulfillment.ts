import 'server-only'
import { and, eq, isNull, or } from 'drizzle-orm'
import { z } from 'zod'
import type { db } from '@/lib/db'
import { billingCheckoutRequests } from '@/lib/db/schema'
import {
  NATIVE_POINTS_PURCHASE_PURPOSE, nativePointsCustomerId, nativePointsPriceId, nativePointsPurchaseMetadataSchema,
  nativePointsSessionId, readNativePointsProviderAccount,
} from './native-points-checkout-contract'
import { verifyNativePointsFulfillment, type NativePointsOrder } from './points-native-verification'
import { stripeConfig } from './stripe'

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
const nativeFormSchema = z.object({
  mode: z.literal('payment'), customer: nativePointsCustomerId, client_reference_id: z.uuid(),
  line_items: z.tuple([z.object({ price: nativePointsPriceId, quantity: z.literal(1) })]),
  metadata: nativePointsPurchaseMetadataSchema,
  payment_intent_data: z.object({ metadata: nativePointsPurchaseMetadataSchema }),
})

function isNativeStored(params: Record<string, unknown>) {
  return params?.mode === 'payment' || (params?.metadata as Record<string, unknown> | undefined)?.purpose === NATIVE_POINTS_PURCHASE_PURPOSE
}

export async function resolveNativePointsPayment(
  tx: Transaction, object: Record<string, unknown>, signedEvent: unknown,
  options: { env?: Readonly<Record<string, string | undefined>>; fetchImpl?: typeof fetch },
) {
  const tag = object.metadata as Record<string, unknown> | undefined
  const marked = tag?.purpose === NATIVE_POINTS_PURCHASE_PURPOSE
  if (!marked && object.mode !== 'payment') return { kind: 'unrelated' } as const
  const checkout = nativePointsSessionId.safeParse(object.id)
  if (!checkout.success) {
    if (marked) throw new Error('billing_native_points_checkout_invalid', { cause: checkout.error })
    return { kind: 'unrelated' } as const
  }
  const hint = z.uuid().safeParse(tag?.checkoutRequestId)
  const bySession = eq(billingCheckoutRequests.sessionId, checkout.data)
  const candidates = await tx.select().from(billingCheckoutRequests)
    .where(hint.success ? or(bySession, eq(billingCheckoutRequests.id, hint.data)) : bySession)
    .orderBy(billingCheckoutRequests.id).limit(2).for('update')
  // A hint is only a locator. An exact Session binding, tenant and expected provider
  // receipt must still agree. A positive native lineage can never enter the old path.
  const [request] = candidates.filter(candidate => isNativeStored(candidate.params))
  if (!request && !marked) return { kind: 'unrelated' } as const
  if (!request || candidates.length !== 1) throw new Error('billing_native_points_binding_unavailable')
  if (!request.sessionId) throw new Error('billing_native_points_binding_pending')
  if (request.sessionId !== checkout.data || (hint.success && hint.data !== request.id)) {
    throw new Error('billing_native_points_scope_mismatch')
  }

  const form = nativeFormSchema.safeParse(request.params)
  if (!form.success) throw new Error('billing_native_points_order_invalid', { cause: form.error })
  const frozen = form.data.metadata
  const intentMetadata: Record<string, string> = form.data.payment_intent_data.metadata
  if (Object.entries(frozen).some(([key, value]) => intentMetadata[key] !== value)
    || frozen.checkoutRequestId !== request.id || frozen.workspaceId !== request.workspaceId
    || form.data.client_reference_id !== request.workspaceId || form.data.customer !== request.customerId
    || form.data.line_items[0].price !== request.priceId) throw new Error('billing_native_points_scope_mismatch')

  const config = stripeConfig(options.env)
  if (!config) throw new Error('billing_native_points_provider_unavailable')
  const providerScope = z.object({ livemode: z.boolean(), account: z.string().nullable().optional(),
    context: z.null().optional() }).safeParse(signedEvent)
  if (!providerScope.success) throw new Error('billing_native_points_provider_scope_mismatch', { cause: providerScope.error })
  if (providerScope.data.livemode !== (frozen.providerLivemode === 'true')
    || (providerScope.data.account != null && providerScope.data.account !== frozen.providerAccountId)) {
    throw new Error('billing_native_points_provider_scope_mismatch')
  }
  const providerAccount = await readNativePointsProviderAccount(config, options.fetchImpl ?? fetch)
    .catch(error => { throw new Error('billing_native_points_provider_unavailable', { cause: error }) })
  if (providerAccount !== frozen.providerAccountId) {
    throw new Error('billing_native_points_provider_scope_mismatch')
  }

  const order = {
    orderId: request.id, workspaceId: request.workspaceId, sessionId: request.sessionId,
    customerId: request.customerId, priceId: request.priceId, productId: frozen.productId,
    providerLiveMode: frozen.providerLivemode === 'true', providerAccountId: frozen.providerAccountId,
    netAmountCents: Number(frozen.netAmountCents), grantedPoints: Number(frozen.points),
    currency: frozen.currency, quantity: form.data.line_items[0].quantity,
  } satisfies NativePointsOrder
  const result = await verifyNativePointsFulfillment(signedEvent, { kind: 'bound', order }, config, options.fetchImpl)
  return result.kind === 'paid' ? { ...result, requestId: request.id } as const : result
}

/** Close only the exact locked request, in the same transaction as the verified grant. */
export async function closeNativePointsRequest(tx: Transaction, requestId: string, workspaceId: string, checkoutSessionId: string) {
  await tx.update(billingCheckoutRequests).set({ closedAt: new Date() })
    .where(and(eq(billingCheckoutRequests.id, requestId), eq(billingCheckoutRequests.workspaceId, workspaceId),
      eq(billingCheckoutRequests.sessionId, checkoutSessionId), isNull(billingCheckoutRequests.closedAt)))
}

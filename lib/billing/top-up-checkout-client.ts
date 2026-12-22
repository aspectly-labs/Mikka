import { z } from 'zod'
import { withBasePath } from '@/lib/base-path'
import { billingTopUpPriceSchema, type BillingTopUpPrice } from './catalog-client'
import { BillingManagementError } from './management-client'

const attemptId = z.uuid().transform(id => id.toLowerCase())
export const billingTopUpCheckoutSelectionSchema = z.strictObject({
  requestId: attemptId,
  priceId: billingTopUpPriceSchema.shape.priceId,
})

const checkoutResult = z.strictObject({ url: z.url().pipe(z.string().refine(value => {
  const url = new URL(value)
  return url.origin === 'https://checkout.stripe.com' && !url.username && !url.password
})) })

export type BillingTopUpCheckoutAttempt = Readonly<
  z.infer<typeof billingTopUpCheckoutSelectionSchema> & { workspaceId: string }
>

/** One attempt per deliberate purchase. Keep it across pending/transport retries. */
export function createBillingTopUpCheckoutAttempt(workspaceId: string, offer: BillingTopUpPrice): BillingTopUpCheckoutAttempt {
  const { priceId } = billingTopUpPriceSchema.parse(offer)
  return Object.freeze({
    workspaceId: attemptId.parse(workspaceId),
    requestId: crypto.randomUUID(),
    priceId,
  })
}

/** Submits the existing attempt, never regenerating its id or selecting by amount. */
export async function startBillingTopUpCheckout(attempt: BillingTopUpCheckoutAttempt, fetchImpl: typeof fetch = fetch) {
  const { workspaceId, ...selection } = attempt
  const path = withBasePath(`/api/workspaces/${attemptId.parse(workspaceId)}/billing/top-up`)
  const body = JSON.stringify(billingTopUpCheckoutSelectionSchema.parse(selection))
  let response: Response
  try {
    response = await fetchImpl(path, {
      method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      headers: { 'content-type': 'application/json' }, body,
    })
  } catch (cause) {
    throw Object.assign(new BillingManagementError('billingCheckoutPending', 0), { cause })
  }
  const payload = await response.json().catch(() => null)
  if (!response.ok) {
    const code = response.status < 500 && typeof payload?.error === 'string' ? payload.error : 'billingCheckoutPending'
    throw new BillingManagementError(code, response.status)
  }
  const parsed = checkoutResult.safeParse(payload)
  if (!parsed.success) throw new BillingManagementError('billingCheckoutPending', response.status)
  return parsed.data
}

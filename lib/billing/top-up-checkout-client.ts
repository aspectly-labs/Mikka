import { z } from 'zod'
import { withBasePath } from '@/lib/base-path'
import { billingTopUpPriceSchema, type BillingTopUpPrice } from './catalog-client'
import { BillingManagementError } from './management-client'

const attemptId = z.uuid().transform(id => id.toLowerCase())
export const billingTopUpCheckoutSelectionSchema = z.strictObject({
  requestId: attemptId,
  priceId: billingTopUpPriceSchema.shape.priceId,
})
export const billingTopUpCheckoutStartSchema = billingTopUpCheckoutSelectionSchema.extend({
  expectedActorId: z.string().min(1),
})

const checkoutResult = z.strictObject({ url: z.url().pipe(z.string().refine(value => {
  const url = new URL(value)
  return url.origin === 'https://checkout.stripe.com' && !url.username && !url.password
})) })

const checkoutStatusResult = z.union([
  z.strictObject({ state: z.enum(['not_found', 'unknown', 'processing', 'expired', 'credited']) }),
  checkoutResult.extend({ state: z.literal('open') }),
])
export type BillingTopUpCheckoutStatus = z.infer<typeof checkoutStatusResult>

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
export async function startBillingTopUpCheckout(
  attempt: BillingTopUpCheckoutAttempt, expectedActorId: string, fetchImpl: typeof fetch = fetch,
) {
  const { workspaceId, ...selection } = attempt
  const path = withBasePath(`/api/workspaces/${attemptId.parse(workspaceId)}/billing/top-up`)
  const body = JSON.stringify(billingTopUpCheckoutStartSchema.parse({ ...selection, expectedActorId }))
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

/** Read only. The signed-in account must own the existing Checkout; the
 * browser's retained attempt ID has no authority to start or settle one. */
export async function readBillingTopUpCheckoutStatus(
  attempt: Pick<BillingTopUpCheckoutAttempt, 'workspaceId' | 'requestId'>, fetchImpl: typeof fetch = fetch,
): Promise<BillingTopUpCheckoutStatus> {
  const params = new URLSearchParams({ requestId: attemptId.parse(attempt.requestId) })
  const path = withBasePath(`/api/workspaces/${attemptId.parse(attempt.workspaceId)}/billing/top-up?${params}`)
  let response: Response
  try {
    response = await fetchImpl(path, { method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error' })
  } catch (cause) {
    throw Object.assign(new BillingManagementError('billingCheckoutPending', 0), { cause })
  }
  const payload = await response.json().catch(() => null)
  if (response.status !== 200) {
    const code = response.status >= 400 && response.status < 500 && typeof payload?.error === 'string'
      ? payload.error : 'billingCheckoutPending'
    throw new BillingManagementError(code, response.status)
  }
  const parsed = checkoutStatusResult.safeParse(payload)
  if (!parsed.success) throw new BillingManagementError('billingCheckoutPending', response.status)
  return parsed.data
}

import { createHmac, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { scheduledOccurrence } from './scheduled-occurrence'
import { readEnv } from '../env/server'
import { INTERNAL_PRODUCT_ORIGIN } from '../env/hosts'

const payload = z.record(z.string(), z.unknown())
const deliveryId = z.string().min(1).max(256)
export const automationDelivery = z.discriminatedUnion('source', [
  z.object({ source: z.literal('clock'), occurrence: scheduledOccurrence }),
  z.object({ source: z.literal('github'), deliveryId, event: z.string().min(1).max(100), payload }),
  z.object({ source: z.literal('linear'), deliveryId, payload }),
  z.object({ source: z.literal('slack'), payload }),
  z.object({ source: z.literal('webhook'), keyHash: z.string().regex(/^[a-f0-9]{64}$/), body: z.string().max(66_000), requestKey: deliveryId.optional() }),
])
export type AutomationDelivery = z.infer<typeof automationDelivery>
export const AUTOMATION_DELIVERY_PATH = '/eve/v1/mikka/automation-event'

function signature(secret: string, timestamp: string, body: string) {
  return createHmac('sha256', secret).update(`mikka-eve-automation-v1:${timestamp}:${body}`).digest()
}

export function verifyAutomationDelivery(body: string, proof: string | null, now = Date.now()) {
  const secret = readEnv('BETTER_AUTH_SECRET')
  const match = /^(\d{13})\.([a-f0-9]{64})$/.exec(proof ?? '')
  return Boolean(secret && match && Math.abs(now - Number(match[1])) <= 60_000 &&
    timingSafeEqual(signature(secret, match[1]!, body), Buffer.from(match[2]!, 'hex')))
}

export async function forwardAutomationDelivery<T>(input: AutomationDelivery): Promise<T> {
  const secret = readEnv('BETTER_AUTH_SECRET')
  if (!secret) throw new Error('eveAutomationUnavailable')
  const body = JSON.stringify(automationDelivery.parse(input))
  const timestamp = String(Date.now())
  const proof = `${timestamp}.${signature(secret, timestamp, body).toString('hex')}`
  if (input.source === 'clock' && readEnv('MIKKA_DEPLOYMENT_STAGE') === 'preview' && readEnv('MIKKA_EVE_SCHEDULE_PROOF_ENDPOINT')) {
    try {
      const { observeScheduledDelivery } = await import('./scheduled-delivery-evidence')
      await observeScheduledDelivery(input.occurrence.id, proof)
    } catch {
      // error-cause: missing observation must fail the private verifier, never the real clock dispatch.
    }
  }
  const { proxyEveRequest } = await import('../eve-service-proxy')
  const response = await proxyEveRequest(new Request(new URL(AUTOMATION_DELIVERY_PATH, INTERNAL_PRODUCT_ORIGIN), {
    method: 'POST', body, headers: { 'content-type': 'application/json',
      'x-mikka-automation-proof': proof },
  }), AUTOMATION_DELIVERY_PATH)
  if (response.status === 404 || response.status === 409) {
    const { ScheduleError } = await import('../schedules/contract')
    const reason = z.object({ error: z.string() }).parse(await response.json())
    throw new ScheduleError(reason.error, response.status)
  }
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error('eveAutomationUnavailable')
  }
  return await response.json() as T
}

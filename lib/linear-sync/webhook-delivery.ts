import { isLinearOAuthRevocation, type LinearDelivery } from './webhook'

/** Both signed entrypoints queue before acknowledging. The forwarder never owns revocation. */
export async function deliverLinearWebhook(delivery: LinearDelivery | undefined, source: 'direct' | 'forwarded') {
  if (delivery === undefined) return Response.json({ error: 'Invalid Linear webhook signature' }, { status: 401 })
  if (!delivery) return source === 'forwarded' ? Response.json({ queued: 0 }) : new Response(null)
  const { fireLinearAutomations } = await import('@/lib/schedules/runtime')
  let queued: number
  try { queued = await fireLinearAutomations(delivery.deliveryId, delivery.event) }
  catch { return Response.json({ error: 'Could not queue automations' }, { status: 503 }) }
  if (source === 'forwarded') return Response.json({ queued })
  if (!isLinearOAuthRevocation(delivery.event)) return Response.json({ disabled: true })
  try {
    const { processLinearOAuthRevocation } = await import('./oauth-revocation')
    await processLinearOAuthRevocation(delivery.event)
    return new Response(null)
  } catch {
    return Response.json({ error: 'Could not process revocation' }, { status: 503, headers: { 'retry-after': '60' } })
  }
}

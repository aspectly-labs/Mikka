import { withOwnedDeviceRoute } from '@/lib/device-authority-route'
import { RouteResponse } from '@/lib/server-runtime/server'
import { runCommandsAck } from '@mikka/protocol/device'
import { pool } from '@/lib/db'
import { ackCommands, actsAsLocalDevice } from '@/lib/device-link'


/** `POST /v1/devices/:deviceId/commands/ack`: messages the agent now holds. */
export const POST = withOwnedDeviceRoute(async (request, { caller, deviceId, device }) => {
  let raw: unknown
  try { raw = await request.json() } catch { return RouteResponse.json({ error: 'Invalid ack.' }, { status: 400 }) }
  const parsed = runCommandsAck.safeParse(raw)
  if (!parsed.success) return RouteResponse.json({ error: 'Invalid ack.' }, { status: 400 })
  if (parsed.data.threadCheckout) {
    if (!device.enabled || !await actsAsLocalDevice(caller, deviceId)) {
      return RouteResponse.json({ error: 'Forbidden' }, { status: 403 })
    }
  }
  await ackCommands(deviceId, parsed.data.delivered, parsed.data.refusedSteers)
  if (parsed.data.threadCheckout) {
    const { ackThreadCheckout } = await import('@/lib/threads/thread-checkout')
    await ackThreadCheckout(pool, {
      ownerId: caller.userId,
      deviceId,
      attemptId: parsed.data.threadCheckout.attemptId,
      state: parsed.data.threadCheckout.state,
    })
  }
  return new RouteResponse(null, { status: 204 })
})

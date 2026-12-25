import { withDeviceRoute } from '@/lib/device-route'
import { RouteResponse } from '@/lib/server-runtime/server'
import { runCommandsAck } from '@mikka/protocol/device'
import { ackCommands, authenticateDevice, ownsDevice } from '@/lib/device-link'


/** `POST /v1/devices/:deviceId/commands/ack`: messages the agent now holds. */
async function handlePOST(request: Request, { params }: { params: Promise<{ deviceId: string }> }) {
  const caller = await authenticateDevice(request)
  if (!caller) return RouteResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const { deviceId } = await params
  if (!await ownsDevice(deviceId, caller.userId)) return RouteResponse.json({ error: 'Unknown device.' }, { status: 404 })
  let raw: unknown
  try { raw = await request.json() } catch { return RouteResponse.json({ error: 'Invalid ack.' }, { status: 400 }) }
  const parsed = runCommandsAck.safeParse(raw)
  if (!parsed.success) return RouteResponse.json({ error: 'Invalid ack.' }, { status: 400 })
  await ackCommands(deviceId, parsed.data.delivered, parsed.data.refusedSteers)
  return new RouteResponse(null, { status: 204 })
}

export const POST = withDeviceRoute(handlePOST)

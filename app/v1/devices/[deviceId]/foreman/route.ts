import { deviceForemanRequest, deviceForemanResponses } from '@mikka/protocol/device'
import { ActionFailureError } from '@/lib/action-error'
import { withLocalDeviceRoute } from '@/lib/device-authority-route'
import { withRequestLog } from '@/lib/request-log'
import { RouteResponse } from '@/lib/server-runtime/server'
import { relayForeman } from '@/lib/threads/device-relay'

const json = (body: unknown, status = 200) => RouteResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } })

export const POST = withRequestLog('/v1/devices/[deviceId]/foreman', withLocalDeviceRoute(async (request, { caller, deviceId, device }) => {
  let body: unknown
  try { body = await request.json() }
  catch { return json({ error: 'Invalid JSON.' }, 400) }
  const parsed = deviceForemanRequest.safeParse(body)
  if (!parsed.success) return json({ error: 'Invalid request.' }, 400)
  const action = parsed.data
  if (!device.enabled) {
    if (action.action === 'finish' || action.action === 'stream') return json({ accepted: false })
    if (action.model !== null) return json({ error: 'Device disabled.' }, 409)
  }
  try {
    const reply = await relayForeman({ ownerId: caller.userId, tokenId: caller.tokenId, deviceId }, action)
    return json(deviceForemanResponses[action.action].parse(reply))
  } catch (error) {
    if (error instanceof ActionFailureError) return json({ error: error.code }, 409)
    throw error
  }
}, { requireEnabled: false, cacheControl: 'private, no-store' }))

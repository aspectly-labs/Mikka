import { withOwnedDeviceRoute } from '@/lib/device-authority-route'
import { RouteResponse } from '@/lib/server-runtime/server'
import { noteLogOutcome, withRequestLog } from '@/lib/request-log'


/**
 * `GET /v1/devices/:deviceId/fs/requests`: folder-browse requests queued for
 * this device. This app adds repositories by path, so the answer is always
 * empty and there is nothing to wait for.
 */
export const GET = withRequestLog('/v1/devices/[deviceId]/fs/requests', withOwnedDeviceRoute(async () => {
  noteLogOutcome('empty')
  return RouteResponse.json({ requests: [] })
}))

import { withOwnedDeviceRoute } from '@/lib/device-authority-route'
import { RouteResponse } from '@/lib/server-runtime/server'


/** `POST /v1/devices/:deviceId/fs/requests/:requestId`: the daemon's answer. */
export const POST = withOwnedDeviceRoute<{ deviceId: string; requestId: string }>(async () => new RouteResponse(null, { status: 204 }))

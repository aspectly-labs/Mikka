import { withOwnedDeviceRoute } from '@/lib/device-authority-route'
import { RouteResponse } from '@/lib/server-runtime/server'

/** Old device messages authenticate normally, but cannot restart a retired
 * model job. Stored turns and tool-scope checks remain compatibility data. */
export const POST = withOwnedDeviceRoute(async () => RouteResponse.json({ error: 'notEnabled' }, { status: 404 }))

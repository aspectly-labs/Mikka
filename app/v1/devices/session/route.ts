import { readUnderDeviceAuthority } from '@/lib/db'
import { withDeviceRoute } from '@/lib/device-route'
import { RouteResponse } from '@/lib/server-runtime/server'

/** Confirm who issued a device login without registering or moving a device.
 * The same read checks that the credential is still live for this owner. */
export const GET = withDeviceRoute(async () => {
  const ownerId = await readUnderDeviceAuthority<string>('SELECT "userId"', [])
  return RouteResponse.json({ ownerId }, { headers: { 'Cache-Control': 'private, no-store' } })
})

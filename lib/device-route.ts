import { CLIENT_VERSION_HEADER } from '@mikka/protocol/version'
import { daemonRequestTooOld, daemonUpgradeResponse, deviceSessionSupported } from './daemon-release'
import {
  authenticateDevice,
  authorizeLocalDevice,
  requireOwnedDevice,
  type DeviceCaller,
  type OwnedDevice,
} from './device-link'
import { deviceRequestCaller } from './device-request-context'
import { withDeviceDatabaseAuthority, withDeviceUnitFence, isDeviceAuthorityRevoked, isDeviceAuthorityError } from './db/device-scope'
import { deploymentSwitch } from './deployment-switches'
import { isCloudEdition } from './edition'

/** Self-hosted devices can keep file transfers on their authenticated API,
 * including when that server uses a private, administrator-owned bucket. */
export function bufferedDeviceTransfer(request: Request) {
  return !isCloudEdition() && new URL(request.url).searchParams.get('transfer') === 'buffered'
}

type DeviceRouteContext<Params extends { deviceId: string } = { deviceId: string }> = {
  params: Promise<Params>
}

type OwnedDeviceRouteContext<Params extends { deviceId: string } = { deviceId: string }> = {
  caller: DeviceCaller
  deviceId: string
  device: OwnedDevice
  params: Params
}

type LocalDeviceRouteContext<Params extends { deviceId: string } = { deviceId: string }> =
  OwnedDeviceRouteContext<Params> & { actsAsLocal: true }

type OwnedDeviceRouteOptions = {
  cacheControl?: string
}

type LocalDeviceRouteOptions = OwnedDeviceRouteOptions & {
  requireEnabled?: boolean
  disabledStatus?: 403 | 409
}

function deviceJson(body: unknown, status: number, cacheControl?: string): Response {
  return Response.json(body, cacheControl ? { status, headers: { 'Cache-Control': cacheControl } } : { status })
}

function deviceRouteGuard<Args extends unknown[]>(
  handler: (request: Request, caller: DeviceCaller, ...args: Args) => Promise<Response>,
) {
  return async (request: Request, ...args: Args): Promise<Response> => {
    const unauthorized = () => Response.json({ error: 'Unauthorized' }, { status: 401, headers: { 'Cache-Control': 'no-store' } })
    const caller = await authenticateDevice(request)
    if (!caller) return unauthorized()
    // Authentication remains first: updating alone must not revive a revoked
    // credential. Conversely, a fresh login must not admit an old binary, and
    // nothing (an update command, a leased run) is served to one (decision
    // 2026-11-17-2215): the person updates the daemon and signs in again.
    if (!deviceSessionSupported(request) || daemonRequestTooOld(request.headers.get(CLIENT_VERSION_HEADER), Boolean(caller.scopeDeviceId && caller.scopeWorkspaceId))) return daemonUpgradeResponse()
    try {
      const run = () => deviceRequestCaller.run(caller, () => handler(request, caller, ...args))
      // One fence per burst of statements (lib/db/device-scope.ts) unless its kill switch is on: then one per statement.
      return deploymentSwitch('deviceUnitFence') ? await withDeviceUnitFence(caller, run) : await withDeviceDatabaseAuthority(caller, run)
    } catch (error) {
      if (isDeviceAuthorityRevoked(error)) return unauthorized()
      // No fence connection: refuse rather than run unfenced. The daemon backs off on 5xx and keeps its session.
      if (isDeviceAuthorityError(error)) return Response.json({ error: 'deviceAuthorityUnavailable' }, { status: 503, headers: { 'Cache-Control': 'no-store', 'Retry-After': '2' } })
      throw error
    }
  }
}

/** Reuse each statement/transaction's write connection for the credential
 * lock. Long polls recheck whenever they query; no lock spans a wait or body.
 * Every handler's first database statement takes that lock before it acts, so
 * there is no separate check up front (it cost five statements per request).
 * So a handler must not call out, issue a credential (GitHub token, policy
 * snapshot, subscription lease) or write anything before its first database
 * statement; lib/device-route-fence.db.test.ts runs every route with a revoked
 * token to hold that. */
export function withDeviceRoute<Args extends unknown[]>(handler: (request: Request, ...args: Args) => Promise<Response>) {
  return deviceRouteGuard<Args>((request, _caller, ...args) => handler(request, ...args))
}

/** Authenticated device route enforcing owned-device authorization inside the DB fence. */
export function withOwnedDeviceRoute<Params extends { deviceId: string } = { deviceId: string }>(
  handler: (request: Request, context: OwnedDeviceRouteContext<Params>) => Promise<Response>,
  options: OwnedDeviceRouteOptions = {},
) {
  return deviceRouteGuard(async (request: Request, caller: DeviceCaller, context: DeviceRouteContext<Params>) => {
    const params = await context.params
    const { deviceId } = params
    const device = await requireOwnedDevice(caller, deviceId)
    if (!device) return deviceJson({ error: 'Unknown device.' }, 404, options.cacheControl)
    return handler(request, { caller, deviceId, device, params })
  })
}

/** Authenticated local-device route enforcing ownership, paired local identity, and optional enabled state inside the DB fence. */
export function withLocalDeviceRoute<Params extends { deviceId: string } = { deviceId: string }>(
  handler: (request: Request, context: LocalDeviceRouteContext<Params>) => Promise<Response>,
  options: LocalDeviceRouteOptions = {},
) {
  const { requireEnabled = true, disabledStatus = 409, cacheControl } = options
  return deviceRouteGuard(async (request: Request, caller: DeviceCaller, context: DeviceRouteContext<Params>) => {
    const params = await context.params
    const { deviceId } = params
    const auth = await authorizeLocalDevice(caller, deviceId, { requireEnabled, requireLocalIdentity: true })
    if (!auth.ok) {
      if (auth.reason === 'device_disabled') return deviceJson({ error: 'Device disabled.' }, disabledStatus, cacheControl)
      return deviceJson({ error: 'Unknown device.' }, 404, cacheControl)
    }
    return handler(request, { caller, deviceId, device: auth.device, actsAsLocal: true, params })
  })
}

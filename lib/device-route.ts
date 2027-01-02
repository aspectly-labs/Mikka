import { CLIENT_VERSION_HEADER } from '@mikka/protocol/version'
import { daemonRequestTooOld, daemonUpgradeResponse, deviceSessionSupported } from './daemon-release'
import { authenticateDevice, type DeviceCaller } from './device-link'
import { deviceRequestCaller } from './device-request-context'
import { withDeviceDatabaseAuthority, withDeviceUnitFence, isDeviceAuthorityRevoked, isDeviceAuthorityError } from './db/device-scope'
import { deploymentSwitch } from './deployment-switches'
import { isCloudEdition } from './edition'

/** Self-hosted devices can keep file transfers on their authenticated API,
 * including when that server uses a private, administrator-owned bucket. */
export function bufferedDeviceTransfer(request: Request) {
  return !isCloudEdition() && new URL(request.url).searchParams.get('transfer') === 'buffered'
}

export function deviceRouteGuard<Args extends unknown[]>(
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

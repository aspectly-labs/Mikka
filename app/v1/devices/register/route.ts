import { daemonRequestTooOld, daemonUpgradeResponse } from '@/lib/daemon-release'
import { withDeviceRoute } from '@/lib/device-route'
import { RouteResponse } from '@/lib/server-runtime/server'
import { eq, sql } from 'drizzle-orm'
import { deviceRegistration } from '@mikka/protocol/device'
import { db, pool } from '@/lib/db'
import { registeredForemanModel } from '@/lib/threads/device-models'
import { ensureDeviceAgents } from '@/lib/device-agents'
import { devices } from '@/lib/db/schema'
import { authenticateDevice, linkDeviceToken, WORKSPACE_ID } from '@/lib/device-link'
import { daemonTraceSettings } from '@/lib/tracing/config'
import { ownerListChanged } from '@/lib/live/lists'


/**
 * `POST /v1/devices/register`: the daemon's first call, and its re-register
 * after a restart. A `deviceId` the caller already owns keeps that id, so the
 * runs pinned to it survive; any other id, including a device the person
 * removed in settings, becomes a new device. The credential is recorded as
 * the device's, so removing the device revokes it.
 */
async function handlePOST(request: Request) {
  const caller = await authenticateDevice(request)
  if (!caller) return RouteResponse.json({ error: 'Unauthorized' }, { status: 401 })
  let raw: unknown
  try { raw = await request.json() } catch { return RouteResponse.json({ error: 'Invalid registration.' }, { status: 400 }) }
  const parsed = deviceRegistration.safeParse(raw)
  if (!parsed.success) return RouteResponse.json({ error: 'Invalid registration.' }, { status: 400 })
  const info = parsed.data
  // Also verify registration metadata: a newer/missing transport header cannot
  // turn an old client into an admitted device.
  if (daemonRequestTooOld(info.daemonVersion, Boolean(caller.scopeDeviceId && caller.scopeWorkspaceId))) return daemonUpgradeResponse()
  const now = new Date()
  const tracing = daemonTraceSettings()
  const fields = {
    deviceType: info.deviceType ?? 'laptop',
    hostname: info.hostname ?? null, platform: info.platform, arch: info.arch,
    daemonVersion: info.daemonVersion, protocolVersion: info.protocolVersion,
    computerUse: info.computerUse ?? { installed: false, version: null },
    harnesses: info.harnesses, lastSeenAt: now, updatedAt: now,
  }
  if (info.deviceId && await linkDeviceToken(caller, info.deviceId)) {
    // A name the person chose in settings outlives the daemon's hostname.
    await db.update(devices).set({ ...fields, name: sql`CASE WHEN ${devices.nameLocked} THEN ${devices.name} ELSE ${info.name} END` }).where(eq(devices.id, info.deviceId))
    await ensureDeviceAgents(pool, caller.userId, info.deviceId, info.harnesses)
    await ownerListChanged(db, caller.userId, ['device_list'])
    return RouteResponse.json({ deviceId: info.deviceId, ownerId: caller.userId,
      foremanModel: await registeredForemanModel(pool,caller.userId,info.deviceId), workspaceId: caller.scopeWorkspaceId ?? WORKSPACE_ID, ...(tracing ? { tracing } : {}) })
  }
  if (caller.scopeDeviceId) return RouteResponse.json({ error: 'Cloud device is unavailable.' }, { status: 403 })
  const deviceId = crypto.randomUUID()
  await db.insert(devices).values({ id: deviceId, ownerId: caller.userId, name: info.name, ...fields })
  await linkDeviceToken(caller, deviceId)
  await ensureDeviceAgents(pool, caller.userId, deviceId, info.harnesses)
  await ownerListChanged(db, caller.userId, ['device_list'])
  return RouteResponse.json({ deviceId, ownerId: caller.userId, foremanModel: null, workspaceId: caller.scopeWorkspaceId ?? WORKSPACE_ID, ...(tracing ? { tracing } : {}) })
}

export const POST = withDeviceRoute(handlePOST)

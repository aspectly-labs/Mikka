import { authorizeLocalDevice, requireOwnedDevice, type DeviceCaller, type OwnedDevice } from './device-link'
import { deviceRouteGuard } from './device-route'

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

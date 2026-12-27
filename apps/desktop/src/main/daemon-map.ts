import { loadDeviceStatusFile } from '@mikka/daemon/device-status'
import type { DaemonStatus } from '@mikka/protocol/daemon'
import type { LocalDevice } from '@mikka/protocol/bridge'

export const OFFLINE_DEVICE: LocalDevice = Object.freeze({
  status: 'offline',
  deviceId: null,
  workspaceId: null,
  signedIn: false,
  server: null,
})

/**
 * Offline identity main may expose from the daemon-owned non-secret status
 * file. Unexpected credential-shaped fields never cross IPC.
 */
export function offlineLocalDevice(raw: unknown): LocalDevice {
  const device = loadDeviceStatusFile(raw)
  return {
    status: 'offline',
    deviceId: device.deviceId ?? null,
    workspaceId: device.workspaceId ?? null,
    signedIn: device.signedIn === true,
    server: null,
  }
}

export function toLocalDevice(status: DaemonStatus): LocalDevice {
  return {
    status: 'online',
    deviceId: status.deviceId,
    workspaceId: status.workspaceId,
    signedIn: status.signedIn,
    server: status.server,
  }
}

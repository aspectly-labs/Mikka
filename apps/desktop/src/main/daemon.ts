import { connectDaemonInDataDir, isNoDaemon } from '@mikka/daemon/client'
import type { LocalDevice } from '@mikka/protocol/bridge'
import { unknownQuotaReport, type QuotaSnapshotReport } from '@mikka/protocol/quota'

import { OFFLINE_DEVICE, daemonBelongsTo, toLocalDevice } from './daemon-map'
import { daemonDataDir } from './daemon-profile'
import { watchDaemonRunActivity, type DaemonRunActivityWatch } from './daemon-run-activity'
import type { DesktopScope } from './server-policy'

const CLIENT = { name: 'mikka-desktop', version: __MIKKA_APP_VERSION__ }

/** A passive status file cannot establish which signed-in account owns a device. */
export async function localDeviceStatus(scope: DesktopScope): Promise<LocalDevice> {
  try {
    const client = await connectDaemonInDataDir(daemonDataDir(scope), CLIENT)
    try {
      const status = await client.request('daemon.status')
      return daemonBelongsTo(status, scope) ? toLocalDevice(status) : OFFLINE_DEVICE
    } finally { client.close() }
  } catch { return OFFLINE_DEVICE }
}

export async function localQuota(scope: DesktopScope): Promise<QuotaSnapshotReport> {
  try {
    const client = await connectDaemonInDataDir(daemonDataDir(scope), CLIENT)
    try {
      const status = await client.request('daemon.status')
      if (!daemonBelongsTo(status, scope)) return unknownQuotaReport()
      const report = await client.request('quota.snapshot')
      const after = await client.request('daemon.status')
      if (daemonBelongsTo(after, scope) && after.deviceId === status.deviceId) return report
    } finally { client.close() }
  } catch (error) {
    if (!isNoDaemon(error)) console.warn('Desktop quota unavailable', error instanceof Error ? error.name : 'unknown')
  }
  return unknownQuotaReport()
}

export function watchLocalRunActivity(scope: DesktopScope, setActive: (active: boolean) => void): DaemonRunActivityWatch {
  const directory = daemonDataDir(scope)
  return watchDaemonRunActivity(directory, async () => {
    const client = await connectDaemonInDataDir(directory, CLIENT)
    try {
      if (daemonBelongsTo(await client.request('daemon.status'), scope)) return client
      throw new Error('Device account changed')
    } catch (error) { client.close(); throw error }
  }, setActive)
}

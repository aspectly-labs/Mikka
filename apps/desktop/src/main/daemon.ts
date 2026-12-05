// Reads the daemon on this computer over its local socket. The daemon owns
// the device credential; this module only reports what the UI may know.

import { readFile } from 'node:fs/promises'

import { connectDaemonInDataDir } from '@mikka/daemon/client'
import { defaultDataDir, daemonPaths } from '@mikka/daemon/paths'
import type { LocalDevice } from '@mikka/protocol/bridge'
import type { QuotaSnapshotReport } from '@mikka/protocol/quota'
import { unknownQuotaReport } from '@mikka/protocol/quota'

import { OFFLINE_DEVICE, offlineLocalDevice, toLocalDevice } from './daemon-map'
import { watchDaemonRunActivity, type DaemonRunActivityWatch } from './daemon-run-activity'

const CLIENT = { name: 'mikka-desktop', version: __MIKKA_APP_VERSION__ }
const FLAVOR = __MIKKA_FLAVOR__

function dataDir(): string {
  return defaultDataDir(FLAVOR)
}

export async function localDeviceStatus(): Promise<LocalDevice> {
  try {
    const client = await connectDaemonInDataDir(dataDir(), CLIENT)
    try {
      return toLocalDevice(await client.request('daemon.status'))
    } finally {
      client.close()
    }
  } catch {
    try {
      const file = await readFile(daemonPaths(dataDir()).deviceStatus, 'utf8')
      return offlineLocalDevice(JSON.parse(file))
    } catch {
      return OFFLINE_DEVICE
    }
  }
}

export async function localQuota(): Promise<QuotaSnapshotReport> {
  try {
    const client = await connectDaemonInDataDir(dataDir(), CLIENT)
    try {
      return await client.request('quota.snapshot')
    } finally {
      client.close()
    }
  } catch {
    return unknownQuotaReport()
  }
}

export function watchLocalRunActivity(setActive: (active: boolean) => void): DaemonRunActivityWatch {
  const directory = dataDir()
  return watchDaemonRunActivity(directory, () => connectDaemonInDataDir(directory, CLIENT), setActive)
}

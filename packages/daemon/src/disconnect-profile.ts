import { existsSync } from 'node:fs'
import { canonicalDeviceServer } from './device-server'
import { loadDeviceFile, writeDeviceStatusSnapshot } from './device-file'
import { readJson, writeJsonAtomic } from './fs-util'
import { acquireLock, DaemonAlreadyRunningError } from './lock'
import { daemonPaths, DAEMON_VERSION } from './paths'
import { connectDaemonInDataDir, isNoDaemon } from './rpc/client'

type Profile = { dataDir: string; serverUrl: string; ownerId: string }

async function disconnectRunning({ dataDir, serverUrl, ownerId }: Profile) {
  let client
  try { client = await connectDaemonInDataDir(dataDir, { name: 'mikka-cli', version: DAEMON_VERSION }) }
  catch (error) {
    if (isNoDaemon(error)) return
    throw error
  }
  let timeout: NodeJS.Timeout | undefined
  try {
    await client.request('device.clearCredential', { expected: { serverUrl, ownerId } })
    const closed = new Promise<void>((resolve, reject) => {
      client.onClose(resolve)
      timeout = setTimeout(() => reject(new Error('localDaemonStopTimeout')), 20_000)
    })
    await Promise.all([client.request('daemon.drain'), closed])
  } finally {
    clearTimeout(timeout)
    client.close()
  }
}

/** Sign-out races with startup and the service manager. Acknowledge it only
 * once the old session is closed and no saved bearer can bring it back. */
export async function disconnectDeviceProfile(profile: Profile) {
  const { dataDir, ownerId } = profile
  const serverUrl = canonicalDeviceServer(profile.serverUrl)
  if (!ownerId.trim() || !dataDir) throw new Error('localDeviceMismatch')
  if (!existsSync(dataDir)) return
  const paths = daemonPaths(dataDir)
  for (let attempt = 0; ; attempt++) {
    await disconnectRunning({ dataDir, serverUrl, ownerId })
    let release
    try { release = await acquireLock(dataDir, paths.lock, undefined, { socketPath: paths.socket }) }
    catch (error) {
      if (error instanceof DaemonAlreadyRunningError && attempt === 0) continue
      throw error
    }
    try {
      if (!existsSync(paths.device)) return
      const raw = readJson(paths.device)
      if (!raw) throw new Error('localSettingsInvalid')
      const previous = loadDeviceFile(raw)
      if (previous.credential && (previous.serverUrl !== serverUrl || previous.ownerId !== ownerId)) throw new Error('localDeviceMismatch')
      const device = { ...previous, credential: undefined }
      if (previous.credential) writeJsonAtomic(paths.device, device)
      const error = writeDeviceStatusSnapshot(paths.deviceStatus, device)
      if (error) throw error
      return
    } finally { await release() }
  }
}

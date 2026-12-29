// After the app starts (and so after every desktop update), the daemon on this
// computer is asked to update itself. The daemon owns the update: it checks the
// release, waits until no run is active, installs through its own service npm
// and reports a failure in Settings › Devices (updateFailure). The app never
// installs anything and only reaches its own flavor's data dir.

import { connectDaemonInDataDir } from '@mikka/daemon/client'
import { defaultDataDir } from '@mikka/daemon/paths'
import type { Flavor } from '@mikka/protocol/bridge'
import type { DaemonRpcResult } from '@mikka/protocol/daemon'

export type DaemonUpdateConnect = (dataDir: string) => Promise<{
  request(method: 'daemon.update'): Promise<DaemonRpcResult<'daemon.update'>>
  close(): void
}>

export async function updateLocalDaemon(flavor: Flavor, options: {
  connect: DaemonUpdateConnect
  env?: NodeJS.ProcessEnv
}): Promise<void> {
  const client = await options.connect(defaultDataDir(flavor, options.env))
  try {
    await client.request('daemon.update')
  } finally {
    client.close()
  }
}

export function connectForUpdate(client: { name: string; version: string }): DaemonUpdateConnect {
  return dataDir => connectDaemonInDataDir(dataDir, client)
}

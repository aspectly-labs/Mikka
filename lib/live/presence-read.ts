import { runtimeEnv } from '@/lib/env/server'
import { devicePresenceGrant } from '@mikka/protocol/device-presence'
import { liveGatewayConfig } from './scope'
import type { ListLiveRead } from './list-read'
import type { PresenceDevice } from '@mikka/protocol/live-presence'

/** Reuse the home and owned device rows from the ordinary authenticated read.
 * Missing transport/proof stays explicit so a newer client retains fallback. */
export function withDevicePresence(live: ListLiveRead, devices: PresenceDevice[], env: Readonly<Record<string, string | undefined>> = runtimeEnv(), now = Date.now()): ListLiveRead {
  if (!devices.length) return live
  const config = liveGatewayConfig(env)
  return { ...live, presence: config && live.workspaceId
    ? devicePresenceGrant({ ownerId: live.ownerId, workspaceId: live.workspaceId }, devices, config.secret, now)
    : null }
}

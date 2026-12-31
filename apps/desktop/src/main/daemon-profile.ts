import { accountDataDir } from '@mikka/daemon/paths'
import type { Flavor } from '@mikka/protocol'

import { canonicalServerUrl } from './server-discovery'

export function daemonDataDir(
  scope: { serverUrl: string, ownerId: string },
  flavor: Flavor = __MIKKA_FLAVOR__
): string {
  return accountDataDir(flavor, canonicalServerUrl(scope.serverUrl), scope.ownerId)
}

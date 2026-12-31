import { localDeviceAccount } from '@mikka/protocol/bridge'
import { localSetupAction, localSetupNeedsOwnership } from '../../../../lib/local-device-setup'
import type { BridgeOptions } from './bridge'
import type { LocalInstaller } from './ssh-install'
import { sameAccount } from './server-policy'

export function deviceEnrollment(fetcher: (path: string, init: RequestInit) => Promise<Response>, origin: string | (() => string)) {
  const owner = localDeviceAccount.pick({ ownerId: true })
  const read = async (view: 'owner' | 'devices' | 'token', signal?: AbortSignal) => {
    const path = '/api/devices/enrollment' + (view === 'owner' ? '?view=owner' : '')
    const response = await fetcher(path, view === 'token'
      ? { method: 'POST', headers: { origin: typeof origin === 'function' ? origin() : origin }, redirect: 'error', signal }
      : { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(10_000) })
    if (!response.ok) throw new Error('Sign in to register a device')
    return response.json()
  }
  return {
    localOwner: async () => owner.parse(await read('owner')),
    localAccount: async () => localDeviceAccount.parse(await read('devices')),
    mintEnrollment: async (signal: AbortSignal) => (await read('token', signal) as { token: string }).token,
  }
}

// Serialize admission so a queued request sees the current daemon and signed-in account.
export function localSetupController(installer: LocalInstaller, options: Pick<BridgeOptions, 'localDevice' | 'localOwner' | 'localAccount'> & Partial<Pick<BridgeOptions, 'scope'>>) {
  let pending = Promise.resolve()
  return () => {
    const scope = options.scope?.()
    const check = () => {
      if (options.scope && !sameAccount(scope ?? null, options.scope())) throw new Error('Signed-in account changed')
    }
    const result = pending.then(async () => {
      check()
      const device = await options.localDevice()
      check()
      const account = localSetupNeedsOwnership(device) ? await options.localAccount() : null
      const action = localSetupAction(device, account?.deviceIds ?? [])
      if (action === 'none' && !account) return null
      const { ownerId } = account ?? await options.localOwner()
      check()
      if (scope && scope.ownerId !== ownerId) throw new Error('Signed-in account changed')
      return installer.start(ownerId, action)
    })
    pending = result.then(() => undefined, () => undefined)
    return result
  }
}

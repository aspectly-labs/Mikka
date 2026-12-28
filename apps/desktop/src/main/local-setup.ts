import { localDeviceAccount, type LocalDeviceAccount } from '@mikka/protocol/bridge'
import type { LocalInstaller } from './ssh-install'

export function deviceEnrollment(fetcher: (path: string, init: RequestInit) => Promise<Response>, origin: string) {
  const owner = localDeviceAccount.pick({ ownerId: true })
  const read = async (view: 'owner' | 'devices' | 'token') => {
    const path = '/api/devices/enrollment' + (view === 'owner' ? '?view=owner' : '')
    const response = await fetcher(path, view === 'token'
      ? { method: 'POST', headers: { origin }, redirect: 'error' }
      : { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(10_000) })
    if (!response.ok) throw new Error('Sign in to register a device')
    return response.json()
  }
  return {
    localOwner: async () => owner.parse(await read('owner')),
    localAccount: async () => localDeviceAccount.parse(await read('devices')),
    mintEnrollment: async () => (await read('token') as { token: string }).token,
  }
}

/** Main owns the account key. A workspace change is the same account; A→B→A
 * is three setup contexts, even while the Electron process stays alive. */
export function localSetupController(installer: LocalInstaller, account: () => Promise<Pick<LocalDeviceAccount, 'ownerId'>>) {
  let autoOwner: string | null = null
  let pending = Promise.resolve()
  return (action: 'install' | 'repair') => {
    const result = pending.then(async () => {
      const { ownerId } = await account()
      const active = installer.state()
      if (autoOwner === ownerId && active?.status !== 'failed') return active
      if (active?.status === 'running') await installer.cancel(active.id)
      const started = await installer.start(ownerId, action)
      autoOwner = ownerId
      return started
    })
    pending = result.then(() => undefined, () => undefined)
    return result
  }
}

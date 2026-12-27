import { localDeviceAccount, type LocalDeviceAccount } from '@mikka/protocol/bridge'
import type { SshInstaller } from './ssh-install'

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
export function localSetupController(installer: Pick<SshInstaller, 'state' | 'cancel' | 'beginLocal' | 'repairLocal' | 'restartLocal'>, account: () => Promise<Pick<LocalDeviceAccount, 'ownerId'>>) {
  let autoOwner: string | null = null
  let pending = Promise.resolve()
  const run = <T>(action: () => Promise<T>): Promise<T> => {
    const result = pending.then(action)
    pending = result.then(() => undefined, () => undefined)
    return result
  }
  const start = async (action: 'install' | 'repair' | 'restart', automatic: boolean) => {
    const current = await account()
    if (automatic && autoOwner === current.ownerId) return installer.state()
    const active = installer.state()
    if (autoOwner && autoOwner !== current.ownerId && active && (active.status === 'running' || active.status === 'fingerprint')) await installer.cancel(active.id)
    autoOwner = current.ownerId
    try {
      return action === 'repair' ? await installer.repairLocal(current.ownerId) : action === 'restart' ? await installer.restartLocal(current.ownerId) : await installer.beginLocal(current.ownerId)
    } catch (error) { autoOwner = null; throw error }
  }
  return {
    automatic: (action: 'install' | 'repair') => run(() => start(action, true)),
    install: () => run(() => start('install', false)),
    restart: () => run(() => start('restart', false)),
  }
}

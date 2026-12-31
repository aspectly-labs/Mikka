import { app, powerSaveBlocker, shell } from 'electron'
import { join } from 'node:path'
import { z } from 'zod'
import { unknownQuotaReport } from '@mikka/protocol/quota'
import { AppSettings } from './app-settings'
import type { BundledAuth } from './bundled-auth'
import { localDeviceStatus, localQuota, watchLocalRunActivity } from './daemon'
import { OFFLINE_DEVICE } from './daemon-map'
import { daemonDataDir } from './daemon-profile'
import { connectForUpdate, updateLocalDaemon } from './daemon-update'
import { deviceEnrollment } from './local-setup'
import { officialAccount, sameAccount, type DesktopScope } from './server-policy'
import { createDesktopShellBridge } from './shell-open'
import type { DesktopTelemetry } from './telemetry'
import type { Updates } from './updates'

const deviceRepositoriesSchema = z.object({
  repositories: z.array(z.object({ localPath: z.string().nullable().optional() })).default([]),
})

async function resolveAllowedLocalRoots(auth: () => BundledAuth | null): Promise<string[]> {
  const scope = auth()?.account() ?? null
  if (!scope) return []
  const roots = [join(daemonDataDir(scope), 'worktrees')]
  const device = await localDeviceStatus(scope)
  const currentAuth = auth()
  if (!device.deviceId || !currentAuth || !sameAccount(scope, currentAuth.account())) return roots
  try {
    const response = await currentAuth.request(`/api/devices/${encodeURIComponent(device.deviceId)}/repositories`, {
      cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5_000),
    })
    if (!response.ok || !sameAccount(scope, auth()?.account() ?? null)) return []
    const parsed = deviceRepositoriesSchema.safeParse(await response.json())
    if (parsed.success) {
      for (const repo of parsed.data.repositories) if (repo.localPath) roots.push(repo.localPath)
    }
  } catch (error) {
    console.warn('Enrolled repository roots unavailable', error instanceof Error ? error.name : 'unknown')
  }
  return sameAccount(scope, auth()?.account() ?? null) ? roots : []
}

/** Only the elected server's human login can activate a native profile. */
export function desktopProfiles(options: {
  auth(): BundledAuth | null
  telemetry(): DesktopTelemetry | null
  updates: Pick<Updates, 'setEnabled'>
  tray(enabled: boolean): void
  disconnect(scope: DesktopScope & { dataDir: string }): Promise<void>
}) {
  const current = () => options.auth()?.account() ?? null
  const enrollment = deviceEnrollment((path, init) => {
    const auth = options.auth()
    if (!auth?.account()) throw new Error('Sign in to register a device')
    return auth.request(path, init)
  }, () => {
    const scope = current()
    if (!scope) throw new Error('Sign in to register a device')
    return new URL(scope.serverUrl).origin
  })
  const settings = new AppSettings(join(app.getPath('userData'), 'app-settings.json'), {
    loginSupported: process.platform === 'darwin' || process.platform === 'win32',
    getLogin: () => app.getLoginItemSettings().openAtLogin,
    setLogin: openAtLogin => app.setLoginItemSettings({ openAtLogin }),
    tray: options.tray,
    block: () => powerSaveBlocker.start('prevent-app-suspension'),
    unblock: id => powerSaveBlocker.stop(id),
  })
  let runActivity: ReturnType<typeof watchLocalRunActivity> | undefined

  async function verifiedAccount(): Promise<DesktopScope | null> {
    const scope = current()
    if (!scope) return null
    try {
      const { ownerId } = await enrollment.localOwner()
      return scope.ownerId === ownerId && sameAccount(scope, current()) ? scope : null
    } catch (error) {
      console.warn('Device owner confirmation unavailable', error instanceof Error ? error.name : 'unknown')
      return null
    }
  }

  function stop() {
    options.telemetry()?.scopeChanged()
    options.updates.setEnabled(false)
    runActivity?.close()
    runActivity = undefined
    settings.setActive(false)
  }

  const allowedLocalRoots = () => resolveAllowedLocalRoots(options.auth)

  return {
    bridge: {
      appSettings: settings,
      scope: current,
      localResources: app.isPackaged ? join(process.resourcesPath, 'mikka-local') : undefined,
      ...enrollment,
      localDevice: async () => {
        const scope = current()
        if (!scope) return OFFLINE_DEVICE
        const device = await localDeviceStatus(scope)
        return sameAccount(scope, current()) ? device : OFFLINE_DEVICE
      },
      quota: async () => {
        const scope = await verifiedAccount()
        if (!scope) return unknownQuotaReport()
        const report = await localQuota(scope)
        return sameAccount(scope, current()) ? report : unknownQuotaReport()
      },
      shell: createDesktopShellBridge({
        allowedRoots: allowedLocalRoots,
        reveal: target => { shell.showItemInFolder(target) },
      }),
    },
    verifiedAccount,
    refresh: () => runActivity?.refresh(),
    close: () => runActivity?.close(),
    async retire(scope: DesktopScope, stopInstaller: () => Promise<void>) {
      stop()
      await stopInstaller()
      await options.disconnect({ ...scope, dataDir: daemonDataDir(scope) })
    },
    apply() {
      stop()
      const scope = current()
      settings.select(scope)
      if (!scope) return
      runActivity = watchLocalRunActivity(scope, active => {
        if (sameAccount(scope, current())) settings.setActive(active)
      })
      const official = officialAccount(scope)
      options.updates.setEnabled(official)
      if (app.isPackaged && __MIKKA_FLAVOR__ !== 'dev' && official) {
        void updateLocalDaemon(daemonDataDir(scope), {
          connect: connectForUpdate({ name: 'mikka-desktop', version: __MIKKA_APP_VERSION__ }),
          active: () => sameAccount(scope, current()),
        }).then(() => runActivity?.refresh())
      }
    },
  }
}

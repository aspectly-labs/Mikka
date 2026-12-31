// The IPC surface the preload exposes. Main trusts only the app's main frame
// and validates every payload inside the handler it calls.

import { ipcMain, type IpcMainInvokeEvent } from 'electron'

import type { LocalDevice, LocalDeviceAccount } from '@mikka/protocol/bridge'
import { IPC } from '@mikka/protocol/ipc'
import type { QuotaSnapshotReport } from '@mikka/protocol/quota'

import type { NotificationCenter } from './notification-center'
import { LocalInstaller } from './ssh-install'
import type { Updates } from './updates'
import { trustedIpcSender } from './security'
import { localSetupController } from './local-setup'
import { daemonDataDir } from './daemon-profile'
import type { DesktopScope } from './server-policy'

export interface BridgeOptions {
  rendererUrl: string
  scope(): DesktopScope | null
  localResources?: string
  /** The desktop's flavor: 添加这台电脑 installs the matching daemon. */
  flavor?: 'prod' | 'dev'
  mintEnrollment(signal: AbortSignal): Promise<string>
  openExternal(url: string): Promise<void>
  localDevice(): Promise<LocalDevice>
  pickRepo?(): Promise<import('@mikka/protocol/bridge').PickRepoResult>
  localAccount(): Promise<LocalDeviceAccount>
  localOwner(): Promise<Pick<LocalDeviceAccount, 'ownerId'>>
  quota(): Promise<QuotaSnapshotReport>
  notifications: NotificationCenter
  /** Opens the OS notification settings for Mikka (the page's "notifications are off" banner). */
  openNotificationSettings?(): Promise<void>
  /** The page's waiting count and recent threads for the tray menu (validated in main). */
  appSettings?: Pick<import('./app-settings').AppSettings, 'read' | 'write'>
  updateTray?(state: unknown): void
  shell?: {
    openInEditor(input: unknown): Promise<import('@mikka/protocol/bridge').DesktopShellResult>
    openInTerminal(input: unknown): Promise<import('@mikka/protocol/bridge').DesktopShellResult>
    revealPath(input: unknown): Promise<import('@mikka/protocol/bridge').DesktopShellResult>
  }
  consumePendingClick(): string | null
  updates: Pick<Updates, 'ready' | 'install'>
  /** The page saw a minimum desktop version above this build; main checks the server itself. */
  requireUpdate(): Promise<void>
}

export function registerBridge(options: BridgeOptions): () => Promise<void> {
  const trusted = (event: IpcMainInvokeEvent): boolean => {
    const frame = event.senderFrame
    return trustedIpcSender(frame, options.rendererUrl)
  }

  function handle(channel: string, run: (...args: unknown[]) => unknown): void {
    ipcMain.handle(channel, (event, ...args: unknown[]) => {
      if (!trusted(event)) throw new Error('untrusted IPC sender')
      return run(...args)
    })
  }

  const installer = new LocalInstaller(ownerId => {
    const scope = options.scope()
    if (!scope || scope.ownerId !== ownerId) return null
    return { ...scope, dataDir: daemonDataDir(scope), resources: options.localResources }
  }, options.mintEnrollment, async (deviceId, ownerId) => {
    const device = await options.localDevice()
    if (device.deviceId !== deviceId) return false
    const current = await options.localAccount()
    if (current.ownerId !== ownerId) throw new Error('Signed-in account changed')
    return current.deviceIds.includes(deviceId)
  }, options.flavor)
  handle(IPC.sshState, () => installer.state())
  handle(IPC.sshAutoLocal, localSetupController(installer, options))
  handle(IPC.sshCancel, id => {
    if (typeof id !== 'string') throw new Error('Invalid installation id')
    return installer.cancel(id)
  })
  handle(IPC.appOpenExternal, url => options.openExternal(typeof url === 'string' ? url : ''))
  handle(IPC.appUpdateReady, () => options.updates.ready)
  handle(IPC.appInstallUpdate, () => options.updates.install())
  handle(IPC.appRequireUpdate, () => options.requireUpdate())
  handle(IPC.deviceStatus, () => options.localDevice())
  handle(IPC.devicePickRepo, () => options.pickRepo?.() ?? { status: 'cancelled' })
  handle(IPC.quotaGet, () => options.quota())
  handle(IPC.notificationsShow, notification => options.notifications.show(notification))
  handle(IPC.notificationsSetBadge, count => options.notifications.setBadge(count))
  handle(IPC.notificationsConsumePendingClick, () => options.consumePendingClick())
  handle(IPC.notificationsAccess, () => options.notifications.access())
  handle(IPC.notificationsOpenSettings, () => options.openNotificationSettings?.())
  handle(IPC.appSettingsRead, () => options.appSettings?.read())
  handle(IPC.appSettingsWrite, patch => options.appSettings?.write(patch))
  handle(IPC.trayUpdate, state => options.updateTray?.(state))
  handle(IPC.shellOpenInEditor, input => options.shell?.openInEditor(input) ?? { ok: false, code: 'path_not_allowed' })
  handle(IPC.shellOpenInTerminal, input => options.shell?.openInTerminal(input) ?? { ok: false, code: 'path_not_allowed' })
  handle(IPC.shellRevealPath, input => options.shell?.revealPath(input) ?? { ok: false, code: 'path_not_allowed' })
  return () => installer.scopeChanged()
}

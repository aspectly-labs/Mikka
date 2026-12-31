import { app } from 'electron'
import { runLocalCli } from '@mikka/daemon/local-cli'
import { localDeviceStatus } from './daemon'
import { daemonDataDir } from './daemon-profile'
import { configureDeviceFactory } from './device-factory'
import { sameAccount, type DesktopScope } from './server-policy'
import { guardAppAction } from './window-actions'

let deviceDialog = false
export function nativeFactoryItem(options: {
  currentAccount: () => DesktopScope | null
  verifiedAccount: () => Promise<DesktopScope | null>
  messageBox: (options: Electron.MessageBoxOptions) => Promise<Electron.MessageBoxReturnValue>
  focus: () => void
  gated: () => boolean
  bringToFront: () => void
}): Electron.MenuItemConstructorOptions | undefined {
  const { currentAccount, verifiedAccount, messageBox, focus, gated, bringToFront } = options
  const account = currentAccount()
  if (!account) return
  const locale = app.getLocale()
  const zh = locale.toLowerCase().startsWith('zh')
  const configure = async () => {
    if (deviceDialog || !sameAccount(account, currentAccount())) return
    deviceDialog = true
    try {
      const changed = await configureDeviceFactory({
        locale, ask: messageBox, run: runLocalCli,
        async verify() {
          const scope = await verifiedAccount()
          if (!scope || !sameAccount(account, scope)) return null
          const device = await localDeviceStatus(scope)
          if (!sameAccount(scope, currentAccount()) || !device.signedIn || !device.deviceId) return null
          return { ...scope, deviceId: device.deviceId, dataDir: daemonDataDir(scope) }
        },
      })
      if (changed && sameAccount(account, currentAccount())) {
        // Let the renderer refresh server-owned model choices without losing a draft.
        focus()
      }
    } finally { deviceDialog = false }
  }
  return { id: 'mikka-device-factory', label: zh ? '在本机运行…' : 'Run on this device…',
    click: guardAppAction(gated, bringToFront, () => { void configure() }) }
}

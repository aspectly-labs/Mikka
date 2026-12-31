// The only surface the renderer gets. It is exposed only on the app's own
// origin and never forwards `ipcRenderer`, `require` or a Node object.

import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'

import type { MikkaBridge, DesktopMenuCommand, BundledBridge, BundledSession } from '@mikka/protocol/bridge'
import { IPC, BUNDLED_IPC } from '@mikka/protocol/ipc'
import { ACTIVATE_LINK, activatedLink } from '../link-activation'
import { windowKindFromArgv, trayBridge } from '../window-kind'

const prefix = '--mikka-app-origin='
const appOrigin = process.argv.find(argument => argument.startsWith(prefix))?.slice(prefix.length)

function subscribe<T>(channel: string, listener: (value: T) => void): () => void {
  const handler = (_event: IpcRendererEvent, value: T) => listener(value)
  ipcRenderer.on(channel, handler)
  return () => { ipcRenderer.removeListener(channel, handler) }
}

const RENDERER_ORIGIN = 'mikka://app'
const localOrigin = `${window.location.protocol}//${window.location.host}`
let decodedPath = ''
try { decodedPath = decodeURIComponent(window.location.pathname) } catch { /* Malformed paths never get native privileges. */ }
const localPage = (decodedPath === '/mikka' || decodedPath.startsWith('/mikka/')) && !/^\/mikka\/(?:api|assets)(?:\/|$)/.test(decodedPath)
if (appOrigin === RENDERER_ORIGIN && window.top === window && localOrigin === RENDERER_ORIGIN && localPage) {
  // Lets the page reserve room for the macOS traffic lights and draw its own drag region.
  // The preload runs before <html> exists, so wait for the document.
  const windowKind = windowKindFromArgv(process.argv)
  const markPlatform = () => {
    document.documentElement.dataset.desktopPlatform = process.platform
    if (windowKind) document.documentElement.dataset.desktopWindow = windowKind
  }
  if (document.documentElement) markPlatform()
  else window.addEventListener('DOMContentLoaded', markPlatform, { once: true })

  // The first command can arrive between navigation and React mounting its listener.
  const menuListeners = new Set<(command: DesktopMenuCommand) => void>()
  let pendingMenuCommand: DesktopMenuCommand | undefined
  ipcRenderer.on(IPC.appMenuCommand, (_event: IpcRendererEvent, command: DesktopMenuCommand) => {
    if (!menuListeners.size) pendingMenuCommand = command
    else for (const listener of menuListeners) listener(command)
  })

  const bridge = {
    app: {
      version: __MIKKA_APP_VERSION__,
      flavor: __MIKKA_FLAVOR__,
      runtime: 'electron',
      // The current account's server (#1557), read once: switching servers reloads the page.
      serverUrl: String(ipcRenderer.sendSync(BUNDLED_IPC.serverUrl) ?? ''),
      zeroUrl: '',
      openExternal: (url: unknown) => ipcRenderer.invoke(IPC.appOpenExternal, url),
      updateReady: () => ipcRenderer.invoke(IPC.appUpdateReady),
      onUpdateReady: listener => subscribe(IPC.appUpdateReady, listener),
      installUpdate: () => ipcRenderer.invoke(IPC.appInstallUpdate),
      requireUpdate: () => ipcRenderer.invoke(IPC.appRequireUpdate),
      // Native menu commands (⌘W, ⌘T, ⌘1–9 …), sent by main to this window; the page validates each one.
      onMenuCommand: listener => {
        menuListeners.add(listener)
        if (pendingMenuCommand !== undefined) {
          const command = pendingMenuCommand
          pendingMenuCommand = undefined
          listener(command)
        }
        return () => { menuListeners.delete(listener) }
      },
    },
    notifications: {
      show: (notification: unknown) => ipcRenderer.invoke(IPC.notificationsShow, notification),
      setBadge: (count: unknown) => ipcRenderer.invoke(IPC.notificationsSetBadge, count),
      onClick: listener => subscribe(IPC.notificationsClicked, listener),
      consumePendingClick: () => ipcRenderer.invoke(IPC.notificationsConsumePendingClick),
      access: () => ipcRenderer.invoke(IPC.notificationsAccess),
      onAccessChange: listener => subscribe(IPC.notificationsAccessChanged, listener),
      openSystemSettings: () => ipcRenderer.invoke(IPC.notificationsOpenSettings),
    },
    ssh: {
      cancel: (id: unknown) => ipcRenderer.invoke(IPC.sshCancel, id),
      state: () => ipcRenderer.invoke(IPC.sshState),
      autoLocal: () => ipcRenderer.invoke(IPC.sshAutoLocal),
    },
    device: {
      status: () => ipcRenderer.invoke(IPC.deviceStatus),
      pickRepo: () => ipcRenderer.invoke(IPC.devicePickRepo),
    },
    quota: {
      get: () => ipcRenderer.invoke(IPC.quotaGet),
    },
    appSettings: {
      read: () => ipcRenderer.invoke(IPC.appSettingsRead),
      write: (patch: unknown) => ipcRenderer.invoke(IPC.appSettingsWrite, patch),
    },
    tray: trayBridge(windowKind, state => ipcRenderer.invoke(IPC.trayUpdate, state)),
    shell: {
      openInEditor: (input: unknown) => ipcRenderer.invoke(IPC.shellOpenInEditor, input),
      openInTerminal: (input: unknown) => ipcRenderer.invoke(IPC.shellOpenInTerminal, input),
      revealPath: (input: unknown) => ipcRenderer.invoke(IPC.shellRevealPath, input),
    },
  } satisfies MikkaBridge
  // Bind clicks to the identity actually returned to this document, never
  // whichever account happens to be active by the time main gets the IPC.
  let ownerId: string | undefined
  let sessionId: string | undefined
  if (windowKind === 'main' || windowKind === 'child') {
    ipcRenderer.on(BUNDLED_IPC.sessionChanged, () => { ownerId = sessionId = undefined })
    const activate = (event: MouseEvent) => {
      const url = activatedLink(event)
      if (url) ipcRenderer.send(ACTIVATE_LINK, url, bridge.app.serverUrl, ownerId, sessionId)
    }
    window.addEventListener('click', activate, true)
    window.addEventListener('auxclick', activate, true)
  }
  const bundledBridge: BundledBridge = {
    session: async () => {
      const identity: BundledSession | null = await ipcRenderer.invoke(BUNDLED_IPC.session)
      ownerId = identity?.user.id
      sessionId = identity?.session.id
      return identity
    },
    signIn: input => ipcRenderer.invoke(BUNDLED_IPC.signIn, input),
    signInEmail: input => ipcRenderer.invoke(BUNDLED_IPC.signInEmail, input),
    signOut: () => ipcRenderer.invoke(BUNDLED_IPC.signOut),
    server: {
      state: () => ipcRenderer.invoke(BUNDLED_IPC.serverState),
      probe: address => ipcRenderer.invoke(BUNDLED_IPC.serverProbe, address),
      select: url => ipcRenderer.invoke(BUNDLED_IPC.serverSelect, url),
      disconnect: url => ipcRenderer.invoke(BUNDLED_IPC.serverDisconnect, url),
    },
    telemetry: {
      state: () => ipcRenderer.invoke(BUNDLED_IPC.telemetryState),
      setEnabled: enabled => ipcRenderer.invoke(BUNDLED_IPC.telemetrySet, enabled),
      capture: (event, properties) => { ipcRenderer.send(BUNDLED_IPC.telemetryCapture, event, properties) },
    },
    onSessionChanged: listener => subscribe(BUNDLED_IPC.sessionChanged, () => listener()),
    live: {
      prepare: workspace => ipcRenderer.invoke(BUNDLED_IPC.livePrepare, workspace),
      connect: id => ipcRenderer.invoke(BUNDLED_IPC.liveConnect, id),
      send: (id, data) => ipcRenderer.invoke(BUNDLED_IPC.liveSend, id, data),
      close: id => ipcRenderer.invoke(BUNDLED_IPC.liveClose, id),
      onEvent: listener => subscribe(BUNDLED_IPC.liveEvent, listener),
    },
  }
  contextBridge.exposeInMainWorld('mikka', { ...bridge, bundled: bundledBridge })
}

import { withBasePath } from '../base-path'
import { siteLinkKind } from '../server-pages'
import { clearChatDrafts } from '../chat-drafts'
import { clearPersistentReadCaches } from '../swr/persistent-cache'
import { canonicalWebServer } from './policy'
import { WebConnectionError, WebServerDirectory } from './client'
import { installWebSelection, selectedLiveURLAllowed, selectedWebServer } from './selection'
import { clearWebServerAssets, openConnectedAsset, readConnectedFrame } from './assets'

const installed = Symbol.for('mikka.web.server-transport')

/** Installed by the official browser entry, never by Electron/iOS or a server
 * render. The browser owns this state; no selected URL/token goes to the cloud. */
export function installWebServerTransport(target: Window) {
  const state = target as Window & { [installed]?: (response: Response) => boolean }
  if (state[installed]) return
  const appUrl = `${target.location.origin}${withBasePath('/')}`
  if (!canonicalWebServer(appUrl)) return
  const original = target.fetch.bind(target)
  let storage: Storage | undefined, sessionStorage: Storage | undefined
  try { storage = target.localStorage; sessionStorage = target.sessionStorage } catch { /* Browser storage can be denied. */ }
  const directory = new WebServerDirectory({ appUrl, fetch: original, storage, sessionStorage,
    startOnSite: siteLinkKind(new URL(target.location.href)) !== null,
    onChange: async () => {
      clearWebServerAssets()
      clearChatDrafts()
      await clearPersistentReadCaches()
    },
  })
  installWebSelection(directory.getSnapshot, () => directory.getConfirmedWorkspaceId())
  // Keep the response ownership check callable. Only publish the directory's
  // public projections and actions, never the directory or pending handoffs.
  state[installed] = Object.assign(directory.isCurrentResponse.bind(directory), {
    siteLinkKind,
    openConnectedAsset: openConnectedAsset.bind(null, directory),
    readConnectedFrame: readConnectedFrame.bind(null, directory),
    getSnapshot: directory.getSnapshot, subscribe: directory.subscribe,
    getServers: directory.getServers.bind(directory),
    addServer: directory.addServer.bind(directory),
    switchServer: directory.switchServer.bind(directory),
    disconnectServer: directory.disconnectServer.bind(directory),
    signInToServer: signInToServer.bind(null, target, directory),
    signOut: directory.signOut.bind(directory),
    liveAllowed: (url: string) => selectedLiveURLAllowed(url, selectedWebServer()),
  })
  target.fetch = directory.fetch
}

/** Must run directly from the click. Opening a blank popup before asynchronous
 * work avoids a blocked window; postMessage replaces any handoff polling. */
async function signInToServer(target: Window, owner: WebServerDirectory, server: string, probe = false): Promise<void> {
  const popup = target.open('about:blank', 'mikka-server-sign-in', 'popup,width=520,height=720')
  if (!popup) throw new WebConnectionError('web_connection_popup_blocked')
  try {
    const { cloudAuthClient } = await import('../auth-client')
    const cloud = await cloudAuthClient.multiSession.listDeviceSessions()
    if (cloud.error && cloud.error.status !== 401) throw new WebConnectionError('web_connection_session_unavailable')
    if (cloud.data) await owner.rememberCloudAccounts(cloud.data.map(account => account.user.id))
    if (probe || owner.getSnapshot().expiredServer === server) {
      const probe = await owner.addServer(server)
      if (probe.status !== 'ok') throw new WebConnectionError('web_connection_probe_required')
    }
    const begin = await owner.beginSignIn(server)
    await new Promise<void>((resolve, reject) => {
      let consuming = false
      let channel: BroadcastChannel | undefined
      const cleanup = () => { target.removeEventListener('message', receive); channel?.close(); clearTimeout(timer) }
      const consume = (value: unknown) => {
        if (consuming || !value || typeof value !== 'object') return
        const message = value as { type?: unknown; state?: unknown; code?: unknown }
        if (message.type !== 'mikka.web.handoff' || message.state !== begin.state || typeof message.code !== 'string') return
        consuming = true
        cleanup()
        void owner.finishSignIn({ state: begin.state, code: message.code }).then(() => resolve(), reject)
      }
      const receive = (event: MessageEvent) => {
        if (event.origin === target.location.origin && event.source === popup) consume(event.data)
      }
      // One expiry deadline for a user-started login, not a polling task.
      const timer = setTimeout(() => { cleanup(); reject(new WebConnectionError('web_connection_handoff_expired')) }, 600_000)
      target.addEventListener('message', receive)
      // Some OAuth pages separate the popup's opener. A same-origin channel
      // named by the unguessable state preserves the one-time PKCE handoff.
      try {
        channel = new BroadcastChannel(`mikka.web.handoff:${begin.state}`)
        channel.onmessage = event => { if (event.origin === target.location.origin) consume(event.data) }
      } catch { /* postMessage remains available where BroadcastChannel is denied. */ }
      popup.location.replace(begin.signInUrl)
    })
  } finally { popup.close() }
}

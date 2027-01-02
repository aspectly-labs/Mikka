import { withBasePath } from '../base-path'
import { stopCloudAnalytics } from '../analytics/browser'
import { siteLinkKind } from '../server-pages'
import { clearChatDrafts } from '../chat-drafts'
import { clearPersistentReadCaches } from '../swr/persistent-cache'
import { canonicalWebServer } from './policy'
import { WebConnectionError, WebServerDirectory } from './client'
import { selectedLiveURLAllowed } from './selection'
import { clearWebServerAssets, openConnectedAsset, readConnectedFrame } from './assets'
import { safeErrorSummary } from '../primitives/cleanup'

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
  try {
    storage = target.localStorage
    sessionStorage = target.sessionStorage
  } catch (error) {
    console.warn('[web-connection] browser storage unavailable', safeErrorSummary(error))
  }
  const directory = new WebServerDirectory({ appUrl, fetch: original, storage, sessionStorage,
    isSiteLink: () => siteLinkKind(new URL(target.location.href)) !== null,
    onChange: async () => {
      clearWebServerAssets()
      clearChatDrafts()
      await clearPersistentReadCaches()
    },
  })
  // A duplicated tab may have its own copy of the same server login. Sign
  // out other windows of this account without broadcasting session data.
  const Channel = (target as Window & typeof globalThis).BroadcastChannel
  let logout: BroadcastChannel | undefined
  const listen = () => {
    logout?.close()
    logout = undefined
    const { account } = directory.getSnapshot()
    if (!account || !Channel) return
    logout = new Channel('mikka:sign-out:' + JSON.stringify([account.server, account.user.id]))
    logout.onmessage = () => {
      if (directory.getSnapshot().account !== account) return
      void directory.signOut().catch(() => target.reportError(new WebConnectionError('web_connection_revoke_unconfirmed')))
    }
  }
  listen()
  directory.subscribe(listen)
  const restored = directory.getSnapshot()
  if (restored.account || restored.expiredServer) stopCloudAnalytics(target)
  // Keep the response ownership check callable. Only publish the directory's
  // public projections and actions, never the directory or pending handoffs.
  state[installed] = Object.assign(directory.isCurrentResponse.bind(directory), {
    siteLinkKind,
    openConnectedAsset: openConnectedAsset.bind(null, directory),
    readConnectedFrame: readConnectedFrame.bind(null, directory),
    getSnapshot: directory.getSnapshot, subscribe: directory.subscribe,
    getServers: directory.getServers.bind(directory),
    addServer(input: unknown) {
      stopCloudAnalytics(target)
      return directory.addServer(input)
    },
    switchServer(url: string | null, userId?: string) {
      if (url) stopCloudAnalytics(target)
      return directory.switchServer(url, userId)
    },
    disconnectServer(url: string) {
      const current = directory.getSnapshot().account
      if (current && current.server === url) logout?.postMessage(null)
      return directory.disconnectServer(url)
    },
    signInToServer: signInToServer.bind(null, target, directory),
    signOut() {
      logout?.postMessage(null)
      return directory.signOut()
    },
    liveAllowed(url: string) {
      const { account, expiredServer } = directory.getSnapshot()
      return selectedLiveURLAllowed(url, account?.server ?? expiredServer)
    },
  })
  target.fetch = directory.fetch
}

/** Must run directly from the click. Opening a blank popup before asynchronous
 * work avoids a blocked window; postMessage replaces any handoff polling. */
async function signInToServer(target: Window, owner: WebServerDirectory, server: string, probe = false): Promise<void> {
  stopCloudAnalytics(target)
  const popup = target.open('about:blank', '_blank', 'popup,width=520,height=720')
  if (!popup) throw new WebConnectionError('web_connection_popup_blocked')
  try {
    const version = owner.getVersion()
    if (probe || owner.getSnapshot().expiredServer === server) {
      const result = await owner.addServer(server)
      if (result.status !== 'ok' || result.server.url !== server) throw new WebConnectionError('web_connection_probe_required')
    }
    if (version !== owner.getVersion()) throw new WebConnectionError('web_connection_session_changed')
    const begin = await owner.beginSignIn(server)
    const expectedOrigin = new URL(server).origin
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => { target.removeEventListener('message', receive); clearTimeout(timer) }
      const receive = (event: MessageEvent) => {
        if (event.origin !== expectedOrigin || event.source !== popup) return
        const message = event.data as { type?: unknown; state?: unknown; code?: unknown } | null
        if (message?.type !== 'mikka.web.handoff' || message.state !== begin.state || typeof message.code !== 'string'
          || !/^[A-Za-z0-9_-]{32,128}$/.test(message.code)) return
        cleanup()
        void owner.finishSignIn({ state: begin.state, code: message.code }).then(() => resolve(), reject)
      }
      // One expiry deadline for a user-started login, not a polling task.
      const timer = setTimeout(() => { cleanup(); reject(new WebConnectionError('web_connection_handoff_expired')) }, 600_000)
      target.addEventListener('message', receive)
      try {
        popup.location.replace(begin.signInUrl)
      } catch (cause) {
        cleanup()
        reject(new WebConnectionError('web_connection_popup_blocked', { cause }))
      }
    })
  } finally { popup.close() }
}

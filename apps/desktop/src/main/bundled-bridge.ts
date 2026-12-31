import { ipcMain, shell, type IpcMainInvokeEvent } from 'electron'
import { BUNDLED_IPC } from '@mikka/protocol/ipc'
import type { BundledAuth } from './bundled-auth'
import type { BundledLive } from './bundled-live'
import type { BundledServers } from './bundled-servers'
import { rendererEventWithinLimit, type DesktopTelemetry } from './telemetry'
import { RENDERER_URL } from './bundled-policy'
import { activatedExternalUrl, trustedIpcSender } from './security'
import { ACTIVATE_LINK } from '../link-activation'

export function registerBundledBridge(auth: BundledAuth, live: BundledLive, servers: BundledServers, telemetry: DesktopTelemetry): void {
  const observed = new Set<number>()
  function handle(channel: string, run: (owner: number, ...input: unknown[]) => unknown) {
    ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...input: unknown[]) => {
      if (!trustedIpcSender(event.senderFrame, RENDERER_URL)) throw new Error('Untrusted IPC sender')
      const owner = event.sender.id
      if (!observed.has(owner)) {
        observed.add(owner)
        event.sender.once('destroyed', () => { observed.delete(owner); live.closeOwner(owner) })
        event.sender.on('did-start-navigation', details => { if (details.isMainFrame && !details.isSameDocument) live.closeOwner(owner) })
      }
      return auth.restore().then(() => {
        // Keychain restoration can outlive the invoking document. Recheck the
        // sender after that wait before running a privileged operation.
        if (event.sender.isDestroyed() || !trustedIpcSender(event.senderFrame, RENDERER_URL)) throw new Error('Untrusted IPC sender')
        return run(owner, ...input)
      }).catch(() => {
        // Never serialize an upstream response, token-bearing URL or native stack.
        throw new Error('desktop_request_failed')
      })
    })
  }
  handle(BUNDLED_IPC.session, () => auth.session())
  handle(BUNDLED_IPC.signIn, (_owner, input) => auth.signIn(input))
  handle(BUNDLED_IPC.signInEmail, (_owner, input) => auth.signInEmail(input))
  handle(BUNDLED_IPC.signOut, () => { live.closeAll(); return auth.signOut() })
  handle(BUNDLED_IPC.livePrepare, (owner, workspace) => live.prepare(owner, workspace))
  handle(BUNDLED_IPC.liveConnect, (owner, id) => live.connect(owner, id))
  handle(BUNDLED_IPC.liveSend, (owner, id, data) => live.send(owner, id, data))
  handle(BUNDLED_IPC.liveClose, (owner, id) => live.close(owner, id))
  handle(BUNDLED_IPC.telemetryState, () => telemetry.state())
  handle(BUNDLED_IPC.telemetrySet, (_owner, enabled) => telemetry.setEnabled(enabled))
  // One-way: nothing about the send comes back to the page.
  ipcMain.on(BUNDLED_IPC.telemetryCapture, (event, name: unknown, properties: unknown) => {
    // The size is checked before anything reads the event (telemetry.ts).
    if (trustedIpcSender(event.senderFrame, RENDERER_URL) && rendererEventWithinLimit(name, properties)) telemetry.capture(name, properties)
  })
  handle(BUNDLED_IPC.serverState, () => servers.state())
  handle(BUNDLED_IPC.serverProbe, (_owner, address) => servers.probe(address))
  handle(BUNDLED_IPC.serverSelect, (_owner, url) => { live.closeAll(); return servers.select(url) })
  handle(BUNDLED_IPC.serverDisconnect, (_owner, url) => {
    const parsed = typeof url === 'string' ? URL.parse(url) : null
    if (parsed && !parsed.search && !parsed.hash) {
      let pathname = parsed.pathname
      while (pathname.endsWith('/')) pathname = pathname.slice(0, -1)
      if (`${parsed.origin}${pathname}` === auth.serverUrl()) live.closeAll()
    }
    return servers.disconnect(url)
  })
  // Only the isolated preload emits this event. Never forward the URL via
  // the authenticated app bridge or attach cookies, headers or a referrer.
  ipcMain.on(ACTIVATE_LINK, (event, url: unknown, server: unknown, owner: unknown, session: unknown) => {
    const frame = event.senderFrame
    if (!frame || frame.detached || event.sender.isDestroyed() || event.sender.isLoadingMainFrame()
      || frame !== event.sender.mainFrame || !trustedIpcSender(frame, RENDERER_URL)) return
    const selected = auth.serverUrl()
    if (!auth.canConnect() || server !== selected) return
    const current = auth.session()
    if (owner !== current?.user.id || session !== current?.session.id) return
    const target = activatedExternalUrl(url, selected, !!current)
    if (target) void shell.openExternal(target)
  })
  // The preload reads this once per page load for `app.serverUrl`. It is the
  // public base the page addresses share links to, never a credential.
  ipcMain.on(BUNDLED_IPC.serverUrl, event => {
    event.returnValue = trustedIpcSender(event.senderFrame, RENDERER_URL) && auth.canConnect() ? auth.serverUrl() : ''
  })
}

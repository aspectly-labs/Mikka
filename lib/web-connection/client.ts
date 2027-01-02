import { canonicalWebServer } from './policy'
import { probeWebServer, type WebFetch, type WebServer, type WebServerProbe } from './discovery'
import type { DesktopSession } from '../desktop-rpc/wire'
import { selectedWorkspaceId, WORKSPACE_SELECTION_HEADER } from '../workspace-selection'
import { safeErrorSummary } from '../primitives/cleanup'
import { readJsonBodyResult } from '../primitives/http-body'
import { parseJsonResult } from '../primitives/json'

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
export type WebServerAccount = DesktopSession & { server: string }
type Credential = WebServerAccount & { token: string; workspaceId?: string }
export type WebServerEntry = WebServer & { active: boolean; accounts: WebServerAccount[] }
type Pending = { state: string; verifier: string; callback: string; server: WebServer; expiresAt: number; version: number }
const directoryKey = 'mikka.web.servers.v1', sessionKey = 'mikka.web.sessions.v1'
const tokenPattern = /^[A-Za-z0-9_.%~+/-]{32,512}$/
const b64 = (value: Uint8Array) => btoa(String.fromCharCode(...value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const safeSession = (credential: Credential): WebServerAccount => ({ server: credential.server,
  user: { id: credential.user.id, name: credential.user.name, email: credential.user.email, image: typeof credential.user.image === 'string' ? credential.user.image : null, emailVerified: credential.user.emailVerified },
  session: { id: credential.session.id } })
const validSessionToken = (value: unknown): value is string => typeof value === 'string' && tokenPattern.test(value) && !/^(?:mkp_|mka_|mkr_)/.test(value)
const validText = (value: unknown, max = 200): value is string => typeof value === 'string' && value.length > 0 && value.length <= max
const workspaceActions = new Set(['workspace.switchWorkspace', 'workspace.createWorkspace', 'workspace.acceptWorkspaceInvitation'])
async function selectsWorkspace(request: Request) {
  const parsed = await readJsonBodyResult(request.clone())
  if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object') return false
  const action = (parsed.value as { action?: unknown }).action
  return typeof action === 'string' && workspaceActions.has(action)
}

function readStorageJson(storage: StorageLike | undefined, key: string): unknown {
  let raw: string | null = null
  try {
    raw = storage?.getItem(key) ?? null
  } catch (error) {
    console.warn('[web-connection] storage read failed', { key, ...safeErrorSummary(error) })
    return null
  }
  if (!raw) return null
  const parsed = parseJsonResult(raw)
  return parsed.ok ? parsed.value : null
}

function writeStorageItem(storage: StorageLike | undefined, key: string, value: string | null): void {
  try {
    if (value === null) storage?.removeItem(key)
    else storage?.setItem(key, value)
  } catch (error) {
    console.warn('[web-connection] storage write failed', { key, ...safeErrorSummary(error) })
  }
}

export class WebConnectionError extends Error {
  constructor(readonly code: string, options?: ErrorOptions) { super(code, options); this.name = 'WebConnectionError' }
}

/** Owns server credentials only in this browser's session storage. Its public
 * snapshots contain no token. Persistent directory entries are untrusted input
 * and never become sign-in targets until a fresh probe succeeds. */
export class WebServerDirectory {
  private servers = new Map<string, WebServer>()
  private credentials = new Map<string, Credential>()
  private probed = new Map<string, number>()
  private pending = new Map<string, Pending>()
  private activeId: string | null = null
  private expiredServer: string | null = null
  private generation = 0
  private workspaceGeneration = 0
  private workspaceIntent = 0
  private requestSequence = 0
  private responseVersions = new WeakMap<Response, { account: number; workspace: number }>()
  private requests = new AbortController()
  private listeners = new Set<() => void>()
  private snapshot: { version: number; account: WebServerAccount | null; expiredServer: string | null } = { version: 0, account: null, expiredServer: null }
  readonly app: URL

  constructor(private options: { appUrl: string; fetch: WebFetch; storage?: StorageLike; sessionStorage?: StorageLike; isSiteLink?: () => boolean; now?: () => number; onChange?: () => Promise<void> | void }) {
    const app = canonicalWebServer(options.appUrl)
    if (!app) throw new WebConnectionError('web_connection_app_invalid')
    this.app = new URL(app)
    this.restore()
    this.updateSnapshot()
  }
  private now() { return (this.options.now ?? Date.now)() }
  private key(server: string, userId: string) { return JSON.stringify([server, userId]) }
  private restore() {
    const saved = readStorageJson(this.options.storage, directoryKey) as { version?: unknown; servers?: unknown } | null
    if (saved?.version === 1 && Array.isArray(saved.servers)) {
      for (const server of saved.servers.slice(0, 20)) {
        if (validText(server?.url, 2048) && canonicalWebServer(server.url) === server.url && server.url !== this.app.href.replace(/\/$/, '') && validText(server.name) && validText(server.version) && ['cloud', 'community'].includes(server.edition)
          && server.signIn && ['email', 'google', 'github'].every(key => typeof server.signIn[key] === 'boolean')) this.servers.set(server.url, server)
      }
    }
    const sessions = readStorageJson(this.options.sessionStorage, sessionKey) as { version?: unknown; credentials?: unknown; active?: unknown; expiredServer?: unknown } | null
    if (sessions?.version !== 1) return
    if (Array.isArray(sessions.credentials)) {
      for (const credential of sessions.credentials.slice(0, 20)) {
        if (!this.validCredential(credential)) continue
        this.credentials.set(this.key(credential.server, credential.user.id), credential)
      }
    }
    if (typeof sessions.active === 'string' && this.credentials.has(sessions.active)) {
      this.activeId = sessions.active
    } else {
      // A disconnect in this or another tab may have removed the directory
      // entry. Preserve the selected installation as a signed-out pin only.
      const parsedActive = typeof sessions.active === 'string' ? parseJsonResult(sessions.active) : null
      const active = parsedActive?.ok ? parsedActive.value : null
      const selected = canonicalWebServer(Array.isArray(active) ? active[0] : sessions.expiredServer)
      if (selected && selected !== this.app.href.replace(/\/$/, '')) this.expiredServer = selected
    }
  }
  private persist() {
    writeStorageItem(this.options.storage, directoryKey, JSON.stringify({ version: 1, servers: [...this.servers.values()] }))
    this.persistSession()
  }
  private persistSession() {
    writeStorageItem(
      this.options.sessionStorage,
      sessionKey,
      this.credentials.size || this.expiredServer
        ? JSON.stringify({ version: 1, credentials: [...this.credentials.values()], active: this.activeId, expiredServer: this.expiredServer })
        : null,
    )
  }
  private validCredential(value: unknown, pendingServer?: string): value is Credential {
    if (!value || typeof value !== 'object') return false
    const item = value as Credential
    return (this.servers.has(item.server) || pendingServer !== undefined && item.server === pendingServer) && validSessionToken(item.token) && validText(item.user?.id) && typeof item.user.name === 'string'
      && typeof item.user.email === 'string' && typeof item.user.emailVerified === 'boolean' && validText(item.session?.id)
      && (item.workspaceId === undefined || selectedWorkspaceId(item.workspaceId) === item.workspaceId)
  }
  private updateSnapshot() { const active = this.active(); this.snapshot = { version: this.generation, account: active ? safeSession(active) : null, expiredServer: this.expiredServer } }
  private async changed(expired?: Response) {
    this.generation++
    this.workspaceGeneration++
    // The 401 belongs to the pinned expiry, even if selection changes during cleanup.
    if (expired) this.responseVersions.set(expired, { account: this.generation, workspace: this.workspaceGeneration })
    this.workspaceIntent = ++this.requestSequence
    // A server/account/session transition cannot inherit another context's choice.
    for (const credential of this.credentials.values()) delete credential.workspaceId
    this.pending.clear()
    this.requests.abort()
    this.requests = new AbortController()
    this.persist()
    this.updateSnapshot()
    await this.options.onChange?.()
    for (const listener of this.listeners) listener()
  }
  private active() { return this.activeId ? this.credentials.get(this.activeId) ?? null : null }
  getSnapshot = () => this.snapshot
  subscribe = (changed: () => void) => { this.listeners.add(changed); return () => { this.listeners.delete(changed) } }
  getServers(): WebServerEntry[] {
    return [...this.servers.values()].map(server => ({ ...server, signIn: { ...server.signIn }, active: (this.active()?.server ?? this.expiredServer) === server.url,
      accounts: [...this.credentials.values()].filter(account => account.server === server.url).map(safeSession) }))
  }
  getVersion() { return this.generation }
  getWorkspaceVersion() { return this.workspaceGeneration }
  isCurrentResponse(response: Response) {
    const version = this.responseVersions.get(response)
    return version?.account === this.generation && version.workspace === this.workspaceGeneration
  }
  async addServer(input: unknown): Promise<WebServerProbe> {
    const result = await probeWebServer(input, { fetch: this.options.fetch })
    if (result.status === 'ok') {
      if (result.server.url === this.app.href.replace(/\/$/, '')) throw new WebConnectionError('web_connection_cloud_selected')
      if (!this.servers.has(result.server.url) && this.servers.size >= 20) throw new WebConnectionError('web_connection_server_limit')
      this.servers.set(result.server.url, result.server); this.probed.set(result.server.url, this.now()); this.persist()
    }
    return result
  }
  async beginSignIn(serverUrl: string) {
    const version = this.generation
    const server = this.servers.get(serverUrl), probed = this.probed.get(serverUrl)
    if (!server || probed === undefined || this.now() - probed > 600_000) throw new WebConnectionError('web_connection_probe_required')
    const state = b64(crypto.getRandomValues(new Uint8Array(24))), verifier = b64(crypto.getRandomValues(new Uint8Array(32)))
    const challenge = b64(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))))
    const callback = `${this.app.href.replace(/\/$/, '')}/api/web/complete`
    const response = await this.options.fetch(`${server.url}/api/web/begin`, { method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ state, challenge, callback }) })
    if (!response.ok) throw new WebConnectionError('web_connection_handoff_rejected')
    const value = await response.json() as { signInUrl?: unknown }
    const serverBase = new URL(server.url)
    const target = typeof value.signInUrl === 'string' ? URL.parse(value.signInUrl, serverBase) : null
    if (!target || target.origin !== serverBase.origin || target.pathname !== `${serverBase.pathname.replace(/\/$/, '')}/sign-in`
      || target.username || target.password || target.hash || target.searchParams.size !== 3
      || target.searchParams.get('web') !== '1' || target.searchParams.get('web_state') !== state
      || target.searchParams.get('web_callback') !== callback) throw new WebConnectionError('web_connection_handoff_rejected')
    if (version !== this.generation) throw new WebConnectionError('web_connection_session_changed')
    this.pending.set(state, { state, verifier, callback, server, expiresAt: this.now() + 600_000, version })
    return { state, signInUrl: target.href }
  }
  async finishSignIn(input: { state: string; code: string }) {
    const pending = this.pending.get(input.state)
    this.pending.delete(input.state)
    if (!pending || pending.version !== this.generation || pending.expiresAt <= this.now() || !/^[A-Za-z0-9_-]{32,128}$/.test(input.code)) throw new WebConnectionError('web_connection_handoff_expired')
    const response = await this.options.fetch(`${pending.server.url}/api/web/exchange`, { method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ state: pending.state, code: input.code, verifier: pending.verifier, callback: pending.callback }) })
    if (!response.ok) throw new WebConnectionError('web_connection_handoff_rejected')
    const value = await response.json() as Record<string, unknown>
    const account = { token: value.token, user: value.user, session: value.session, server: pending.server.url }
    if (!this.validCredential(account, pending.server.url)) throw new WebConnectionError('web_connection_session_invalid')
    if (pending.version !== this.generation || !this.servers.has(account.server)) {
      await this.revoke(account)
      throw new WebConnectionError('web_connection_session_changed')
    }
    this.credentials.set(this.key(account.server, account.user.id), account)
    this.activeId = this.key(account.server, account.user.id)
    this.expiredServer = null
    await this.changed()
    return safeSession(account)
  }
  async switchServer(serverUrl: string | null, userId?: string) {
    if (serverUrl === null) this.activeId = null
    else {
      const account = userId ? this.credentials.get(this.key(serverUrl, userId)) : [...this.credentials.values()].find(item => item.server === serverUrl)
      if (!account) throw new WebConnectionError('web_connection_sign_in_required')
      this.activeId = this.key(account.server, account.user.id)
    }
    this.expiredServer = null
    await this.changed()
  }
  private async revoke(account: Credential) {
    let response: Response
    try {
      response = await this.options.fetch(`${account.server}/api/web/revoke`, {
        method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
        headers: { authorization: `Bearer ${account.token}` },
      })
    } catch (cause) {
      throw new WebConnectionError('web_connection_revoke_unconfirmed', { cause })
    }
    if (!response.ok && response.status !== 401) throw new WebConnectionError('web_connection_revoke_unconfirmed')
  }
  async signOut() {
    const account = this.active()
    if (!account) { await this.changed(); return }
    this.expiredServer = account.server
    this.credentials.delete(this.activeId!); this.activeId = null
    await this.changed()
    await this.revoke(account)
  }
  async disconnectServer(serverUrl: string) {
    const accounts = [...this.credentials.values()].filter(account => account.server === serverUrl)
    for (const account of accounts) this.credentials.delete(this.key(account.server, account.user.id))
    for (const [state, pending] of this.pending) if (pending.server.url === serverUrl) this.pending.delete(state)
    if (this.activeId && !this.credentials.has(this.activeId)) {
      this.activeId = null
      this.expiredServer = serverUrl
    }
    this.servers.delete(serverUrl); this.probed.delete(serverUrl)
    await this.changed()
    const results = await Promise.allSettled(accounts.map(account => this.revoke(account)))
    if (results.some(result => result.status === 'rejected')) throw new WebConnectionError('web_connection_revoke_unconfirmed')
  }

  private refuse(status: 401 | 403) {
    const error = status === 401 ? 'web_auth_session_expired' : 'web_connection_origin_refused'
    const response = Response.json({ error }, { status, headers: { 'cache-control': 'no-store' } })
    this.responseVersions.set(response, { account: this.generation, workspace: this.workspaceGeneration })
    return response
  }

  /** Existing shared RPC/REST/upload/stream calls keep their API paths. Only
   * this selected account can supply the bearer; redirects always fail closed. */
  fetch: WebFetch = async (input, init) => {
    const account = this.active()
    const selected = account?.server ?? this.expiredServer
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const url = new URL(raw, this.app)
    const localBase = this.app.pathname.replace(/\/$/, '')
    const localApi = url.origin === this.app.origin && url.pathname.startsWith(`${localBase}/api/`)
    const remote = selected ? new URL(selected) : null
    const remoteBase = remote?.pathname.replace(/\/$/, '') ?? ''
    const remoteApi = url.origin === remote?.origin && url.pathname.startsWith(`${remoteBase}/api/`)
    if (!localApi && !remoteApi) {
      if (selected && url.protocol !== 'blob:' && url.protocol !== 'data:') return this.refuse(403)
      return this.options.fetch(input, init)
    }
    if (!account && selected) return this.refuse(401)
    const fromSite = localApi && (!remoteApi || localBase.length > remoteBase.length)
    let path = url.pathname.slice(fromSite ? localBase.length : remoteBase.length)
    const cookieAuth = /^\/api\/(?:auth|web)(?:\/|$)/.test(path)
    const siteShare = /^\/api\/(?:artifacts|threads)\/shared(?:\/|$)/.test(path)
    // A site link may carry a share, invitation, OAuth or billing capability.
    // Wait for an explicit site selection before using it on its issuer.
    if (account && (cookieAuth || (fromSite && (siteShare || this.options.isSiteLink?.())))) return this.refuse(403)
    if (!account && cookieAuth) return this.options.fetch(input, init)

    const source = new Request(input instanceof Request ? input : url, init)
    const metadata = path === '/api/version' || path === '/api/desktop/config'
    if (!account || metadata) {
      const version = this.generation, workspace = this.workspaceGeneration
      const signal = AbortSignal.any([source.signal, this.requests.signal])
      if (metadata && !['GET', 'HEAD'].includes(source.method)) return this.refuse(403)
      const response = metadata
        ? await this.options.fetch(account ? account.server + path : url, {
          method: source.method, signal, credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
        })
        : await this.options.fetch(new Request(source, { signal, ...(siteShare && { credentials: 'same-origin', redirect: 'error' }) }))
      if (version !== this.generation || workspace !== this.workspaceGeneration) {
        await response.body?.cancel()
        throw new WebConnectionError('web_connection_session_changed')
      }
      this.responseVersions.set(response, { account: version, workspace })
      return response
    }
    if (path === '/api/rpc') path = '/api/desktop/rpc'
    const target = `${account.server}${path}${url.search}`
    if (URL.parse(target)?.origin !== remote?.origin) throw new WebConnectionError('web_connection_origin_refused')
    const headers = new Headers(source.headers)
    for (const name of ['cookie', 'authorization', 'x-mikka-session-cache', 'x-mikka-session-token', 'x-deployment-id', 'x-mikka-rpc',
      'x-posthog-session-id', 'x-posthog-window-id', 'x-posthog-distinct-id', WORKSPACE_SELECTION_HEADER]) headers.delete(name)
    const requestToken = account.token
    headers.set('authorization', `Bearer ${requestToken}`)
    if (account.workspaceId) headers.set(WORKSPACE_SELECTION_HEADER, account.workspaceId)
    if (path === '/api/desktop/rpc') headers.set('x-mikka-desktop-protocol', '1')
    const version = this.generation, workspace = this.workspaceGeneration, sequence = ++this.requestSequence
    const selecting = path === '/api/desktop/rpc' && source.method === 'POST' ? await selectsWorkspace(source) : false
    if (version !== this.generation || workspace !== this.workspaceGeneration) throw new WebConnectionError('web_connection_session_changed')
    if (selecting) this.workspaceIntent = Math.max(this.workspaceIntent, sequence)
    const intent = selecting ? sequence : undefined
    if (intent !== undefined && intent !== this.workspaceIntent) throw new WebConnectionError('web_connection_session_changed')
    const signal = AbortSignal.any([source.signal, this.requests.signal])
    // A Request exposes its body as a stream. Forwarding that stream directly
    // makes Chromium require HTTP/2 even for a small JSON POST. Preserve the
    // original reusable body where possible and serialize prebuilt requests
    // and multipart data with the boundary from the normalized source.
    const supplied = init?.body
    const body = !source.body ? undefined
      : supplied != null && !(supplied instanceof ReadableStream) && !(supplied instanceof FormData)
        ? supplied : await source.blob()
    let response = await this.options.fetch(target, {
      method: source.method, headers, body, signal, credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
    })
    const current = () => version === this.generation && workspace === this.workspaceGeneration && (intent === undefined || intent === this.workspaceIntent)
    if (!current()) { await response.body?.cancel(); throw new WebConnectionError('web_connection_session_changed') }
    if (selecting && response.ok && response.headers.has(WORKSPACE_SELECTION_HEADER)) {
      const confirmed = response.headers.get(WORKSPACE_SELECTION_HEADER)!
      const workspaceId = confirmed === '' ? undefined : selectedWorkspaceId(confirmed)
      if (workspaceId === null) { await response.body?.cancel(); throw new WebConnectionError('web_connection_session_invalid') }
      if (workspaceId !== account.workspaceId) {
        // Keep this successful switch response readable while aborting every
        // older request/stream. A later selection intent always beats this one.
        const body = response.body ? await response.arrayBuffer() : null
        if (!current()) throw new WebConnectionError('web_connection_session_changed')
        response = new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
        if (workspaceId === undefined) delete account.workspaceId
        else account.workspaceId = workspaceId
        this.workspaceGeneration++
        this.requests.abort()
        this.requests = new AbortController()
        this.persist()
        const acknowledged = this.workspaceGeneration
        // Retire the existing browser read/asset caches before any caller can
        // use the new choice; this is not an account or session replacement.
        await this.options.onChange?.()
        if (version !== this.generation || acknowledged !== this.workspaceGeneration || intent !== this.workspaceIntent) {
          throw new WebConnectionError('web_connection_session_changed')
        }
      }
    }
    if (response.status === 401) {
      // Only a rejection of the current credential owns the pinned expiry.
      if (account.token !== requestToken) return response
      this.credentials.delete(this.activeId!)
      this.activeId = null
      this.expiredServer = account.server
      await this.changed(response)
      return response
    }
    const rotated = response.headers.get('x-mikka-session-token')
    if (account.token === requestToken && response.ok && validSessionToken(rotated) && rotated !== requestToken) {
      account.token = rotated
      this.persist()
    }
    this.responseVersions.set(response, { account: version, workspace: this.workspaceGeneration })
    return response
  }
}

import { createHash, randomBytes } from 'node:crypto'
import type { BundledSession, BundledSignIn } from '@mikka/protocol/bridge'
import { DESKTOP_SESSION_ACTIVE_HEADER, HOSTED_API_HEADERS } from '@mikka/protocol/version'
import { remoteBase, safeAppNext, sameUrlPath, withSessionActive } from './bundled-policy'
import { startBundledLoopback } from './bundled-loopback'
import type { LoopbackAuthServer } from './loopback'
import { MAX_STORED_ACCOUNTS, publicSession, responseSessionCache, SESSION_CACHE_HEADER, storedSession, type SessionVault, type StoredSession } from './session-vault'
import { accountChoice, responseWorkspace, rpcEnvelope } from './bundled-accounts'
import { canonicalServerUrl } from './server-discovery'
import type { DesktopScope } from './server-policy'
import { markStartup } from '../startup'
import type { BundledSessionChange } from './bundled-session-change'

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>

export class BundledAuth {
  private activeUserId: string | null = null
  private readonly saved = new Map<string, StoredSession>()
  private generation = 0
  /** One re-validation per session at a time: a burst of 401s asks the server once. */
  private readonly revalidations = new Map<string, Promise<SessionVerdict>>()
  private pendingStorage: Promise<void> = Promise.resolve()
  private restoration: Promise<void> | undefined
  private listener: LoopbackAuthServer | null = null
  private timeout: ReturnType<typeof setTimeout> | null = null
  /** The built-in server: accounts without their own `server` belong to it. */
  private readonly home: string
  /** Where the next sign-in goes, and every request while nobody is signed in. */
  private target: string
  private blocked: boolean
  private retiring?: Promise<void>
  private network = new AbortController()
  constructor(private readonly options: {
    serverUrl: string; version: string; fetch: Fetcher; vault: SessionVault
    openExternal(url: string): Promise<void>; changed(change?: BundledSessionChange): void; returned(next: string): void | Promise<void>
    scopeChanged?(): void
    retire?(scope: DesktopScope): Promise<void>
    /** A new app link for the browser's callback page to open (app-link.ts). */
    appLink?(): string
    /** Absent on first launch. A corrupt selection requires an explicit choice. */
    target?: string | null
    /** The sign-in target followed a newly selected account. */
    targetChanged?(url: string): void
  }) {
    this.home = canonicalServerUrl(options.serverUrl)
    this.target = options.target ? canonicalServerUrl(options.target) : this.home
    this.blocked = options.target === null
  }

  private key(id: string, server = this.target): string { return JSON.stringify([server, id]) }
  private accountKey(account: StoredSession): string { return this.key(account.identity.user.id, this.serverOf(account)) }
  private get current(): StoredSession | null {
    return this.activeUserId ? this.saved.get(this.key(this.activeUserId)) ?? null : null
  }
  private setCurrent(account: StoredSession): void {
    this.activeUserId = account.identity.user.id
    this.saved.set(this.accountKey(account), account)
  }

  /** An account's own server; exact canonical spelling, compared as a string. */
  serverOf(account: StoredSession): string { return account.server ?? this.home }
  /** The server the window talks to: the current account's, or the sign-in target. */
  serverUrl(): string { return this.target }
  canConnect(): boolean { return !this.blocked && this.retiring === undefined }
  private async retire(): Promise<void> {
    if (this.retiring !== undefined) return this.retiring
    const scope = this.account()
    this.network.abort()
    this.network = new AbortController()
    if (!scope || !this.options.retire) return
    const retire = this.options.retire
    this.retiring = Promise.resolve().then(() => retire(scope))
    try { await this.retiring } finally { this.retiring = undefined }
  }
  targetUrl(): string { return this.target }
  /** Signed-in account count per server, for Settings and the switcher. */
  serverAccounts(): Map<string, number> {
    const counts = new Map<string, number>()
    for (const account of this.saved.values()) counts.set(this.serverOf(account), (counts.get(this.serverOf(account)) ?? 0) + 1)
    return counts
  }
  /** Points the next sign-in at another server. A sign-in already open in the
   * browser is abandoned, so its code can never land on the new server. */
  async setTarget(url: string): Promise<void> {
    await this.restore()
    const next = canonicalServerUrl(url)
    if (next === this.target && !this.blocked) return
    this.cancel()
    const revision = ++this.generation
    await this.retire()
    if (revision !== this.generation) throw new Error('desktop_session_changed')
    this.options.targetChanged?.(next)
    this.activeUserId = null
    this.target = next
    this.blocked = false
    this.options.changed()
    await this.persist()
  }

  restore(): Promise<void> {
    // The local window can load while the OS keychain reads. Every credential
    // operation joins this same barrier; a still-loading account is not signed out.
    return this.restoration ??= this.options.vault.loadAccounts().then(stored => {
      this.saved.clear()
      if (!stored) return
      for (const account of stored.accounts) {
        if (this.saved.has(this.accountKey(account))) { this.saved.clear(); return }
        this.saved.set(this.accountKey(account), account)
      }
      const active = stored.accounts.find(account => account.identity.user.id === stored.activeUserId && (stored.activeServer === undefined || (account.server ?? null) === stored.activeServer))
      if (!active || this.blocked) return
      if (this.options.target === undefined && this.serverOf(active) !== this.target) {
        this.target = this.serverOf(active)
        this.options.targetChanged?.(this.target)
      }
      if (this.serverOf(active) === this.target) this.activeUserId = active.identity.user.id
    })
  }
  private snapshot(active = this.current, saved = this.saved) {
    const accounts = [...saved.values()]
    const activeUserId = active?.identity.user.id ?? null
    const shared = accounts.filter(account => account.identity.user.id === activeUserId).length > 1
    return saved.size ? { activeUserId, ...(active && (active.server || shared) ? { activeServer: active.server ?? null } : {}), accounts } : null
  }
  private serializeStorage<T>(work: () => Promise<T>): Promise<T> {
    const result = this.pendingStorage.then(work)
    this.pendingStorage = result.then(() => {}, () => {})
    return result
  }
  private persist(): Promise<void> {
    // Read state when the queued operation starts, so an older read's cache
    // update cannot overwrite a newly committed account on disk.
    return this.serializeStorage(() => this.options.vault.saveAccounts(this.snapshot()))
  }
  private async commitAccount(account: StoredSession, generation: number): Promise<boolean> {
    if (generation !== this.generation) return false
    if (this.current && this.accountKey(this.current) !== this.accountKey(account)) await this.retire()
    return this.serializeStorage(async () => {
      if (generation !== this.generation) return false
      const prior = this.saved.get(this.accountKey(account))
      const inheritedCache = prior?.token === account.token && prior.sessionCache === account.sessionCache
      const next = new Map(this.saved)
      next.set(this.accountKey(account), account)
      const candidate = this.snapshot(account, next)
      const written = JSON.stringify(candidate)
      await this.options.vault.saveAccounts(candidate)
      if (generation !== this.generation) {
        // A cancelled handoff/signout must not reappear after restarting.
        await this.options.vault.saveAccounts(this.snapshot())
        return false
      }
      const latest = this.saved.get(this.accountKey(account))
      if (inheritedCache && latest?.token === account.token) account = { ...account, sessionCache: latest.sessionCache }
      this.setCurrent(account)
      // Preserve concurrent revocations and cache updates of other accounts.
      const current = this.snapshot()
      if (JSON.stringify(current) !== written) await this.options.vault.saveAccounts(current)
      return true
    })
  }
  private async rememberCache(account: StoredSession, value: string | undefined): Promise<void> {
    const retained = this.saved.get(this.accountKey(account))
    if (value === undefined || retained?.token !== account.token || retained.sessionCache === (value || undefined)) return
    if (value) retained.sessionCache = value
    else delete retained.sessionCache
    await this.persist()
  }
  private async expire(account: StoredSession): Promise<void> {
    if (this.current?.token !== account.token || this.accountKey(this.current) !== this.accountKey(account)) return
    await this.retire()
    if (this.current?.token !== account.token || this.accountKey(this.current) !== this.accountKey(account)) return
    this.saved.delete(this.accountKey(account))
    this.activeUserId = null
    await this.persist()
    this.options.changed()
  }
  /** Main-only credentials withheld from renderer responses by bundled-protocol.ts. */
  credentials(): string[] {
    const values = new Set<string>()
    for (const account of this.saved.values()) {
      values.add(account.token)
      if (account.sessionCache) values.add(account.sessionCache)
    }
    return [...values].filter(value => value.length >= 16)
  }

  account() { return this.retiring === undefined && this.current ? { serverUrl: this.target, ownerId: this.current.identity.user.id } : null }
  session(): BundledSession | null { return this.current ? structuredClone(this.current.identity) : null }
  /** Main-only authorization scope; neither token nor workspace selector crosses IPC. */
  scope(): string | null { return this.current ? JSON.stringify([this.serverOf(this.current), this.current.identity.user.id, this.current.identity.session.id, this.current.workspace ?? null]) : null }
  private cancel(): void {
    this.listener?.close(); this.listener = null
    if (this.timeout) clearTimeout(this.timeout)
    this.timeout = null
  }
  dispose(): void { this.generation++; this.cancel() }

  /** Main-only primitive; a stored account chooses authentication, never an IPC token.
   * Its token goes only to its own server; without an account, to the sign-in target. */
  private async fetchAs(path: string, init: RequestInit, account: StoredSession | null, bootstrap = false): Promise<Response> {
    const pathname = path.split('?', 1)[0]!
    // oxlint-disable-next-line no-control-regex -- URL construction strips TAB/CR/LF, so `.\n.` would become `..`.
    if (!path.startsWith('/api/') || path.includes('\\') || path.includes('#') || /[\x00-\x20\x7f]/.test(path) || /%(?:2f|5c|2e|25)/i.test(pathname) || pathname.split('/').some(part => part === '.' || part === '..')) throw new Error('Invalid backend path')
    if (!this.canConnect() || (account && this.serverOf(account) !== this.target)) throw new Error('desktop_server_not_selected')
    const base = remoteBase(this.target)
    const basePath = base.pathname.replace(/\/$/, '')
    const target = new URL(`${basePath}${path}`, base.origin)
    // The URL that leaves must be the one checked: the account's origin and
    // exactly this path under the server's base path, nothing normalized away.
    if (target.origin !== base.origin) throw new Error('Invalid backend origin')
    if (!target.pathname.startsWith(`${basePath}/api/`) || !sameUrlPath(target.pathname, `${basePath}${pathname}`)) throw new Error('Invalid backend path')
    const headers = new Headers(init.headers)
    headers.delete('cookie'); headers.delete('authorization'); headers.delete('proxy-authorization'); headers.delete(SESSION_CACHE_HEADER)
    headers.set('origin', base.origin)
    headers.set('x-mikka-client', 'desktop')
    headers.set('x-mikka-client-version', this.options.version)
    for (const [key, value] of Object.entries(HOSTED_API_HEADERS)) headers.set(key, value)
    headers.set('x-mikka-desktop-protocol', '1')
    const token = account?.token
    if (token) headers.set('authorization', `Bearer ${token}`)
    if (account?.sessionCache) headers.set(SESSION_CACHE_HEADER, account.sessionCache)
    if (account?.workspace && !path.startsWith('/api/auth/')) headers.set('cookie', `mikka-workspace=${account.workspace}`)
    if (bootstrap) markStartup('main.bootstrap.network.start')
    const signal = init.signal ? AbortSignal.any([this.network.signal, init.signal]) : this.network.signal
    const response = await this.options.fetch(target.href, { ...init, signal, headers, credentials: 'omit', redirect: 'error', cache: 'no-store' })
    if (bootstrap) markStartup('main.bootstrap.headers')
    if (account) await this.rememberCache(account, response.status === 401 ? '' : responseSessionCache(response.headers))
    if (bootstrap) markStartup('main.bootstrap.cache.end')
    // Only main says a 401 left the session intact; a server cannot.
    return response.headers.has(DESKTOP_SESSION_ACTIVE_HEADER) ? withSessionActive(response, false) : response
  }

  /** Only a fresh, definitive session rejection signs out the user.
   * Transient failures leave the stored identity intact. */
  private sessionVerdict(account: StoredSession): Promise<SessionVerdict> {
    const key = JSON.stringify([this.accountKey(account), account.token])
    const pending = this.revalidations.get(key)
    if (pending) return pending
    const check = (async (): Promise<SessionVerdict> => {
      try {
        const response = await this.fetchAs('/api/auth/get-session?disableCookieCache=true', { signal: AbortSignal.timeout(15_000) }, account)
        if (response.status === 401) return 'expired'
        if (response.status !== 200) return 'unknown'
        const body: unknown = await response.json().catch(() => undefined)
        if (body === undefined) return 'unknown'
        return publicSession(body)?.user.id === account.identity.user.id ? 'confirmed' : 'expired'
      } catch { return 'unknown' }
    })().finally(() => this.revalidations.delete(key))
    this.revalidations.set(key, check)
    return check
  }

  /** Main-only primitive; callers supply known routes. Never accepts renderer credentials. */
  async request(path: string, init: RequestInit = {}, authenticated = true): Promise<Response> {
    const generation = this.generation
    await this.restore()
    if (generation !== this.generation) throw new Error('desktop_session_changed')
    const rpc = path === '/api/desktop/rpc' ? rpcEnvelope(init.body) : null
    const switchInput = rpc?.action === 'workspace.switchWorkspace' && rpc.args.length === 1 && rpc.args[0] && typeof rpc.args[0] === 'object' ? rpc.args[0] as { accountId?: unknown } : null
    if (authenticated && typeof switchInput?.accountId === 'string' && switchInput.accountId !== this.current?.identity.user.id) return this.switchAccount(path, init, switchInput.accountId, rpc?.version ?? 1)
    const token = authenticated ? this.current?.token : null
    const bootstrap = !!token && rpc?.action === 'desktop.bootstrap'
    const scope = authenticated ? this.scope() : null
    let response = await this.fetchAs(path, init, authenticated ? this.current : null, bootstrap)
    // A stale owner's failure must never sign out the newly selected account.
    // Successful stale data is rejected by the same boundary, including 401s.
    if (token && (token !== this.current?.token || scope !== this.scope())) return Response.json({ version: rpc?.version ?? 1, ok: false, error: { code: 'desktop_session_changed' } }, { status: 409 })
    if (token && this.current?.token === token) {
      // Workspace choice is not authentication. Only this exact, bounded selector
      // survives the response; all session cookies stay out of Chromium and IPC.
      const selected = responseWorkspace(response.headers)
      if (selected !== undefined) {
        const workspace = selected || undefined
        if (workspace !== this.current.workspace) {
          this.cancel(); this.generation++
          this.setCurrent({ ...this.current, workspace })
          this.options.scopeChanged?.()
          await this.persist()
        }
      }
    }
    if (response.status === 401 && token && this.current?.token === token) {
      // One route's 401 is not the session's verdict: a transient refusal on
      // /api/workspace/switcher used to sign the person out. Ask the session
      // endpoint itself, and sign out only when it says the session is gone.
      const account = this.current
      const definitive = path.split('?')[0] === '/api/auth/get-session'
      const verdict = definitive ? 'expired' : await this.sessionVerdict(account)
      if (verdict === 'expired') {
        await this.expire(account)
      } else if (this.current?.token === token && this.scope() === scope) {
        if ((!init.method || init.method === 'GET' || init.method === 'HEAD') && !init.signal?.aborted) {
          // A read can safely be asked once more; a write's 401 goes back to its caller.
          const retried = await this.fetchAs(path, init, this.current, bootstrap)
          if (token === this.current?.token && scope === this.scope()) response = retried
        }
        // Confirmed, the session holds, so this 401 refused the operation, not
        // the login: the same status and body, marked so the renderer keeps its
        // session. Without a verdict nothing is marked: the renderer reads the
        // 401 as it always has (sign in again), while main keeps the stored
        // session for the next check, and never vouches for one it could not confirm.
        if (verdict === 'confirmed' && response.status === 401 && token === this.current?.token) response = withSessionActive(response, true)
      }
    }
    // Password changes can rotate the current session. This private header is
    // never forwarded by the protocol and is accepted only for this exact RPC.
    const rotated = response.headers.get('x-mikka-session-token')
    if (response.ok && token && this.current?.token === token && rotated && rotated !== token && rpc?.action === 'account.changePassword') {
      const replacement = storedSession({ ...this.current, token: rotated, sessionCache: undefined })
      if (replacement) {
        this.cancel(); this.generation++
        this.setCurrent(replacement)
        await this.persist()
        try {
          const refreshed = await this.request('/api/auth/get-session', { signal: AbortSignal.timeout(15_000) })
          const identity = refreshed.ok ? publicSession(await refreshed.json()) : null
          if (!identity || identity.user.id !== replacement.identity.user.id) throw new Error('Session refresh failed')
          if (this.current?.token === rotated) { this.setCurrent({ ...this.current, identity }); await this.persist(); this.options.changed() }
        } catch {
          await this.expire(replacement)
        }
      }
    }
    if (response.ok && token && this.current?.token === token && path.split('?')[0] === '/api/workspace/switcher') response = await this.withSavedAccounts(response, init)
    if (response.ok && bootstrap && this.current?.token === token) {
      const profileScope = this.scope()
      const body = await response.clone().json().catch(() => null) as { version?: unknown; ok?: unknown; result?: unknown } | null
      if (token !== this.current?.token || profileScope !== this.scope()) return Response.json({ version: rpc.version, ok: false, error: { code: 'desktop_session_changed' } }, { status: 409 })
      const identity = body?.version === rpc.version && body.ok === true ? publicSession(body.result) : null
      // Existing profile edits already refresh bootstrap. Reuse that trusted
      // projection so a later session() read cannot put an older avatar/name
      // back into the UI. This is neither an owner switch nor a new auth read.
      if (identity && this.current && identity.user.id === this.current.identity.user.id && identity.session.id === this.current.identity.session.id && JSON.stringify(identity) !== JSON.stringify(this.current.identity)) {
        this.setCurrent({ ...this.current, identity })
        await this.persist()
      }
      if (token !== this.current?.token || profileScope !== this.scope()) return Response.json({ version: rpc.version, ok: false, error: { code: 'desktop_session_changed' } }, { status: 409 })
    }
    if (bootstrap) markStartup('main.bootstrap.response.end')
    return response
  }

  private async switchAccount(path: string, init: RequestInit, id: string, version: 0 | 1): Promise<Response> {
    const key = this.key(id)
    const target = this.current && this.saved.get(key)
    if (!target) return Response.json({ version, ok: false, error: { code: 'desktop_rpc_request_rejected' } }, { status: 403 })
    const generation = this.generation
    const previous = this.current?.token
    const response = await this.fetchAs(path, init, target)
    if (response.status === 401) {
      if ((!this.current || this.accountKey(this.current) !== key) && this.saved.get(key)?.token === target.token) { this.saved.delete(key); await this.persist() }
      return Response.json({ version, ok: false, error: { code: 'desktop_rpc_request_rejected' } }, { status: 403 })
    }
    const body = response.ok ? await response.clone().json().catch(() => null) as { ok?: unknown; result?: { ok?: unknown } } | null : null
    if (body?.ok !== true || body.result?.ok !== true || generation !== this.generation || previous !== this.current?.token) return response
    const selected = responseWorkspace(response.headers)
    this.cancel()
    if (await this.commitAccount({ ...target, ...(selected !== undefined ? { workspace: selected ?? undefined } : {}) }, ++this.generation)) this.options.changed()
    return response
  }

  private async withSavedAccounts(response: Response, init: RequestInit): Promise<Response> {
    const current = this.current
    if (!current) return response
    const body: unknown = await response.clone().json().catch(() => null)
    const own = accountChoice(body, current.identity.user.id)
    if (!own || !body || typeof body !== 'object') return response
    const other = [...this.saved.values()].filter(item => this.serverOf(item) === this.serverOf(current) && item.identity.user.id !== current.identity.user.id)
    const results = await Promise.all(other.map(async account => {
      try {
        const result = await this.fetchAs('/api/workspace/switcher', { ...init, method: 'GET', body: undefined, signal: AbortSignal.timeout(15_000) }, account)
        if (!result.ok) return null
        return accountChoice(await result.json(), account.identity.user.id)
      } catch { return null }
    }))
    if (current !== this.current) return Response.json({ error: 'desktop_session_changed' }, { status: 409 })
    const accounts = [own, ...results.filter(item => item !== null)]
    return Response.json({ ...(body as Record<string, unknown>), accounts }, { status: response.status, headers: { 'cache-control': 'no-store' } })
  }

  private async accept(token: unknown, identity: unknown, generation: number, sessionCache?: string, change?: BundledSessionChange): Promise<void> {
    const parsed = storedSession({ token, identity, sessionCache, ...(this.target !== this.home ? { server: this.target } : {}) })
    if (!parsed || generation !== this.generation) throw new Error('Sign-in expired / 登录已过期')
    const prior = this.saved.get(this.accountKey(parsed))
    // Same-account reauthentication replaces only that account; add-account
    // retains the other encrypted sessions, bounded like the web switcher.
    if (!prior && this.saved.size >= MAX_STORED_ACCOUNTS) throw new Error('desktop_account_limit_reached')
    if (!await this.commitAccount(parsed, generation)) return
    this.options.changed(change)
  }

  async signIn(input: unknown): Promise<void> {
    await this.restore()
    const value = (input ?? {}) as BundledSignIn
    if (typeof input !== 'object' || !input || (value.provider !== undefined && !['google', 'github'].includes(value.provider)) || (value.locale !== undefined && !['zh-CN', 'en'].includes(value.locale)) || (value.mode !== undefined && !['sign-in', 'sign-up'].includes(value.mode)) || (value.addAccount !== undefined && typeof value.addAccount !== 'boolean')) throw new Error('Invalid sign-in request / 登录请求无效')
    this.cancel()
    const generation = ++this.generation
    await this.options.vault.ensureAvailable()
    if (generation !== this.generation) return
    const state = randomBytes(32).toString('base64url')
    const verifier = randomBytes(32).toString('base64url')
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const next = safeAppNext(value.next)
    const listener = await startBundledLoopback(state, code => {
      if (generation !== this.generation) return
      this.cancel()
      void (async () => {
        const response = await this.request('/api/desktop/exchange', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ state, code, verifier, client: 'bundled' }), signal: AbortSignal.timeout(30_000),
        }, false)
        if (!response.ok) throw new Error('Sign-in exchange failed')
        const handoff = await response.json() as { token?: unknown } | null
        await this.accept(handoff?.token, handoff, generation, responseSessionCache(response.headers), { pendingReturn: true })
        // Navigation replaces the main document. Await a failure so the current
        // generation alone can fall back to its ordinary session notification.
        if (generation === this.generation) await this.options.returned(next)
      })().catch(() => { if (generation === this.generation) this.options.changed() })
    }, this.options.appLink?.())
    if (generation !== this.generation) { listener.close(); return }
    this.listener = listener
    this.timeout = setTimeout(() => { if (generation === this.generation) this.cancel() }, 10 * 60_000)
    this.timeout.unref()
    try {
      const response = await this.request('/api/desktop/begin', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ state, callback: listener.callback, challenge }), signal: AbortSignal.timeout(15_000),
      }, false)
      if (!response.ok || generation !== this.generation) throw new Error('Sign-in registration failed / 登录登记失败')
      const base = remoteBase(this.target)
      const route = `${base.pathname.replace(/\/$/, '')}/${value.mode === 'sign-up' ? 'sign-up' : 'sign-in'}`
      const url = new URL(route, base.origin)
      url.search = new URLSearchParams({ desktop: '1', desktop_state: state, desktop_next: next, desktop_callback: listener.callback }).toString()
      if (value.provider) url.searchParams.set('continue', value.provider)
      if (value.addAccount) url.searchParams.set('addAccount', '1')
      await this.options.openExternal(url.href)
    } catch (error) { if (generation === this.generation) this.cancel(); throw error }
  }

  async signInEmail(input: unknown): Promise<{ code?: string; status?: number } | null> {
    await this.restore()
    if (!input || typeof input !== 'object') return { code: 'INVALID_EMAIL_OR_PASSWORD', status: 400 }
    const { email, password } = input as { email?: unknown; password?: unknown }
    if (typeof email !== 'string' || email.length > 320 || !email.includes('@') || typeof password !== 'string' || password.length < 1 || password.length > 4096) return { code: 'INVALID_EMAIL_OR_PASSWORD', status: 400 }
    this.cancel()
    const generation = ++this.generation
    await this.options.vault.ensureAvailable()
    if (generation !== this.generation) return { code: 'INVALID_EMAIL_OR_PASSWORD', status: 401 }
    const response = await this.request('/api/auth/sign-in/email', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }), signal: AbortSignal.timeout(30_000),
    }, false)
    const body = await response.json() as { token?: unknown; code?: unknown; twoFactorRedirect?: unknown }
    if (!response.ok) return { code: typeof body.code === 'string' && /^[A-Z0-9_]{1,100}$/.test(body.code) ? body.code : 'INVALID_EMAIL_OR_PASSWORD', status: response.status }
    if (generation === this.generation && body.twoFactorRedirect === true) return { code: 'TWO_FACTOR_REQUIRED', status: 403 }
    if (typeof body.token !== 'string' || generation !== this.generation) return { code: 'INVALID_EMAIL_OR_PASSWORD', status: 401 }
    const initialCache = responseSessionCache(response.headers)
    const base = remoteBase(this.target)
    const identityHeaders = new Headers({ authorization: `Bearer ${body.token}`, origin: base.origin, 'x-mikka-client': 'desktop', 'x-mikka-client-version': this.options.version, 'x-mikka-desktop-protocol': '1', ...HOSTED_API_HEADERS })
    if (initialCache) identityHeaders.set(SESSION_CACHE_HEADER, initialCache)
    // Use the newly returned token only in main, before exposing public identity.
    const identityResponse = await this.options.fetch(new URL(`${base.pathname.replace(/\/$/, '')}/api/auth/get-session`, base.origin).href, {
      headers: identityHeaders,
      redirect: 'error', cache: 'no-store', credentials: 'omit', signal: AbortSignal.any([this.network.signal, AbortSignal.timeout(15_000)]),
    })
    if (!identityResponse.ok) return { code: 'INVALID_EMAIL_OR_PASSWORD', status: 401 }
    await this.accept(body.token, await identityResponse.json(), generation, responseSessionCache(identityResponse.headers) ?? initialCache)
    return null
  }

  /** Revoke only on the selected issuer. Disconnecting an inactive issuer is local. */
  async signOut(url?: string): Promise<void> {
    await this.restore()
    const server = url === undefined ? this.target : canonicalServerUrl(url)
    const leaving = [...this.saved.values()].filter(account => this.serverOf(account) === server)
    if (server !== this.target) {
      for (const account of leaving) this.saved.delete(this.accountKey(account))
      if (leaving.length) await this.persist()
      return
    }
    this.generation++; this.cancel()
    await this.retire()
    const revocation = Promise.all(leaving.map(account => this.fetchAs('/api/auth/sign-out', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(10_000) }, account).catch(() => null)))
    for (const account of leaving) this.saved.delete(this.accountKey(account))
    if (this.target === server) this.activeUserId = null
    await this.persist()
    this.options.changed()
    await revocation
  }
}

type SessionVerdict = 'confirmed' | 'expired' | 'unknown'

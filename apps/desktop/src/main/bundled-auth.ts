import { createHash, randomBytes } from 'node:crypto'
import type { BundledSession, BundledSignIn } from '@mikka/protocol/bridge'
import { DESKTOP_SESSION_ACTIVE_HEADER, HOSTED_API_HEADERS } from '@mikka/protocol/version'
import { remoteBase, safeAppNext } from './bundled-policy'
import { startBundledLoopback } from './bundled-loopback'
import type { LoopbackAuthServer } from './loopback'
import { publicSession, responseSessionCache, SESSION_CACHE_HEADER, storedSession, type SessionVault, type StoredSession } from './session-vault'
import { accountChoice, responseWorkspace, rpcEnvelope } from './bundled-accounts'
import { openBundledWebPage } from './bundled-web'
import { canonicalServerUrl } from './server-discovery'
import { markStartup } from '../startup'
import type { BundledSessionChange } from './bundled-session-change'

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>

/**
 * Whether URL serialization kept a checked path (no controls, whitespace,
 * backslashes or dot segments) as written. Serialization may only
 * percent-encode the path set's characters and non-ASCII; `^` is compared
 * either way, as URL parsers differ on it.
 */
export function sameUrlPath(serialized: string, path: string): boolean {
  let expected: string
  try { expected = path.replace(/[^\x21-\x7e]|["<>`{}]/gu, character => encodeURIComponent(character)) } catch { return false }
  const caret = (value: string) => value.replace(/%5e/gi, '^')
  return caret(serialized) === caret(expected)
}

export class BundledAuth {
  private current: StoredSession | null = null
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
  constructor(private readonly options: {
    serverUrl: string; version: string; fetch: Fetcher; vault: SessionVault
    openExternal(url: string): Promise<void>; changed(change?: BundledSessionChange): void; returned(next: string): void | Promise<void>
    scopeChanged?(): void
    /** A new app link for the browser's callback page to open (app-link.ts). */
    appLink?(): string
    /** The sign-in page's server at launch (server-directory.ts); the built-in one otherwise. */
    target?: string
    /** The sign-in target followed a newly selected account. */
    targetChanged?(url: string): void
    /** A server's public label for the account switcher. */
    describe?(url: string): { url: string; cloud: boolean; name: string | null }
  }) {
    this.home = canonicalServerUrl(options.serverUrl)
    this.target = options.target ? canonicalServerUrl(options.target) : this.home
  }

  /** An account's own server; exact canonical spelling, compared as a string. */
  serverOf(account: StoredSession): string { return account.server ?? this.home }
  /** The server the window talks to: the current account's, or the sign-in target. */
  serverUrl(): string { return this.current ? this.serverOf(this.current) : this.target }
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
    await this.whenRestored()
    const next = canonicalServerUrl(url)
    if (next === this.target) return
    this.cancel(); this.generation++
    this.target = next
    if (!this.current) this.options.changed()
  }
  private follow(account: StoredSession): void {
    const server = this.serverOf(account)
    if (server === this.target) return
    this.target = server
    this.options.targetChanged?.(server)
  }

  restore(): Promise<void> {
    // The local window can load while the OS keychain reads. Every credential
    // operation joins this same barrier; a still-loading account is not signed out.
    return this.restoration ??= this.options.vault.loadAccounts().then(stored => {
      this.saved.clear()
      for (const account of stored?.accounts ?? []) this.saved.set(account.identity.user.id, account)
      this.current = stored?.activeUserId ? this.saved.get(stored.activeUserId) ?? null : null
      if (this.current) this.follow(this.current)
    })
  }
  whenRestored(): Promise<void> { return this.restoration ?? Promise.resolve() }
  private snapshot() {
    if (this.current) this.saved.set(this.current.identity.user.id, this.current)
    return this.saved.size ? { activeUserId: this.current?.identity.user.id ?? null, accounts: [...this.saved.values()] } : null
  }
  private serializeStorage<T>(work: () => Promise<T>): Promise<T> {
    const result = this.pendingStorage.then(work)
    this.pendingStorage = result.then(() => {}, () => {})
    return result
  }
  private persist(): Promise<void> {
    if (this.current) this.saved.set(this.current.identity.user.id, this.current)
    // Read state when the queued operation starts, so an older read's cache
    // update cannot overwrite a newly committed account on disk.
    return this.serializeStorage(() => this.options.vault.saveAccounts(this.snapshot()))
  }
  private async commitAccount(account: StoredSession, generation: number): Promise<boolean> {
    return this.serializeStorage(async () => {
      if (generation !== this.generation) return false
      const prior = this.saved.get(account.identity.user.id)
      const inheritedCache = prior?.token === account.token && prior.sessionCache === account.sessionCache
      const next = new Map(this.saved)
      next.set(account.identity.user.id, account)
      const candidate = { activeUserId: account.identity.user.id, accounts: [...next.values()] }
      const written = JSON.stringify(candidate)
      await this.options.vault.saveAccounts(candidate)
      if (generation !== this.generation) {
        // A cancelled handoff/signout must not reappear after restarting.
        await this.options.vault.saveAccounts(this.snapshot())
        return false
      }
      const latest = this.saved.get(account.identity.user.id)
      if (inheritedCache && latest?.token === account.token) account = { ...account, sessionCache: latest.sessionCache }
      this.saved.set(account.identity.user.id, account)
      this.current = account
      this.follow(account)
      // Preserve concurrent revocations and cache updates of other accounts.
      const current = this.snapshot()
      if (JSON.stringify(current) !== written) await this.options.vault.saveAccounts(current)
      return true
    })
  }
  private async rememberCache(account: StoredSession, value: string | undefined): Promise<void> {
    const retained = this.saved.get(account.identity.user.id)
    if (value === undefined || retained?.token !== account.token || retained.sessionCache === (value || undefined)) return
    if (value) retained.sessionCache = value
    else delete retained.sessionCache
    if (this.current?.token === account.token && this.current.identity.user.id === account.identity.user.id) {
      if (value) this.current.sessionCache = value
      else delete this.current.sessionCache
    }
    await this.persist()
  }
  /**
   * The credentials main holds for any signed-in account: bearer tokens and
   * signed session caches. The protocol checks that no response it hands the
   * renderer carries one (bundled-protocol.ts). Main-only; never crosses IPC.
   */
  credentials(): string[] {
    const values = new Set<string>()
    for (const account of [this.current, ...this.saved.values()]) {
      if (account?.token) values.add(account.token)
      if (account?.sessionCache) values.add(account.sessionCache)
    }
    return [...values].filter(value => value.length >= 16)
  }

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
  private async fetchAs(path: string, init: RequestInit, account: StoredSession | null): Promise<Response> {
    const pathname = path.split('?', 1)[0]!
    // oxlint-disable-next-line no-control-regex -- URL construction strips TAB/CR/LF, so `.\n.` would become `..`.
    if (!path.startsWith('/api/') || path.includes('\\') || path.includes('#') || /[\x00-\x20\x7f]/.test(path) || /%(?:2f|5c|2e|25)/i.test(pathname) || pathname.split('/').some(part => part === '.' || part === '..')) throw new Error('Invalid backend path')
    const base = remoteBase(account ? this.serverOf(account) : this.target)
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
    const startupBootstrap = account !== null && path === '/api/desktop/rpc' && rpcEnvelope(init.body)?.action === 'desktop.bootstrap'
    if (startupBootstrap) markStartup('main.bootstrap.network.start')
    const response = await this.options.fetch(target.href, { ...init, headers, credentials: 'omit', redirect: 'error', cache: 'no-store' })
    if (startupBootstrap) markStartup('main.bootstrap.headers')
    if (account) await this.rememberCache(account, response.status === 401 ? '' : responseSessionCache(response.headers))
    if (startupBootstrap) markStartup('main.bootstrap.cache.end')
    // Only main says a 401 left the session intact; a server cannot.
    return response.headers.has(DESKTOP_SESSION_ACTIVE_HEADER) ? withSessionActive(response, false) : response
  }

  /**
   * What the session endpoint, asked fresh, says of this session:
   * - `confirmed`: a 200 naming this same user;
   * - `expired`: a definite no, a 401, a null session or another user;
   * - `unknown`: no verdict, a 403 (refused, not unknown to it), a 5xx, a
   *   timeout, a network failure or a body that is not JSON.
   * Only `expired` signs out, and only `confirmed` lets a 401 pass as a
   * refused operation (request below).
   */
  private sessionVerdict(account: StoredSession): Promise<SessionVerdict> {
    const pending = this.revalidations.get(account.token)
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
    })().finally(() => this.revalidations.delete(account.token))
    this.revalidations.set(account.token, check)
    return check
  }

  /** Main-only primitive; callers supply known routes. Never accepts renderer credentials. */
  async request(path: string, init: RequestInit = {}, authenticated = true): Promise<Response> {
    await this.whenRestored()
    const rpc = path === '/api/desktop/rpc' ? rpcEnvelope(init.body) : null
    const switchInput = rpc?.action === 'workspace.switchWorkspace' && rpc.args.length === 1 && rpc.args[0] && typeof rpc.args[0] === 'object' ? rpc.args[0] as { accountId?: unknown } : null
    if (authenticated && typeof switchInput?.accountId === 'string' && switchInput.accountId !== this.current?.identity.user.id) return this.switchAccount(path, init, switchInput.accountId, rpc?.version ?? 1)
    const token = authenticated ? this.current?.token : null
    const scope = authenticated ? this.scope() : null
    let response = await this.fetchAs(path, init, authenticated ? this.current : null)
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
          this.current = { ...this.current, workspace }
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
        if (this.current?.token === token) {
          this.saved.delete(this.current.identity.user.id)
          this.current = null
          await this.persist()
          this.options.changed()
        }
      } else if (this.current?.token === token) {
        if ((!init.method || init.method === 'GET' || init.method === 'HEAD') && !init.signal?.aborted) {
          // A read can safely be asked once more; a write's 401 goes back to its caller.
          const retried = await this.fetchAs(path, init, this.current)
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
    if (response.ok && token && this.current?.token === token && rotated && rotated !== token && rpc) {
      const replacement = storedSession({ ...this.current, token: rotated, sessionCache: undefined })
      if (rpc.action === 'account.changePassword' && replacement) {
        this.cancel(); this.generation++
        this.current = replacement
        await this.persist()
        try {
          const refreshed = await this.request('/api/auth/get-session', { signal: AbortSignal.timeout(15_000) })
          const identity = refreshed.ok ? publicSession(await refreshed.json()) : null
          if (!identity) throw new Error('Session refresh failed')
          if (this.current?.token === rotated) { this.current = { ...this.current, identity }; await this.persist(); this.options.changed() }
        } catch {
          if (this.current?.token === rotated) { this.saved.delete(this.current.identity.user.id); this.current = null; await this.persist(); this.options.changed() }
        }
      }
    }
    if (response.ok && token && this.current?.token === token && path.split('?')[0] === '/api/workspace/switcher') response = await this.withSavedAccounts(response, init)
    if (response.ok && token && this.current?.token === token && rpc?.action === 'desktop.bootstrap') {
      const profileScope = this.scope()
      const body = await response.clone().json().catch(() => null) as { version?: unknown; ok?: unknown; result?: unknown } | null
      if (token !== this.current?.token || profileScope !== this.scope()) return Response.json({ version: rpc.version, ok: false, error: { code: 'desktop_session_changed' } }, { status: 409 })
      const identity = body?.version === rpc.version && body.ok === true ? publicSession(body.result) : null
      // Existing profile edits already refresh bootstrap. Reuse that trusted
      // projection so a later session() read cannot put an older avatar/name
      // back into the UI. This is neither an owner switch nor a new auth read.
      if (identity && this.current && identity.user.id === this.current.identity.user.id && identity.session.id === this.current.identity.session.id && JSON.stringify(identity) !== JSON.stringify(this.current.identity)) {
        this.current = { ...this.current, identity }
        await this.persist()
      }
      if (token !== this.current?.token || profileScope !== this.scope()) return Response.json({ version: rpc.version, ok: false, error: { code: 'desktop_session_changed' } }, { status: 409 })
    }
    if (token && rpc?.action === 'desktop.bootstrap') markStartup('main.bootstrap.response.end')
    return response
  }

  private async switchAccount(path: string, init: RequestInit, id: string, version: 0 | 1): Promise<Response> {
    const target = this.saved.get(id)
    if (!target) return Response.json({ version, ok: false, error: { code: 'desktop_rpc_request_rejected' } }, { status: 403 })
    const generation = this.generation
    const previous = this.current?.token
    const response = await this.fetchAs(path, init, target)
    if (response.status === 401) {
      if (this.saved.get(id)?.token === target.token) { this.saved.delete(id); await this.persist() }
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
    const other = [...this.saved.values()].filter(item => item.identity.user.id !== current.identity.user.id)
    const results = await Promise.all(other.map(async account => {
      try {
        const result = await this.fetchAs('/api/workspace/switcher', { ...init, method: 'GET', body: undefined, signal: AbortSignal.timeout(15_000) }, account)
        if (!result.ok) return null
        return accountChoice(await result.json(), account.identity.user.id)
      } catch { return null }
    }))
    if (current.token !== this.current?.token) return Response.json({ error: 'desktop_session_changed' }, { status: 409 })
    const accounts = [own, ...results.filter(item => item !== null)]
    // Each account names its server only when the accounts span more than one.
    const serverFor = (id: string) => this.serverOf(this.saved.get(id) ?? current)
    const labelled = new Set(accounts.map(choice => serverFor(choice.id))).size > 1
      ? accounts.map(choice => ({ ...choice, server: this.describe(serverFor(choice.id)) }))
      : accounts
    return Response.json({ ...(body as Record<string, unknown>), accounts: labelled }, { status: response.status, headers: { 'cache-control': 'no-store' } })
  }

  describe(url: string): { url: string; cloud: boolean; name: string | null } {
    return this.options.describe?.(url) ?? { url, cloud: url === this.home, name: null }
  }

  private async accept(value: unknown, generation: number, sessionCache?: string, change?: BundledSessionChange): Promise<void> {
    const input = value as { token?: unknown }
    const identity = publicSession(value)
    const parsed = storedSession({ token: input?.token, identity, sessionCache, ...(this.target !== this.home ? { server: this.target } : {}) })
    if (!parsed || generation !== this.generation) throw new Error('Sign-in expired / 登录已过期')
    // One user id names one account; the same id from another server is refused, never merged.
    const prior = this.saved.get(parsed.identity.user.id)
    if (prior && this.serverOf(prior) !== this.serverOf(parsed)) throw new Error('desktop_account_conflict')
    // Same-account reauthentication replaces only that account; add-account
    // retains the other encrypted sessions, bounded like the web switcher.
    if (!this.saved.has(parsed.identity.user.id) && this.saved.size >= 5) throw new Error('desktop_account_limit_reached')
    if (!await this.commitAccount(parsed, generation)) return
    this.options.changed(change)
  }

  async signIn(input: unknown): Promise<void> {
    await this.whenRestored()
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
        await this.accept(await response.json(), generation, responseSessionCache(response.headers), { pendingReturn: true })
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
    await this.whenRestored()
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
      redirect: 'error', cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(15_000),
    })
    if (!identityResponse.ok) return { code: 'INVALID_EMAIL_OR_PASSWORD', status: 401 }
    const identity = publicSession(await identityResponse.json())
    await this.accept({ ...identity, token: body.token }, generation, responseSessionCache(identityResponse.headers) ?? initialCache)
    return null
  }

  async signOut(): Promise<void> {
    await this.whenRestored()
    this.generation++; this.cancel()
    const revocation = Promise.all([...this.saved.values()].map(account => this.fetchAs('/api/auth/sign-out', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(10_000) }, account).catch(() => null)))
    this.current = null
    this.saved.clear()
    await this.persist()
    this.options.changed()
    await revocation
  }
  async accounts(): Promise<{ providerId: string }[]> {
    await this.whenRestored()
    if (!this.current) return []
    const response = await this.request('/api/auth/list-accounts', { signal: AbortSignal.timeout(15_000) })
    if (!response.ok) return []
    const value: unknown = await response.json()
    return Array.isArray(value) ? value.flatMap(item => item && typeof item === 'object' && typeof item.providerId === 'string' ? [{ providerId: item.providerId.slice(0, 100) }] : []) : []
  }
  async linkAccount(provider: unknown): Promise<void> {
    await this.whenRestored()
    if (provider !== 'google' && provider !== 'github') throw new Error('Invalid account provider')
    if (!this.current) throw new Error('Sign in first / 请先登录')
    // Linking requires the browser's explicit authenticated account confirmation.
    const base = remoteBase(this.serverOf(this.current))
    const url = new URL(`${base.pathname.replace(/\/$/, '')}/settings?section=account`, base.origin)
    if (!await openBundledWebPage(url.href, { serverUrl: base.href, auth: this, openExternal: this.options.openExternal })) throw new Error('Invalid account link target')
  }

  /** Disconnect: signs out every account on one server. The window moves to an
   * account on another server, or to the sign-in page. */
  async signOutServer(url: string): Promise<void> {
    await this.whenRestored()
    const server = canonicalServerUrl(url)
    const leaving = [...this.saved.values()].filter(account => this.serverOf(account) === server)
    this.generation++; this.cancel()
    const revocation = Promise.all(leaving.map(account => this.fetchAs('/api/auth/sign-out', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(10_000) }, account).catch(() => null)))
    for (const account of leaving) this.saved.delete(account.identity.user.id)
    if (this.current && this.serverOf(this.current) === server) {
      this.current = this.saved.values().next().value ?? null
      if (this.current) this.follow(this.current)
    }
    if (!this.current && this.target === server) { this.target = this.home; this.options.targetChanged?.(this.home) }
    await this.persist()
    this.options.changed()
    await revocation
  }
}

type SessionVerdict = 'confirmed' | 'expired' | 'unknown'

/** The same response with main's session mark set or removed. */
function withSessionActive(response: Response, active: boolean): Response {
  const headers = new Headers(response.headers)
  if (active) headers.set(DESKTOP_SESSION_ACTIVE_HEADER, '1')
  else headers.delete(DESKTOP_SESSION_ACTIVE_HEADER)
  const empty = response.status === 204 || response.status === 205 || response.status === 304
  return new Response(empty ? null : response.body, { status: response.status, statusText: response.statusText, headers })
}

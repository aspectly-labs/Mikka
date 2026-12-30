import { accountFile, officialAccount, sameAccount, type DesktopScope } from './server-policy'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { sanitizeAnalyticsEvent } from '../../../../lib/analytics-policy'
import type { BundledTelemetryState } from '@mikka/protocol/bridge'

// Desktop usage events and error reports, sent from main because the
// renderer's CSP reaches only the app origin. Every event, whoever made it,
// passes the web's allowlist (lib/analytics-policy.ts) after main adds its tags,
// so an event or property the web would drop never leaves here either.
//
// Nothing is sent when the build has no PostHog project (self-hosted and
// community builds), while the current account is on a self-hosted server, or
// once the person turns sharing off in Settings. Only an authenticated
// Cloud account can read or change its own saved preference.

export type TelemetryConfig = {
  /** The PostHog project's public ingestion key; empty means this build sends nothing. */
  key: string
  host: string
  version: string
  flavor: 'prod' | 'dev'
  publicSha: string
  overlaySha: string
}

type Sender = (url: string, init: RequestInit) => Promise<Response>
type QueuedEvent = { event: string; properties: Record<string, unknown>; timestamp: string }
type Preferences = { enabled: boolean }

async function readPreferences(file: string): Promise<Preferences | undefined> {
  try {
    const value: unknown = JSON.parse(await readFile(file, 'utf8'))
    return { enabled: !!value && typeof value === 'object' && 'enabled' in value && value.enabled === true }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : { enabled: false }
  }
}

const FLUSH_AT = 20
const FLUSH_AFTER_MS = 10_000
const QUEUE_LIMIT = 200
/** The same failure is worth one report per window, not one per retry. */
const REPEAT_WINDOW_MS = 10 * 60_000
/** At most this many of main's own reports in any hour, however long the app runs. */
const REPORT_LIMIT = 200
/** At most this many of the renderer's events in any hour: a page stuck in an
 * error loop or a hostile one cannot turn the person's machine into a firehose.
 * Counted apart from main's reports, so it cannot crowd them out. */
const RENDERER_EVENT_LIMIT = 500
const REPORT_LIMIT_WINDOW_MS = 60 * 60_000
/** The largest renderer event main reads at all: a real one (an exception with
 * its frames) is a few kilobytes. Anything larger is dropped before any parsing
 * or sanitizing, so a hostile page cannot stall main with a huge payload. */
export const RENDERER_EVENT_BYTES = 64 * 1024

/** Whether a renderer event is small enough to look at: a short name and properties that serialize within RENDERER_EVENT_BYTES. */
export function rendererEventWithinLimit(event: unknown, properties: unknown): boolean {
  if (typeof event !== 'string' || event.length > 100) return false
  if (properties === undefined) return true
  try {
    const serialized = JSON.stringify(properties)
    return serialized === undefined || serialized.length <= RENDERER_EVENT_BYTES
  } catch { return false }
}

/**
 * Desktop error reports carry the error's class, never its message (the
 * "name/code only" logging rule): the web's allowlist keeps a redacted message
 * for `$exception`, so on desktop each entry's value becomes its type. The
 * in-app stack frames (function, bundled file, line, column) stay for grouping.
 */
function withoutErrorMessages<T extends { event: string; properties: Record<string, unknown> }>(event: T): T {
  if (event.event !== '$exception' || !Array.isArray(event.properties.$exception_list)) return event
  const list = (event.properties.$exception_list as Record<string, unknown>[]).map(entry => ({ ...entry, value: entry.type }))
  return { ...event, properties: { ...event.properties, $exception_list: list } }
}

export class DesktopTelemetry {
  private controller = new AbortController()
  private owner: DesktopScope | null = null
  private loading: Promise<Preferences> | null = null
  private readonly queue: QueuedEvent[] = []
  private timer: ReturnType<typeof setTimeout> | null = null
  private readonly reported = new Map<string, number>()
  /** Report times in the last hour, oldest first. */
  private readonly reports: number[] = []
  /** The renderer's sent-event times in the last hour, oldest first. */
  private readonly rendererEvents: number[] = []

  constructor(private readonly config: TelemetryConfig, private readonly identity: () => DesktopScope | null, private readonly options: {
    file: string
    send?: Sender
    now?: () => number
  }) {}

  /** Cancel pending sends and forget the previous account's queue and choice. */
  scopeChanged(): void {
    this.controller.abort()
    this.controller = new AbortController()
    this.loading = null
    this.owner = null
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.queue.length = this.rendererEvents.length = this.reports.length = 0
    this.reported.clear()
  }

  private active() {
    const scope = this.identity()
    if (this.owner && !sameAccount(scope, this.owner)) this.scopeChanged()
    if (!scope || !this.config.key || !officialAccount(scope)) return null
    this.owner = scope
    return { file: accountFile(this.options.file, scope), signal: this.controller.signal, scope }
  }

  private load(file: string): Promise<Preferences> {
    // Respect a pre-upgrade installation opt-out. Only an explicit choice
    // for this official account can override it. Never migrate the shared file.
    return this.loading ??= readPreferences(file).then(async choice =>
      choice ?? await readPreferences(this.options.file) ?? { enabled: true })
  }

  async state(): Promise<BundledTelemetryState> {
    const active = this.active()
    if (active) {
      const { enabled } = await this.load(active.file)
      if (!active.signal.aborted && sameAccount(active.scope, this.identity())) return { available: true, enabled }
    }
    return { available: false, enabled: false }
  }

  async setEnabled(enabled: unknown): Promise<BundledTelemetryState> {
    if (typeof enabled !== 'boolean') throw new TypeError('telemetry_choice_invalid')
    const active = this.active()
    if (!active) return this.state()
    if (!enabled) { this.scopeChanged(); this.owner = active.scope }
    this.loading = Promise.resolve({ enabled })
    await mkdir(dirname(active.file), { recursive: true })
    const temporary = `${active.file}.${process.pid}.tmp`
    await writeFile(temporary, JSON.stringify({ enabled }), { mode: 0o600 })
    await rename(temporary, active.file)
    return this.state()
  }

  /** One event from the renderer, at most RENDERER_EVENT_LIMIT an hour. Never throws and never waits on the network. */
  capture(event: unknown, properties: unknown = {}): void {
    this.enqueue(event, properties, this.rendererEvents, RENDERER_EVENT_LIMIT)
  }

  /**
   * Queues one event that passed the allowlist. With a budget, the event counts
   * against it and is dropped once the hour's allowance is spent; only events
   * that would be sent count, so nothing is spent while sharing is off.
   */
  private enqueue(event: unknown, properties: unknown, budget?: number[], limit = 0): void {
    if (!this.config.key || typeof event !== 'string' || event.length > 100) return
    const input = properties && typeof properties === 'object' && !Array.isArray(properties) ? properties as Record<string, unknown> : {}
    const active = this.active()
    if (!active) return
    void this.load(active.file).then(preferences => {
      if (!preferences.enabled || active.signal.aborted || !sameAccount(active.scope, this.identity())) return
      const distinctId = active.scope.ownerId
      // Main's tags win over anything the renderer put under the same names.
      const sanitized = sanitizeAnalyticsEvent({ event, properties: {
        ...input,
        token: this.config.key, distinct_id: distinctId, $process_person_profile: true,
        $lib: 'mikka-desktop', $lib_version: this.config.version,
        app: 'mikka', runtime: 'electron', environment: this.config.flavor === 'prod' ? 'production' : 'development',
        platform: 'desktop', app_version: this.config.version,
        ...(this.config.publicSha ? { public_sha: this.config.publicSha } : {}),
        ...(this.config.overlaySha ? { overlay_sha: this.config.overlaySha } : {}),
      } })
      if (!sanitized) return
      if (budget) {
        const now = this.now()
        while (budget.length && now - budget[0]! >= REPORT_LIMIT_WINDOW_MS) budget.shift()
        if (budget.length >= limit) return
        budget.push(now)
      }
      if (this.queue.length >= QUEUE_LIMIT) this.queue.shift()
      this.queue.push({ ...withoutErrorMessages(sanitized), timestamp: new Date(this.now()).toISOString() })
      if (this.queue.length >= FLUSH_AT) void this.flush()
      else this.timer ??= setTimeout(() => { void this.flush() }, FLUSH_AFTER_MS)
    }).catch(() => {})
  }

  /**
   * A report main makes itself, at most once per kind in the repeat window and
   * REPORT_LIMIT an hour. Nothing is recorded or counted while nothing would be
   * sent (no key, a self-hosted account, sharing off), so turning sharing on
   * later starts with a full allowance and no stale suppression.
   */
  private report(key: string, event: string, properties: Record<string, unknown>): void {
    if (!this.config.key) return
    const active = this.active()
    if (!active) return
    void this.load(active.file).then(preferences => {
      if (!preferences.enabled || active.signal.aborted || !sameAccount(active.scope, this.identity())) return
      const now = this.now()
      while (this.reports.length && now - this.reports[0]! >= REPORT_LIMIT_WINDOW_MS) this.reports.shift()
      for (const [kind, at] of this.reported) if (now - at >= REPEAT_WINDOW_MS) this.reported.delete(kind)
      if (this.reported.has(key) || this.reports.length >= REPORT_LIMIT) return
      this.reported.set(key, now)
      this.reports.push(now)
      this.enqueue(event, properties)
    }).catch(() => {})
  }

  /** A renderer API call main refused or the server failed, by route template: never the path's ids. */
  apiFailure(failure: { route: string; method: string; status: number; code?: string }): void {
    this.report(`api:${failure.route}:${failure.method}:${failure.status}:${failure.code ?? ''}`, 'desktop_api_error', {
      route: failure.route, method: failure.method, status: failure.status, ...(failure.code ? { error_code: failure.code } : {}),
    })
  }

  /** A main-process error: its class only, never the message or stack. */
  mainError(error: unknown, source: 'uncaught_exception' | 'unhandled_rejection'): void {
    const name = error instanceof Error ? error.name : 'Error'
    this.report(`main:${source}:${name}`, 'desktop_main_error', { error_name: name, error_source: source })
  }

  /** A renderer, GPU or utility process that went away, and Electron's reason. */
  processGone(processType: string, reason: string): void {
    if (reason === 'clean-exit') return
    this.report(`gone:${processType}:${reason}`, 'desktop_process_gone', { process_type: processType, reason })
  }

  /** Sends what is queued; a failed send is dropped rather than retried. */
  async flush(): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = null }
    const active = this.active()
    if (!active || !this.queue.length) return
    const batch = this.queue.splice(0, this.queue.length)
    const send = this.options.send ?? ((url, init) => fetch(url, init))
    try {
      await send(`${this.config.host.replace(/\/$/, '')}/batch/`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, redirect: 'error', cache: 'no-store', credentials: 'omit',
        body: JSON.stringify({ api_key: this.config.key, batch }), signal: AbortSignal.any([active.signal, AbortSignal.timeout(10_000)]),
      })
    } catch {
      // Telemetry must never disturb the app; the next events start a fresh batch.
    }
  }

  private now(): number { return this.options.now?.() ?? Date.now() }
}

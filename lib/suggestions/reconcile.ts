import 'server-only'
import { trace } from '@opentelemetry/api'
import { and, eq, gte } from 'drizzle-orm'
import { db, pool } from '@/lib/db'
import { suggestions } from '@/lib/db/schema'
import { getComposio, runComposioAction } from '@/lib/composio'
import { listComposioPages } from '@/lib/composio-pagination'
import { redeliverFailedGitHubWebhooks, type RedeliveryResult } from './github-redelivery'
import { gmailNotification, notionSearchNotification, type ExternalNotification } from './notification'
import { ensureComposioTriggers } from './sources'
import { claimReconcilePerson, dueReconcilePeople, finishReconcilePerson } from './reconcile-people'
import { reconcileFence, ReconcileNoLongerOwned, type ScheduledWorkFence } from './reconcile-fence'
import { ingestNotifications } from './store'
import { clearComposioNeedsReconnect, markComposioNeedsReconnect } from '@/lib/composio-account-store'
import { decisionFailureScope, type DecisionBillingFailureCode, type ObservedDecisionFailure } from '@/lib/coordinator/decision-failure'

// The hourly backfill behind the webhooks (app/api/cron/suggestions-reconcile).
// It reads what each source holds now and ingests it like a webhook delivery;
// ingestNotifications skips anything already stored under the same external
// id, so only what a lost delivery missed is judged and added. GitHub is not
// re-read: Mikka's GitHub App asks GitHub to send its failed webhook
// deliveries again (./github-redelivery).

/** How far back the backfill looks. Longer than its interval, so one missed run is still covered. */
export const RECONCILE_WINDOW_MS = 26 * 60 * 60 * 1000
/** A person is re-reconciled well inside the window, so a sweep running late still reaches edits its previous pass already missed. */
const RECONCILE_DUE_MS = RECONCILE_WINDOW_MS - 2 * 60 * 60 * 1000
/** Notion pages per sweep are capped in case a workspace accumulates edits faster than the backfill can page. */
const NOTION_PAGE_LIMIT = 3
// Slack is left out: it is moving off Composio to Mikka's own Slack app.
const COMPOSIO_TOOLKITS = ['gmail', 'notion'] as const
const PEOPLE_CONCURRENCY = 4
/**
 * At most this many owners enter a pass; each queue orders its eligible owners oldest first. It bounds selected owners and outbound work; candidate discovery can inspect more local metadata.
 */
export const PEOPLE_PER_RUN = 100

/** A provider read that failed, with the connected account it ran through when it got that far. */
class ProviderReadError extends Error {
  constructor(message: string, readonly accountId?: string) { super(message) }
}

type Json = Record<string, unknown>
const record = (value: unknown): Json => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {}
const list = (value: unknown): Json[] => Array.isArray(value) ? value.map(record) : []

/** The same mail the Gmail trigger delivers; the Decisions API judges every message, Gmail's categories are only evidence. */
async function recentGmail(userId: string, readThrough: (accountId: string) => void): Promise<ExternalNotification[]> {
  const result = await runComposioAction(userId, 'fetch_recent_gmail', { query: 'in:inbox newer_than:2d', max_results: 50 })
  if ('error' in result) throw new ProviderReadError(result.error, result.accountId)
  readThrough(result.accountId)
  return list(result.data.messages).flatMap(message => ((notification => notification ? { ...notification, connectedAccountId: result.accountId } : [])(gmailNotification(userId, message))))
}

/**
 * Pages edited in the window. A page already on file under any edit time is
 * skipped: the trigger's edit time may be written differently from search's,
 * and a duplicate would show twice.
 */
async function recentNotion(userId: string, since: Date, readThrough: (accountId: string) => void, fence: ScheduledWorkFence): Promise<{ notifications: ExternalNotification[]; partialError?: ProviderReadError }> {
  const edited: Json[] = []
  let partialError: ProviderReadError | undefined
  let cursor: string | undefined
  for (let page = 0; page < NOTION_PAGE_LIMIT; page++) {
    await fence.check()
    const result = await runComposioAction(userId, 'list_recent_notion_pages', { page_size: 100, start_cursor: cursor })
    if ('error' in result) {
      if (!edited.length) throw new ProviderReadError(result.error, result.accountId)
      // A later page failed: keep what the earlier ones fetched, but report it — the pass is
      // not complete, so the marker stays due and the tail retries before the window ages out.
      partialError = new ProviderReadError(result.error, result.accountId)
      break
    }
    readThrough(result.accountId)
    const batch = list(result.data.results)
    edited.push(...batch)
    const data = record(result.data)
    // Sorted newest first: once a page's oldest item is outside the window, every later page is too.
    const oldest = Date.parse(String(batch[batch.length - 1]?.last_edited_time ?? ''))
    if (data.has_more !== true || typeof data.next_cursor !== 'string' || !data.next_cursor
      || (Number.isFinite(oldest) && oldest < since.getTime())) break
    cursor = data.next_cursor
  }
  const pages = edited.flatMap(page => notionSearchNotification(userId, page) ?? []).filter(page => page.occurredAt >= since)
  if (!pages.length) return { notifications: [], partialError }
  const known = await db.select({ externalId: suggestions.externalId }).from(suggestions)
    .where(and(eq(suggestions.userId, userId), eq(suggestions.source, 'notion'), gte(suggestions.createdAt, new Date(since.getTime() - RECONCILE_WINDOW_MS))))
  const pageId = (externalId: string) => externalId.split(':')[0]
  const knownPages = new Set(known.map(row => pageId(row.externalId)))
  return { notifications: pages.filter(page => !knownPages.has(pageId(page.externalId))), partialError }
}

/**
 * Whether a provider refused the person's own authorization (a revoked or
 * expired token), as opposed to Mikka or the provider failing. Only the person
 * can fix that by reconnecting the app, so the run skips them and carries on.
 */
export function needsReconnect(message: string): boolean {
  if (/\b(?:token_invalid|invalid_token|invalid_grant|token_expired|unauthorized|unauthenticated)\b/i.test(message)) return true
  if (/"status"\s*:\s*401\b/.test(message) || /\b401\b.*\b(?:unauthori[sz]ed|token)\b/i.test(message)) return true
  return false
}

export interface ReconcileResult {
  people: number; read: Record<string, number>; failed: Record<string, number>
  /** Connections whose provider refused the person's authorization: theirs to reconnect, not a failed run. */
  reconnect: Record<string, number>
  deferred: number; linear: { deliveries: number; notifications: number }; github: RedeliveryResult | null
  /**
   * People whose pass was still running at the deadline: the run stopped waiting for them (a stalled
   * provider call or database connection would otherwise hold the response past the route's limit).
   * Their writes are idempotent and they stay due, so the next run takes them again. Counted in `deferred` too.
   */
  overran?: number
}

async function ingestGmail(notifications: ExternalNotification[], fence: ScheduledWorkFence): Promise<void> {
  const reasons = new Set<ObservedDecisionFailure>()
  const billingCodes = new Set<DecisionBillingFailureCode>()
  try {
    await decisionFailureScope.run({ onFailure: (purpose, reason, billingCode) => {
      if (purpose !== 'attention') return
      reasons.add(reason)
      if (reason === 'billing_refused' && billingCode) billingCodes.add(billingCode)
    } }, () => ingestNotifications(notifications, { fence }))
  } catch (error) {
    // Record all observed reasons without overwriting concurrent Gmail passes.
    try {
      const span = trace.getActiveSpan()
      const prefix = 'mikka.cron.suggestions_reconcile.gmail_ingest_'
      span?.setAttribute(prefix + 'failed', true)
      for (const reason of reasons) span?.setAttribute(prefix + reason, true)
      for (const code of billingCodes) span?.setAttribute(prefix + 'billing_code_' + code, true)
    } catch { /* tracing never changes the failed pass */ }
    throw error
  }
}

/** Returns how many provider reads failed; the caller only stamps a clean pass as reconciled. */
async function reconcilePerson(userId: string, toolkits: readonly string[], since: Date, result: ReconcileResult, fence: ScheduledWorkFence): Promise<number> {
  let failedReads = 0
  let readThroughAccount: string | null = null
  const readThrough = (accountId: string) => { readThroughAccount = accountId }
  const readers: Record<string, () => Promise<{ notifications: ExternalNotification[]; partialError?: ProviderReadError }>> = {
    gmail: async () => ({ notifications: await recentGmail(userId, readThrough) }),
    notion: () => recentNotion(userId, since, readThrough, fence),
  }
  for (const toolkit of toolkits) {
    await fence.check()
    readThroughAccount = null
    try {
      const { notifications, partialError } = await readers[toolkit]()
      await fence.check()
      // It works again (or was reconnected in place): it no longer needs reconnection.
      const activeAccount = readThroughAccount
      if (activeAccount) await db.transaction(async tx => {
        await fence.lock(tx)
        await clearComposioNeedsReconnect(userId, activeAccount, tx)
      })
        .catch((error: unknown) => { if (error instanceof ReconcileNoLongerOwned) throw error; console.error('Could not clear a reconnect mark', error instanceof Error ? error.name : 'unknown') })
      await fence.check()
      if (toolkit === 'gmail') await ingestGmail(notifications, fence)
      else await ingestNotifications(notifications, { fence })
      result.read[toolkit] = (result.read[toolkit] ?? 0) + notifications.length
      // The fetched pages are in; the failed tail still counts the pass as failed.
      if (partialError) throw partialError
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      await fence.check()
      if (needsReconnect(message)) {
        // The provider's answer is not logged: it is about the person's credentials.
        result.reconnect[toolkit] = (result.reconnect[toolkit] ?? 0) + 1
        console.warn(`Suggestions backfill skipped ${toolkit}: the connection needs reconnecting`)
        // The connected-apps list then offers the person a reconnect for that account.
        const accountId = error instanceof ProviderReadError ? error.accountId : undefined
        if (accountId) await db.transaction(async tx => {
          await fence.lock(tx)
          await markComposioNeedsReconnect(userId, toolkit, accountId, new Date(), tx)
        })
          .catch((markError: unknown) => { if (markError instanceof ReconcileNoLongerOwned) throw markError; console.error('Could not mark a connection for reconnecting', markError instanceof Error ? markError.name : 'unknown') })
        continue
      }
      result.failed[toolkit] = (result.failed[toolkit] ?? 0) + 1
      failedReads++
      console.error(`Suggestions backfill could not read ${toolkit}`, error instanceof Error ? error.name : 'unknown')
    }
  }
  return failedReads
}

/**
 * Backfills the window for previously enrolled owners and discovers supported
 * local connections whose bootstrap never registered them. Stops starting new people after
 * `deadline`; they are covered by the next run while still in the window.
 */
export async function reconcileSuggestions({ now = new Date(), deadline = Infinity }: { now?: Date; deadline?: number } = {}): Promise<ReconcileResult> {
  const since = new Date(now.getTime() - RECONCILE_WINDOW_MS)
  const result: ReconcileResult = { people: 0, read: {}, failed: {}, reconnect: {}, deferred: 0, linear: { deliveries: 0, notifications: 0 }, github: null }
  try { result.github = await redeliverFailedGitHubWebhooks({ now, deadline }) }
  catch (error) {
    result.failed.github = 1
    console.error('Suggestions backfill could not redeliver GitHub webhooks', error instanceof Error ? error.name : 'unknown')
  }
  if (Date.now() >= deadline) return result
  const composio = getComposio()
  if (!composio) return result
  const people = await dueReconcilePeople(pool, now, RECONCILE_DUE_MS, PEOPLE_PER_RUN)
  for (let index = 0; index < people.length; index += PEOPLE_CONCURRENCY) {
    if (Date.now() > deadline) { result.deferred = people.length - index; break }
    const batch = people.slice(index, index + PEOPLE_CONCURRENCY)
    let settled = 0
    const passes = Promise.all(batch.map(async owner => {
      const { userId, missing } = owner
      let token: string | null = null
      let succeeded = false
      try {
        token = await claimReconcilePerson(pool, owner, now, RECONCILE_DUE_MS)
        if (!token) return
        const fence = reconcileFence(userId, token, deadline)
        const accounts = await listComposioPages(cursor => composio.connectedAccounts.list({ userIds: [userId], toolkitSlugs: [...COMPOSIO_TOOLKITS], statuses: ['ACTIVE'], cursor }), fence.check)
        const toolkits = [...new Set(accounts.filter(account => account.status === 'ACTIVE' && !account.isDisabled).map(account => account.toolkit.slug.toLowerCase()))]
          .filter(toolkit => (COMPOSIO_TOOLKITS as readonly string[]).includes(toolkit))
        await fence.check()
        result.people++
        // A lost subscription is the likeliest reason deliveries stopped; re-create it (at most hourly).
        // It runs for everyone swept, so a person with nothing connected still advances their check.
        await ensureComposioTriggers(userId, { force: missing, leaseToken: token, deadline })
        const failedReads = toolkits.length ? await reconcilePerson(userId, toolkits, since, result, fence) : 0
        await fence.check()
        succeeded = !failedReads
      } catch (error) {
        if (error instanceof ReconcileNoLongerOwned) return
        result.failed.composio = (result.failed.composio ?? 0) + 1
        console.error('Suggestions backfill could not list connected apps', error instanceof Error ? error.name : 'unknown')
      } finally {
        try {
          if (token) await finishReconcilePerson(pool, userId, token, succeeded, now)
        } catch (error) {
          result.failed.composio = (result.failed.composio ?? 0) + 1
          console.error('Could not finish suggestions reconcile claim', error instanceof Error ? error.name : 'unknown')
        } finally { settled++ }
      }
    }))
    // The deadline bounds the run, not only when the next batch starts: a pass stuck on a call
    // that never answers is left behind (and taken again next run) instead of holding the response.
    if (!await beforeDeadline(passes, deadline)) {
      result.overran = batch.length - settled
      result.deferred = people.length - index - settled
      console.warn(`Suggestions backfill stopped waiting at its deadline: ${result.overran} passes still running`)
      break
    }
  }
  return result
}

/** Whether `work` settles before `deadline`; it is never cancelled, only no longer waited for. */
async function beforeDeadline(work: Promise<unknown>, deadline: number): Promise<boolean> {
  if (!Number.isFinite(deadline)) { await work; return true }
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<false>(resolve => { timer = setTimeout(resolve, Math.max(0, deadline - Date.now()), false) })
  try { return await Promise.race([work.then(() => true as const), late]) }
  finally { clearTimeout(timer) }
}

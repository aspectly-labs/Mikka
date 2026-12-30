import { AsyncLocalStorage } from 'node:async_hooks'
import { connectForCommitEffects } from '../db/commit-effects'
import type { Pool, PoolClient } from 'pg'
import { MailboxError } from '@/lib/mailbox-error'
import { mailboxDiagnostic } from '@/lib/mailbox-diagnostics'
import { cancelMailboxBackend } from '@/lib/mailbox-pg-cancel'
import { waitForMailboxGuard, type MailboxTransactionGuard, type MailboxTransactionLease } from '@/lib/mailbox-transaction-guard'

export interface WriteActor { userId: string; sessionId: string }
export interface WriteRequestContext { signal?: AbortSignal; actor?: WriteActor; guard?: MailboxTransactionGuard; modelRun?: { ownerId: string; botId: string | null; workspaceId: string | null; runId: string }; /** Host-verified review of one exact prepared write; it can only stop it. */ nativeWriteReview?: import('./native-write-review').NativeWriteReview }
export interface WriteTransactionOptions<T = unknown> {
  /** Mailbox membership needs an ACK witness, then APP release before WS close. */
  purpose?: 'mailbox'
  signal?: AbortSignal
  /** Acquired only after work holds APP authorization locks; retained through COMMIT. */
  guard?: MailboxTransactionGuard
  authorizeCommit?: (client: PoolClient) => Promise<void>
  /** Runs after host authorization lease acquisition and before COMMIT. */
  guardedWork?: (client: PoolClient, value: T, lease: MailboxTransactionLease | undefined, signal: AbortSignal) => Promise<T>
  begin?: 'BEGIN' | 'BEGIN ISOLATION LEVEL REPEATABLE READ'
  /** Host/test dependency only. Never selected by request arguments. */
  cancel?: typeof cancelMailboxBackend
}

// Cancellation control EOF is not the result of the original SQL.
function pendingQueries(mailbox: boolean) {
  const queries = new Set<Promise<unknown>>()
  const track = <V>(pending: Promise<V>): Promise<V> => {
    const settled = Promise.allSettled([pending])
    queries.add(settled)
    void settled.then(([result]) => {
      queries.delete(settled)
      if (mailbox && result.status === 'fulfilled') mailboxDiagnostic('app.query.end')
      else if (mailbox && result.status === 'rejected') {
        const code = result.reason?.code
        mailboxDiagnostic('app.query.error', { sqlState: /^[A-Z0-9]{5}$/.test(code) ? code : undefined })
      }
    })
    return pending
  }
  return { queries, track }
}

function commitFailure(mailbox: boolean, committed: boolean, cause: unknown) {
  const state = committed ? 'committed' : 'unconfirmed'
  if (mailbox) return new MailboxError(committed
    ? 'Mailbox effect committed; membership lease lost during finalization. Reconcile using the original stable key'
    : 'Mailbox commit outcome unconfirmed; reconcile using the original stable key', 409, state, { cause })
  return new MailboxError(committed ? 'writeCommitFinalizationFailed' : 'writeCommitUnconfirmed', committed ? 503 : 409, state, { cause })
}

/** Transaction ownership only, never approval/effect authority. A cancelled or
 * uncertain connection is discarded, never returned to another pool borrower.
 * No retry, new credentials, session claim writer or secondary ledger. */
export async function writeTransaction<T>(pool: Pick<Pool, 'connect'>, work: (client: PoolClient) => Promise<T>, options: WriteTransactionOptions<T> = {}): Promise<T> {
  const mailbox = options.purpose === 'mailbox'
  const { queries, track } = pendingQueries(mailbox)
  const cancelled = (cause?: unknown) => new MailboxError(mailbox ? 'Mailbox authorization cancelled' : 'writeTransactionCancelled', mailbox ? 403 : 409, undefined, { cause })
  const controller = new AbortController()
  const signals = [options.signal, options.guard?.signal].filter((s): s is AbortSignal => !!s)
  const abort = () => controller.abort()
  const timer = mailbox ? setTimeout(abort, 20_000).unref() : undefined
  for (const signal of signals) { signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) abort() }
  let raw: PoolClient | undefined, lease: MailboxTransactionLease | undefined
  let beginSent = false, began = false, commitSent = false, committed = false, released = false, appCleanupFinished = false
  let guardPending: Promise<MailboxTransactionLease> | undefined, closingLease: Promise<void> | undefined
  let discard: Error | undefined, cancellation: Promise<unknown> | undefined, result!: T, failure: unknown
  const cleanupFailure = (cause: unknown) => {
    discard ??= cause instanceof Error ? cause : cancelled(cause)
    if (mailbox && failure) return // Keep the original denial, cancellation or COMMIT failure.
    failure = mailbox && commitSent ? commitFailure(true, committed, cause)
      : new MailboxError('writeTransactionCleanupUncertain', commitSent && !committed ? 409 : 503, committed ? 'committed' : commitSent ? 'unconfirmed' : undefined, { cause })
  }
  const check = () => { if (controller.signal.aborted) throw cancelled() }
  const onConnectionError = (cause?: Error) => { discard ??= cancelled(cause); controller.abort(cause) }
  const cancel = AsyncLocalStorage.bind(() => {
    discard ??= cancelled()
    if (raw && beginSent && !committed && !cancellation) cancellation = Promise.allSettled([Promise.resolve().then(() => (options.cancel ?? cancelMailboxBackend)(raw!))])
  })
  controller.signal.addEventListener('abort', cancel, { once: true })
  const safeRelease = () => {
    if (!raw || released) return
    released = true
    if (mailbox) mailboxDiagnostic('app.release', { backendPID: Reflect.get(raw, 'processID'), aborted: controller.signal.aborted, outcome: discard ? 'discard' : 'reuse' })
    try { raw.release(discard) } catch (cause) { cleanupFailure(cause) }
    finally { raw.removeListener?.('error', onConnectionError); raw.removeListener?.('end', onConnectionError) }
  }
  const closeLease = () => lease ? closingLease ??= Promise.resolve().then(() => lease!.close()) : Promise.resolve()
  try {
    check()
    const connection = connectForCommitEffects(pool).then(client => {
      raw = client // Register ownership before the abortable waiter can reject.
      client.on?.('error', onConnectionError); client.on?.('end', onConnectionError)
      if (mailbox) mailboxDiagnostic('app.checkout', { backendPID: Reflect.get(client, 'processID') })
      if (controller.signal.aborted) { discard ??= cancelled(); safeRelease(); throw discard }
      return client
    })
    raw = await waitForMailboxGuard(connection, controller.signal)
    const tx = new Proxy(raw, { get(target, key) {
      if (key === 'query') return (...args: unknown[]) => {
        check()
        return waitForMailboxGuard(track(Reflect.apply(target.query, target, args)), controller.signal)
      }
      if (key === 'release') return () => { throw Error('writeTransactionOwnsConnection') }
      const value = Reflect.get(target, key, target)
      return typeof value === 'function' ? value.bind(target) : value
    } })
    check()
    beginSent = true
    // Observe BEGIN itself, including a late ACK after its waiter is cancelled.
    await waitForMailboxGuard(track(raw.query(options.begin ?? 'BEGIN').then(() => { began = true })), controller.signal)
    check()
    result = await waitForMailboxGuard(work(tx), controller.signal)
    if (options.guard) {
      check()
      const pending = options.guard(tx, controller.signal).then(async acquired => {
        lease = acquired // Same ownership rule applies to a late authorization lease.
        // A lease arriving after the bounded caller has left still needs one
        // close, but cannot release WS ahead of the APP owner's cleanup.
        if (appCleanupFinished) await closeLease()
        return acquired
      })
      guardPending = pending
      lease = await waitForMailboxGuard(pending, controller.signal)
      lease.signal?.addEventListener('abort', abort, { once: true })
      if (lease.signal?.aborted) abort()
      await waitForMailboxGuard(lease.check(tx), controller.signal)
    }
    if (options.guardedWork) result = await waitForMailboxGuard(options.guardedWork(tx, result, lease, controller.signal), controller.signal)
    if (lease && options.guardedWork) await waitForMailboxGuard(lease.check(tx), controller.signal)
    if (options.authorizeCommit) await waitForMailboxGuard(options.authorizeCommit(tx), controller.signal)
    check()
    // No awaited host work between the final check and dispatching COMMIT.
    commitSent = true
    const pendingCommit = track(raw.query('COMMIT').then(value => { committed = true; return value }))
    await waitForMailboxGuard(pendingCommit, controller.signal)
    if (mailbox && lease) await waitForMailboxGuard(lease.check(), controller.signal)
  } catch (error) {
    if (!began || commitSent || controller.signal.aborted) discard ??= error instanceof Error ? error : cancelled(error)
    failure = commitSent ? commitFailure(mailbox, committed, error) : controller.signal.aborted ? cancelled(error) : error
  } finally {
    clearTimeout(timer)
    for (const signal of signals) signal.removeEventListener('abort', abort)
    lease?.signal?.removeEventListener('abort', abort)
    // One existing two-second cleanup budget covers control cancellation,
    // original SQL, rollback and lease cleanup; do not restart it per stage.
    const cleanupSignal = AbortSignal.timeout(2000)
    try {
      await waitForMailboxGuard(Promise.all(queries), cleanupSignal)
      // A connection error during that drain may have just started cancellation.
      await waitForMailboxGuard(cancellation ?? Promise.resolve(), cleanupSignal)
      controller.signal.removeEventListener('abort', cancel)
      if (raw && began && !commitSent && failure) {
        // Use the owner's raw executor: the request proxy correctly refuses
        // all late work after abort, including an attempted late COMMIT.
        await waitForMailboxGuard(track(raw.query('ROLLBACK')), cleanupSignal)
      }
    } catch (error) {
      cleanupFailure(error)
      // Bounded fallback is explicitly uncertain. Discard starts transport
      // teardown before releasing WS; it is not a database completion ACK.
      controller.signal.removeEventListener('abort', cancel)
      safeRelease()
    }
    if (mailbox) safeRelease()
    appCleanupFinished = true
    // COMMIT may have answered after its request waiter was cancelled. Preserve
    // that positive fact; no sent COMMIT is ever rolled back or retried here.
    if (committed && failure instanceof MailboxError && failure.commitState === 'unconfirmed') {
      failure = commitFailure(mailbox, true, failure.cause)
    }
    // A guard may have resolved just as its waiter was cancelled. Observe that
    // ownership transfer before closing; never report cleanup success on timeout.
    if (guardPending && !lease) {
      try { await waitForMailboxGuard(guardPending, cleanupSignal) }
      catch (error) { if (cleanupSignal.aborted) cleanupFailure(error); else failure ??= error }
    }
    try { await waitForMailboxGuard(closeLease(), cleanupSignal) }
    catch (error) { cleanupFailure(error) }
    safeRelease()
  }
  if (failure) throw failure
  return result
}

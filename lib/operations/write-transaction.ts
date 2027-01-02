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

interface WriteTransactionState {
  raw?: PoolClient
  lease?: MailboxTransactionLease
  beginSent: boolean
  began: boolean
  commitSent: boolean
  committed: boolean
  released: boolean
  appCleanupFinished: boolean
  guardPending?: Promise<MailboxTransactionLease>
  closingLease?: Promise<void>
  discard?: Error
  cancellation?: Promise<unknown>
  failure?: unknown
}

function createGuardedTransactionClient(
  raw: PoolClient,
  check: () => void,
  track: <V>(pending: Promise<V>) => Promise<V>,
  signal: AbortSignal,
): PoolClient {
  return new Proxy(raw, {
    get(target, key) {
      if (key === 'query') return (...args: unknown[]) => {
        check()
        return waitForMailboxGuard(track(Reflect.apply(target.query, target, args)), signal)
      }
      if (key === 'release') return () => { throw Error('writeTransactionOwnsConnection') }
      const value = Reflect.get(target, key, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

interface FinalizeWriteTransactionParams {
  state: WriteTransactionState
  mailbox: boolean
  timer: ReturnType<typeof setTimeout> | undefined
  signals: AbortSignal[]
  abort: () => void
  cancel: () => void
  controller: AbortController
  queries: Set<Promise<unknown>>
  track: <V>(pending: Promise<V>) => Promise<V>
  cleanupFailure: (cause: unknown) => void
  safeRelease: () => void
  closeLease: () => Promise<void>
}

async function finalizeWriteTransaction(params: FinalizeWriteTransactionParams): Promise<void> {
  const { state, mailbox, timer, signals, abort, cancel, controller, queries, track, cleanupFailure, safeRelease, closeLease } = params
  clearTimeout(timer)
  for (const signal of signals) signal.removeEventListener('abort', abort)
  state.lease?.signal?.removeEventListener('abort', abort)
  // One existing two-second cleanup budget covers control cancellation,
  // original SQL, rollback and lease cleanup; do not restart it per stage.
  const cleanupSignal = AbortSignal.timeout(2000)
  try {
    await waitForMailboxGuard(Promise.all(queries), cleanupSignal)
    // A connection error during that drain may have just started cancellation.
    await waitForMailboxGuard(state.cancellation ?? Promise.resolve(), cleanupSignal)
    controller.signal.removeEventListener('abort', cancel)
    if (state.raw && state.began && !state.commitSent && state.failure) {
      // Use the owner's raw executor: the request proxy correctly refuses
      // all late work after abort, including an attempted late COMMIT.
      await waitForMailboxGuard(track(state.raw.query('ROLLBACK')), cleanupSignal)
    }
  } catch (error) {
    cleanupFailure(error)
    // Bounded fallback is explicitly uncertain. Discard starts transport
    // teardown before releasing WS; it is not a database completion ACK.
    controller.signal.removeEventListener('abort', cancel)
    safeRelease()
  }
  if (mailbox) safeRelease()
  state.appCleanupFinished = true
  // COMMIT may have answered after its request waiter was cancelled. Preserve
  // that positive fact; no sent COMMIT is ever rolled back or retried here.
  if (state.committed && state.failure instanceof MailboxError && state.failure.commitState === 'unconfirmed') {
    state.failure = commitFailure(mailbox, true, state.failure.cause)
  }
  // A guard may have resolved just as its waiter was cancelled. Observe that
  // ownership transfer before closing; never report cleanup success on timeout.
  if (state.guardPending && !state.lease) {
    try { await waitForMailboxGuard(state.guardPending, cleanupSignal) }
    catch (error) { if (cleanupSignal.aborted) cleanupFailure(error); else state.failure ??= error }
  }
  try { await waitForMailboxGuard(closeLease(), cleanupSignal) }
  catch (error) { cleanupFailure(error) }
  safeRelease()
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
  const state: WriteTransactionState = { beginSent: false, began: false, commitSent: false, committed: false, released: false, appCleanupFinished: false }
  let result!: T
  const cleanupFailure = (cause: unknown) => {
    state.discard ??= cause instanceof Error ? cause : cancelled(cause)
    if (mailbox && state.failure) return // Keep the original denial, cancellation or COMMIT failure.
    state.failure = mailbox && state.commitSent ? commitFailure(true, state.committed, cause)
      : new MailboxError('writeTransactionCleanupUncertain', state.commitSent && !state.committed ? 409 : 503, state.committed ? 'committed' : state.commitSent ? 'unconfirmed' : undefined, { cause })
  }
  const check = () => { if (controller.signal.aborted) throw cancelled() }
  const onConnectionError = (cause?: Error) => { state.discard ??= cancelled(cause); controller.abort(cause) }
  const cancel = AsyncLocalStorage.bind(() => {
    state.discard ??= cancelled()
    if (state.raw && state.beginSent && !state.committed && !state.cancellation) {
      state.cancellation = Promise.allSettled([Promise.resolve().then(() => (options.cancel ?? cancelMailboxBackend)(state.raw!))])
    }
  })
  controller.signal.addEventListener('abort', cancel, { once: true })
  const safeRelease = () => {
    if (!state.raw || state.released) return
    state.released = true
    if (mailbox) mailboxDiagnostic('app.release', { backendPID: Reflect.get(state.raw, 'processID'), aborted: controller.signal.aborted, outcome: state.discard ? 'discard' : 'reuse' })
    try { state.raw.release(state.discard) } catch (cause) { cleanupFailure(cause) }
    finally { state.raw.removeListener?.('error', onConnectionError); state.raw.removeListener?.('end', onConnectionError) }
  }
  const closeLease = () => state.lease ? state.closingLease ??= Promise.resolve().then(() => state.lease!.close()) : Promise.resolve()
  try {
    check()
    const connection = connectForCommitEffects(pool).then(client => {
      state.raw = client // Register ownership before the abortable waiter can reject.
      client.on?.('error', onConnectionError); client.on?.('end', onConnectionError)
      if (mailbox) mailboxDiagnostic('app.checkout', { backendPID: Reflect.get(client, 'processID') })
      if (controller.signal.aborted) { state.discard ??= cancelled(); safeRelease(); throw state.discard }
      return client
    })
    state.raw = await waitForMailboxGuard(connection, controller.signal)
    const tx = createGuardedTransactionClient(state.raw, check, track, controller.signal)
    check()
    state.beginSent = true
    // Observe BEGIN itself, including a late ACK after its waiter is cancelled.
    await waitForMailboxGuard(track(state.raw.query(options.begin ?? 'BEGIN').then(() => { state.began = true })), controller.signal)
    check()
    result = await waitForMailboxGuard(work(tx), controller.signal)
    if (options.guard) {
      check()
      const pending = options.guard(tx, controller.signal).then(async acquired => {
        state.lease = acquired // Same ownership rule applies to a late authorization lease.
        // A lease arriving after the bounded caller has left still needs one
        // close, but cannot release WS ahead of the APP owner's cleanup.
        if (state.appCleanupFinished) await closeLease()
        return acquired
      })
      state.guardPending = pending
      state.lease = await waitForMailboxGuard(pending, controller.signal)
      state.lease.signal?.addEventListener('abort', abort, { once: true })
      if (state.lease.signal?.aborted) abort()
      await waitForMailboxGuard(state.lease.check(tx), controller.signal)
    }
    if (options.guardedWork) result = await waitForMailboxGuard(options.guardedWork(tx, result, state.lease, controller.signal), controller.signal)
    if (state.lease && options.guardedWork) await waitForMailboxGuard(state.lease.check(tx), controller.signal)
    if (options.authorizeCommit) await waitForMailboxGuard(options.authorizeCommit(tx), controller.signal)
    check()
    // No awaited host work between the final check and dispatching COMMIT.
    state.commitSent = true
    const pendingCommit = track(state.raw.query('COMMIT').then(value => { state.committed = true; return value }))
    await waitForMailboxGuard(pendingCommit, controller.signal)
    if (mailbox && state.lease) await waitForMailboxGuard(state.lease.check(), controller.signal)
  } catch (error) {
    if (!state.began || state.commitSent || controller.signal.aborted) state.discard ??= error instanceof Error ? error : cancelled(error)
    state.failure = state.commitSent ? commitFailure(mailbox, state.committed, error) : controller.signal.aborted ? cancelled(error) : error
  } finally {
    await finalizeWriteTransaction({ state, mailbox, timer, signals, abort, cancel, controller, queries, track, cleanupFailure, safeRelease, closeLease })
  }
  if (state.failure) throw state.failure
  return result
}


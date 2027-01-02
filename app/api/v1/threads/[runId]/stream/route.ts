import { isTerminalRunState } from '@mikka/protocol/run-state'
import { INTEROP_EXPOSE_HEADERS, authenticateInterop, interopJson } from '@/lib/interop/http'
import { InteropError } from '@/lib/interop/errors'
import { interopFailure } from '@/lib/interop/tools'
import {
  authorizedThread,
  readThreadStreamDelta,
  readThreadStreamSnapshot,
  type ThreadMessageCursor,
  type ThreadStreamDelta,
  type ThreadStreamSnapshot,
} from '@/lib/interop/threads'
import { subscribeThreadStream, type ThreadStreamSubscription } from '@/lib/interop/thread-stream'
import { actingContext } from '@/lib/activity-actor'
import { defineRoute } from '@/lib/primitives/define-route'
import type { InteropPrincipal } from '@/lib/interop/principal'

const encoder = new TextEncoder()

function sseFrame(event: string, data: unknown): Uint8Array {
  return encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
}

function isLatestTerminal(attempts: readonly { status: string }[]): boolean {
  const latest = attempts.at(-1)
  return Boolean(latest && isTerminalRunState(latest.status))
}

async function resolvePrincipal(request: Request): Promise<InteropPrincipal | Response> {
  const authenticated = await authenticateInterop(request)
  if (authenticated instanceof Response) return authenticated
  if (authenticated.principalKind === 'service') {
    return { kind: 'service', serviceId: authenticated.serviceIdentityId, workspaceId: authenticated.workspaceId }
  }
  if (!authenticated.scopes.includes('threads:read')) {
    return interopJson({ error: 'interop_scope_required' }, 403)
  }
  return {
    kind: 'account',
    userId: authenticated.userId,
    workspaceId: authenticated.workspaceId,
    ...(authenticated.enterprise ? { enterprise: authenticated.enterprise } : {}),
  }
}

function emitDeltaFrames(
  enqueue: (frame: Uint8Array) => boolean,
  next: ThreadStreamDelta,
  sentStatuses: Map<string, string>,
  messageCursorByRun: Map<string, ThreadMessageCursor>,
  seqByRun: Map<string, number>,
  pendingByRun: Map<string, string>,
  subscription: ThreadStreamSubscription,
): boolean {
  for (const attempt of next.attempts) {
    subscription.addKey(attempt.runId)
    if (sentStatuses.get(attempt.runId) !== attempt.status) {
      sentStatuses.set(attempt.runId, attempt.status)
      if (!enqueue(sseFrame('status', { runId: attempt.runId, attempt: attempt.attempt, status: attempt.status, summary: attempt.summary }))) {
        return false
      }
    }
    for (const msg of attempt.messages) {
      if (!enqueue(sseFrame('message', { runId: attempt.runId, text: msg.text, createdAt: msg.createdAt }))) return false
      messageCursorByRun.set(attempt.runId, { createdAt: msg.createdAt, id: msg.id })
    }
    if (attempt.nextSeq > (seqByRun.get(attempt.runId) ?? 0)) {
      seqByRun.set(attempt.runId, attempt.nextSeq)
    }
    pendingByRun.set(attempt.runId, attempt.nextPending)
    if (attempt.textDelta && !enqueue(sseFrame('delta', { runId: attempt.runId, delta: attempt.textDelta }))) {
      return false
    }
  }
  return true
}

interface StreamControllerHooks {
  onWake(handler: () => void): void
  onLost(handler: () => void): void
  hadEarlyWake: boolean
  hadEarlyLoss: boolean
}

function createThreadSseStream(options: {
  rootRunId: string
  initial: ThreadStreamSnapshot
  closeOnTerminal: boolean
  signal: AbortSignal
  subscription: ThreadStreamSubscription
  hooks: StreamControllerHooks
  readDelta: (
    seqByRun: ReadonlyMap<string, number>,
    pendingByRun: ReadonlyMap<string, string>,
    messageCursorByRun: ReadonlyMap<string, ThreadMessageCursor>,
  ) => Promise<ThreadStreamDelta>
}): ReadableStream<Uint8Array> {
  const { rootRunId, initial, closeOnTerminal, signal, subscription, hooks, readDelta } = options
  const seqByRun = new Map<string, number>(Object.entries(initial.seqByRun))
  const pendingByRun = new Map<string, string>(Object.entries(initial.pendingByRun))
  const messageCursorByRun = new Map<string, ThreadMessageCursor>(Object.entries(initial.messageCursorByRun))
  const sentStatuses = new Map<string, string>()
  for (const attempt of initial.attempts) {
    subscription.addKey(attempt.runId)
    sentStatuses.set(attempt.runId, attempt.status)
  }

  let closed = false
  let onAbort: (() => void) | undefined

  const cleanup = () => {
    subscription.unsubscribe()
    if (onAbort) {
      signal.removeEventListener('abort', onAbort)
      onAbort = undefined
    }
  }

  return new ReadableStream<Uint8Array>({
    start(controller) {
      const close = () => {
        if (closed) return
        closed = true
        cleanup()
        try {
          controller.close()
        } catch (error) {
          console.warn('[thread-stream] controller close skipped', error instanceof Error ? error.name : 'unknown')
        }
      }

      const safeEnqueue = (chunk: Uint8Array): boolean => {
        if (closed) return false
        try {
          controller.enqueue(chunk)
          return true
        } catch (error) {
          console.warn('[thread-stream] client socket closed during enqueue', error instanceof Error ? error.name : 'unknown')
          closed = true
          cleanup()
          return false
        }
      }

      const failAndClose = () => {
        if (!closed && safeEnqueue(sseFrame('error', { error: 'stream_unavailable' }))) close()
      }

      if (signal.aborted) { close(); return }
      const { seqByRun: _s, pendingByRun: _p, messageCursorByRun: _m, ...snapshotPayload } = initial
      if (!safeEnqueue(sseFrame('snapshot', snapshotPayload))) return
      if (closeOnTerminal && isLatestTerminal(initial.attempts)) {
        if (safeEnqueue(sseFrame('done', { rootRunId, status: initial.attempts.at(-1)?.status ?? 'unknown' }))) close()
        return
      }
      if (hooks.hadEarlyLoss) { failAndClose(); return }

      let refreshing = false
      let queued = false
      const pushLatest = () => {
        if (closed) return
        if (refreshing) { queued = true; return }
        refreshing = true
        void readDelta(seqByRun, pendingByRun, messageCursorByRun)
          .then(next => {
            if (closed) return
            const ok = emitDeltaFrames(safeEnqueue, next, sentStatuses, messageCursorByRun, seqByRun, pendingByRun, subscription)
            if (!ok) return
            if (next.hasMore) { queued = true; return }
            if (closeOnTerminal && isLatestTerminal(next.attempts)) {
              if (safeEnqueue(sseFrame('done', { rootRunId: next.rootRunId, status: next.attempts.at(-1)?.status ?? 'unknown' }))) close()
            }
          })
          .catch(error => {
            console.warn('[thread-stream] refresh unavailable', error instanceof Error ? error.name : 'unknown')
            failAndClose()
          })
          .finally(() => {
            refreshing = false
            if (queued && !closed) { queued = false; pushLatest() }
          })
      }

      onAbort = close
      hooks.onWake(pushLatest)
      hooks.onLost(failAndClose)
      signal.addEventListener('abort', onAbort, { once: true })
      if (hooks.hadEarlyWake) pushLatest()
    },
    cancel() {
      closed = true
      cleanup()
    },
  })
}

/**
 * Event-driven multi-instance SSE stream for `mikka thread <id> --follow` (zero DB polling).
 * Subscribes and awaits PG `LISTEN` readiness BEFORE reading the initial snapshot to eliminate
 * missed-event races, masks split secrets via `maskStreamStep`, drains >400-chunk bursts cleanly,
 * tracks monotonic `run_chunks.seq` and `(createdAt, id)` message cursors, and fails closed if `LISTEN` drops.
 */
export const GET = defineRoute<'public', 'none', { runId: string }>(
  {
    route: '/api/v1/threads/[runId]/stream',
    auth: 'public',
    origin: 'any',
    workspace: 'none',
  },
  async ({ request, params: { runId } }) => {
    const principal = await resolvePrincipal(request)
    if (principal instanceof Response) return principal

    const runInContext = <T>(work: () => Promise<T>): Promise<T> => (
      principal.kind === 'account'
        ? actingContext.run({
            userId: principal.userId,
            tokenWorkspaceId: principal.workspaceId,
            ...(principal.enterprise ? { enterprisePrincipal: principal.enterprise } : {}),
          }, work)
        : work()
    )

    let target: Awaited<ReturnType<typeof authorizedThread>>
    try {
      target = await runInContext(() => authorizedThread(principal, runId, 'canReadContent', { includeForemanOnly: true }))
    } catch (error) {
      if (error instanceof InteropError) return interopJson(interopFailure(error), error.status)
      throw error
    }

    const initialKeys = [
      target.chain.rootRunId,
      ...(target.chain.threadId ? [target.chain.threadId] : []),
      ...target.chain.attempts.map(attempt => attempt.runId),
    ]
    let wakeHandler: (() => void) | undefined
    let lostHandler: (() => void) | undefined
    const hooks: StreamControllerHooks = {
      hadEarlyWake: false,
      hadEarlyLoss: false,
      onWake: fn => { wakeHandler = fn },
      onLost: fn => { lostHandler = fn },
    }
    const subscription = subscribeThreadStream(
      initialKeys,
      () => { if (wakeHandler) wakeHandler(); else hooks.hadEarlyWake = true },
      () => { if (lostHandler) lostHandler(); else hooks.hadEarlyLoss = true },
    )

    const ready = await subscription.ready
    if (request.signal.aborted) {
      subscription.unsubscribe()
      return new Response(null, { status: 204 })
    }
    if (!ready) {
      subscription.unsubscribe()
      return interopJson({ error: 'stream_unavailable' }, 503)
    }

    let initial: ThreadStreamSnapshot
    try {
      initial = await runInContext(() => readThreadStreamSnapshot(principal, runId))
    } catch (error) {
      subscription.unsubscribe()
      if (error instanceof InteropError) return interopJson(interopFailure(error), error.status)
      throw error
    }

    const stream = createThreadSseStream({
      rootRunId: target.chain.rootRunId,
      initial,
      closeOnTerminal: new URL(request.url).searchParams.get('closeOnTerminal') === '1',
      signal: request.signal,
      subscription,
      hooks,
      readDelta: (seqByRun, pendingByRun, messageCursorByRun) =>
        runInContext(() => readThreadStreamDelta(principal, runId, seqByRun, pendingByRun, messageCursorByRun)),
    })

    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'private, no-store, no-transform',
        'Connection': 'keep-alive',
        'X-Content-Type-Options': 'nosniff',
        'Access-Control-Expose-Headers': INTEROP_EXPOSE_HEADERS,
      },
    })
  },
)

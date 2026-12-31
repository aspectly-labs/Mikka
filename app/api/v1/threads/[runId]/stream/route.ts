import { isTerminalRunState } from '@mikka/protocol/run-state'
import { INTEROP_EXPOSE_HEADERS, authenticateInterop, interopJson } from '@/lib/interop/http'
import { InteropError } from '@/lib/interop/errors'
import { interopFailure } from '@/lib/interop/tools'
import {
  authorizedThread,
  readThreadStreamDelta,
  readThreadStreamSnapshot,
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
  sentMessages: Map<string, number>,
  seqByRun: Map<string, number>,
  subscription: ThreadStreamSubscription | undefined,
): boolean {
  for (const attempt of next.attempts) {
    subscription?.addKey(attempt.runId)
    if (sentStatuses.get(attempt.runId) !== attempt.status) {
      sentStatuses.set(attempt.runId, attempt.status)
      if (!enqueue(sseFrame('status', { runId: attempt.runId, attempt: attempt.attempt, status: attempt.status, summary: attempt.summary }))) {
        return false
      }
    }
    const prevMsgCount = sentMessages.get(attempt.runId) ?? 0
    if (attempt.messages.length > prevMsgCount) {
      for (const msg of attempt.messages.slice(prevMsgCount)) {
        if (!enqueue(sseFrame('message', { runId: attempt.runId, ...msg }))) return false
      }
      sentMessages.set(attempt.runId, attempt.messages.length)
    }
    if (attempt.nextSeq > (seqByRun.get(attempt.runId) ?? 0)) {
      seqByRun.set(attempt.runId, attempt.nextSeq)
    }
    if (attempt.textDelta && !enqueue(sseFrame('delta', { runId: attempt.runId, delta: attempt.textDelta }))) {
      return false
    }
  }
  return true
}

function createThreadSseStream(options: {
  rootRunId: string
  initial: ThreadStreamSnapshot
  closeOnTerminal: boolean
  signal: AbortSignal
  readDelta: (seqByRun: ReadonlyMap<string, number>) => Promise<ThreadStreamDelta>
}): ReadableStream<Uint8Array> {
  const { rootRunId, initial, closeOnTerminal, signal, readDelta } = options
  const seqByRun = new Map<string, number>(Object.entries(initial.seqByRun))
  const sentMessages = new Map<string, number>()
  const sentStatuses = new Map<string, string>()
  const initialKeys = [rootRunId, ...(initial.threadId ? [initial.threadId] : [])]
  for (const attempt of initial.attempts) {
    initialKeys.push(attempt.runId)
    sentMessages.set(attempt.runId, attempt.messages.length)
    sentStatuses.set(attempt.runId, attempt.status)
  }

  let subscription: ThreadStreamSubscription | undefined
  let closed = false
  let onAbort: (() => void) | undefined

  const cleanup = () => {
    subscription?.unsubscribe()
    subscription = undefined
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

      const { seqByRun: _cursors, ...snapshotPayload } = initial
      if (!safeEnqueue(sseFrame('snapshot', snapshotPayload))) return
      if (closeOnTerminal && isLatestTerminal(initial.attempts)) {
        if (safeEnqueue(sseFrame('done', { rootRunId, status: initial.attempts.at(-1)?.status ?? 'unknown' }))) {
          close()
        }
        return
      }

      let refreshing = false
      let queued = false
      const pushLatest = () => {
        if (closed) return
        if (refreshing) { queued = true; return }
        refreshing = true
        void readDelta(seqByRun)
          .then(next => {
            if (closed) return
            const ok = emitDeltaFrames(safeEnqueue, next, sentStatuses, sentMessages, seqByRun, subscription)
            if (ok && closeOnTerminal && isLatestTerminal(next.attempts)) {
              if (safeEnqueue(sseFrame('done', { rootRunId, status: next.attempts.at(-1)?.status ?? 'unknown' }))) {
                close()
              }
            }
          })
          .catch(error => {
            console.warn('[thread-stream] refresh unavailable', error instanceof Error ? error.name : 'unknown')
            if (!closed && safeEnqueue(sseFrame('error', { error: 'stream_unavailable' }))) close()
          })
          .finally(() => {
            refreshing = false
            if (queued && !closed) { queued = false; pushLatest() }
          })
      }

      onAbort = close
      subscription = subscribeThreadStream(initialKeys, () => pushLatest())
      signal.addEventListener('abort', onAbort, { once: true })
    },
    cancel() {
      closed = true
      cleanup()
    },
  })
}

/**
 * Event-driven multi-instance SSE stream for `mikka thread <id> --follow` (zero DB polling).
 * Emits an initial `snapshot`, then wakes via PostgreSQL `LISTEN`/`NOTIFY` on daemon chunks,
 * run transitions, and messages, tracking monotonic `run_chunks.seq` cursors per attempt.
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

    let rootRunId: string
    let initial: ThreadStreamSnapshot
    try {
      const target = await runInContext(() => authorizedThread(principal, runId, 'canReadContent'))
      rootRunId = target.chain.rootRunId
      initial = await runInContext(() => readThreadStreamSnapshot(principal, runId))
    } catch (error) {
      if (error instanceof InteropError) return interopJson(interopFailure(error), error.status)
      throw error
    }

    const stream = createThreadSseStream({
      rootRunId,
      initial,
      closeOnTerminal: new URL(request.url).searchParams.get('closeOnTerminal') === '1',
      signal: request.signal,
      readDelta: cursors => runInContext(() => readThreadStreamDelta(principal, runId, cursors)),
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

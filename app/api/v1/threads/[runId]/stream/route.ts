import { isTerminalRunState } from '@mikka/protocol/run-state'
import { INTEROP_EXPOSE_HEADERS, authenticateInterop, interopJson } from '@/lib/interop/http'
import { InteropError } from '@/lib/interop/errors'
import { interopFailure } from '@/lib/interop/tools'
import { authorizedThread, readThreadMessages, type ThreadAttemptView } from '@/lib/interop/threads'
import { subscribeThreadStream } from '@/lib/interop/thread-stream'
import { actingContext } from '@/lib/activity-actor'
import { defineRoute } from '@/lib/primitives/define-route'
import type { InteropPrincipal } from '@/lib/interop/principal'

const encoder = new TextEncoder()

type ThreadSnapshot = Awaited<ReturnType<typeof readThreadMessages>>

function sseFrame(event: string, data: unknown): Uint8Array {
  return encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
}

function isLatestTerminal(attempts: readonly ThreadAttemptView[]): boolean {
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

function emitAttemptDiffs(
  controller: ReadableStreamDefaultController<Uint8Array>,
  next: ThreadSnapshot,
  sentStatuses: Map<string, string>,
  sentMessages: Map<string, number>,
  sentTextLen: Map<string, number>,
): void {
  for (const attempt of next.attempts) {
    if (sentStatuses.get(attempt.runId) !== attempt.status) {
      sentStatuses.set(attempt.runId, attempt.status)
      controller.enqueue(sseFrame('status', { runId: attempt.runId, attempt: attempt.attempt, status: attempt.status, summary: attempt.summary }))
    }
    const prevMsgCount = sentMessages.get(attempt.runId) ?? 0
    if (attempt.messages.length > prevMsgCount) {
      for (const msg of attempt.messages.slice(prevMsgCount)) {
        controller.enqueue(sseFrame('message', { runId: attempt.runId, ...msg }))
      }
      sentMessages.set(attempt.runId, attempt.messages.length)
    }
    const prevLen = sentTextLen.get(attempt.runId) ?? 0
    if (attempt.agentText.length > prevLen) {
      controller.enqueue(sseFrame('delta', { runId: attempt.runId, delta: attempt.agentText.slice(prevLen) }))
      sentTextLen.set(attempt.runId, attempt.agentText.length)
    }
  }
}

function createThreadSseStream(options: {
  rootRunId: string
  initial: ThreadSnapshot
  closeOnTerminal: boolean
  signal: AbortSignal
  readLatest: () => Promise<ThreadSnapshot>
}): ReadableStream<Uint8Array> {
  const { rootRunId, initial, closeOnTerminal, signal, readLatest } = options
  const sentTextLen = new Map<string, number>()
  const sentMessages = new Map<string, number>()
  const sentStatuses = new Map<string, string>()
  for (const attempt of initial.attempts) {
    sentTextLen.set(attempt.runId, attempt.agentText.length)
    sentMessages.set(attempt.runId, attempt.messages.length)
    sentStatuses.set(attempt.runId, attempt.status)
  }

  let unsubscribe: (() => void) | undefined
  let closed = false

  const cleanup = () => {
    unsubscribe?.()
    unsubscribe = undefined
  }

  return new ReadableStream<Uint8Array>({
    start(controller) {
      const close = () => {
        if (closed) return
        closed = true
        cleanup()
        controller.close()
      }

      controller.enqueue(sseFrame('snapshot', initial))
      if (closeOnTerminal && isLatestTerminal(initial.attempts)) {
        controller.enqueue(sseFrame('done', { rootRunId, status: initial.attempts.at(-1)?.status ?? 'unknown' }))
        close()
        return
      }

      let refreshing = false
      let queued = false
      const pushLatest = () => {
        if (closed) return
        if (refreshing) { queued = true; return }
        refreshing = true
        void readLatest()
          .then(next => {
            if (closed) return
            emitAttemptDiffs(controller, next, sentStatuses, sentMessages, sentTextLen)
            if (closeOnTerminal && isLatestTerminal(next.attempts)) {
              controller.enqueue(sseFrame('done', { rootRunId, status: next.attempts.at(-1)?.status ?? 'unknown' }))
              close()
            }
          })
          .catch(error => {
            console.warn('[thread-stream] refresh unavailable', error instanceof Error ? error.name : 'unknown')
            if (!closed) {
              controller.enqueue(sseFrame('error', { error: 'stream_unavailable' }))
              close()
            }
          })
          .finally(() => {
            refreshing = false
            if (queued && !closed) { queued = false; pushLatest() }
          })
      }

      unsubscribe = subscribeThreadStream(rootRunId, () => pushLatest())
      signal.addEventListener('abort', close, { once: true })
    },
    cancel() {
      closed = true
      cleanup()
    },
  })
}

/**
 * Event-driven SSE stream for `mikka thread <id> --follow` (zero DB polling).
 * Emits an initial `snapshot`, then pushes incremental `delta`, `message`, and
 * `status` events whenever the thread receives messages or run updates.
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
    let initial: ThreadSnapshot
    try {
      const target = await runInContext(() => authorizedThread(principal, runId, 'canReadContent'))
      rootRunId = target.chain.rootRunId
      initial = await runInContext(() => readThreadMessages(principal, runId))
    } catch (error) {
      if (error instanceof InteropError) return interopJson(interopFailure(error), error.status)
      throw error
    }

    const stream = createThreadSseStream({
      rootRunId,
      initial,
      closeOnTerminal: new URL(request.url).searchParams.get('closeOnTerminal') === '1',
      signal: request.signal,
      readLatest: () => runInContext(() => readThreadMessages(principal, runId)),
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

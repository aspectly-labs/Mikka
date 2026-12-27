import type { LanguageModel } from 'ai'
import { captureRunFailure, type RunFailureContext } from '@mikka/protocol/run-failure'
import { SubscriptionRefusal } from '@mikka/protocol/subscription'
import { WorkerRefusal } from './subscription-worker-client'
import { WorkflowRunFailureError } from './workflow-run-failure'
import { BACKEND_FAILURES, GENERATION_FAILURES, knownSubscriptionFailure } from './subscription-generation-diagnostics'

type Model = Extract<LanguageModel, { specificationVersion: 'v4' }>
type StreamResult = Awaited<ReturnType<Model['doStream']>>
type Stage = 'start' | 'stream' | 'stream_part'

/** A worker may send a fixed refusal in a stream part. Ordinary provider
 * objects and messages cannot choose the failure persisted in chat. */
function wireError(value: unknown) {
  return value && typeof value === 'object' && 'type' in value && value.type === 'mikka_subscription_failure'
    && 'code' in value && knownSubscriptionFailure(value.code) ? new WorkerRefusal(value.code) : value
}

function generationError(error: unknown, context: RunFailureContext, signals: (AbortSignal | undefined)[]) {
  const requested = signals.some(signal => signal?.aborted && !(signal.reason instanceof Error && signal.reason.name === 'TimeoutError'))
  let code: string | undefined
  let cause = error
  // The SDK can wrap a worker refusal. Requested cancellation wins through
  // the entire bounded cause chain, even when another refusal wraps it.
  for (let depth = 0; depth < 4 && cause instanceof Error; depth++, cause = cause.cause) {
    if (requested && (cause.name === 'AbortError' || (cause instanceof WorkerRefusal && cause.code === 'subscription_cancelled')))
      return Object.assign(new Error('subscription_cancelled', { cause: error }), { name: 'AbortError' })
    if (code || !(cause instanceof SubscriptionRefusal || cause instanceof WorkerRefusal)) continue
    if (GENERATION_FAILURES.has(cause.code)) code = cause.code
    else if (cause.code === 'invalid_credential_bundle') code = 'reconnect_required'
    else if (BACKEND_FAILURES.has(cause.code)) code = 'backend_unavailable'
    if (code && !requested) break
  }
  return new WorkflowRunFailureError(captureRunFailure(error, context), { cause: error }, code ?? 'subscription_generation_failed')
}

export async function subscriptionStream(
  start: () => PromiseLike<StreamResult>,
  context: RunFailureContext,
  report: (stage: Stage, error: unknown) => Promise<void>,
  ...signals: (AbortSignal | undefined)[]
): Promise<StreamResult> {
  const failure = async (stage: Stage, error: unknown) => {
    const mapped = generationError(error, context, signals)
    if (mapped.name !== 'AbortError') await report(stage, error)
    return mapped
  }
  let result: StreamResult
  let reader: ReturnType<StreamResult['stream']['getReader']>
  try {
    result = await start()
    reader = result.stream.getReader()
  } catch (error) { throw await failure('start', error) }

  let closed = false
  async function cancel(reason: unknown) {
    closed = true
    try { await reader.cancel(reason) } finally { reader.releaseLock() }
  }
  const stream: StreamResult['stream'] = new ReadableStream({
    async pull(controller) {
      try {
        const { value, done } = await reader.read()
        if (closed) return
        if (done) { closed = true; reader.releaseLock(); controller.close(); return }
        if (value.type !== 'error') { controller.enqueue(value); return }
        const error = await failure('stream_part', wireError(value.error))
        if (closed) return
        if (error.name === 'AbortError') { controller.error(error); await cancel(error) }
        else controller.enqueue({ type: 'error', error })
      } catch (cause) {
        if (closed) return
        const error = await failure('stream', cause)
        if (closed) return
        closed = true
        reader.releaseLock()
        if (error.name === 'AbortError') controller.error(error)
        else { controller.enqueue({ type: 'error', error }); controller.close() }
      }
    },
    cancel,
  })
  return { ...result, stream }
}

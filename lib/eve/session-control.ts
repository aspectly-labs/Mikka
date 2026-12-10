import { emptySessionView, foldEvents, idle, session as readSession } from 'eve/events'
import { ActionFailureError } from '@/lib/action-error'

type EveSessionControl = 'compact' | 'clear'

type EveSessionControlHandle = {
  snapshot(options?: { signal?: AbortSignal }): Promise<{ events: Parameters<typeof foldEvents>[1] }>
  compact(): Promise<{ result(options?: { signal?: AbortSignal }): Promise<{ status: string; error?: unknown }> }>
  clear(): Promise<{ result(options?: { signal?: AbortSignal }): Promise<{ status: string; error?: unknown }> }>
}

/**
 * Executes an Eve session `/compact` or `/clear` control command against an
 * authenticated session handle. Fails closed with `ActionFailureError` when
 * the session is busy (`threadWorking`) or when the settled delivery fails
 * (`coordinatorUnavailable`), so callers never treat a failed delivery as a
 * false success.
 */
export async function executeEveSessionControl(
  session: EveSessionControlHandle,
  control: EveSessionControl,
): Promise<true> {
  try {
    const snapshot = await session.snapshot({ signal: AbortSignal.timeout(10_000) })
    const view = foldEvents(emptySessionView(), snapshot.events)
    // Eve buffers compact/clear deliveries on unstarted (`new`) prewarmed sessions until the first turn runs,
    // so awaiting delivery.result() there would hang until timeout. An empty session is already compact/clear.
    if (readSession(view).status === 'new') return true
    if (!idle(view)) throw new ActionFailureError('threadWorking')
    const delivery = control === 'compact' ? await session.compact() : await session.clear()
    const settled = await delivery.result({ signal: AbortSignal.timeout(30_000) })
    if (settled.status === 'failed') {
      throw new ActionFailureError('coordinatorUnavailable', undefined, undefined, { cause: settled.error })
    }
    return true
  } catch (error) {
    if (error instanceof ActionFailureError) throw error
    throw new ActionFailureError('coordinatorUnavailable', undefined, undefined, { cause: error })
  }
}

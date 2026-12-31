import 'server-only'
import { ActionFailureError } from '../../action-error'
import { internalEveHeaders } from '../auth'
import { eveInternalOrigin } from '../server-client'
import { foremanInput, foremanPath, type ThreadForemanInput } from './contract'

async function deliver(input: ThreadForemanInput, operation: 'start' | 'stop') {
  try {
    const { threadId, attemptId, ...scope } = foremanInput.parse(input)
    const endpoint = new URL(eveInternalOrigin())
    endpoint.pathname = endpoint.pathname.replace(/\/$/, '') + foremanPath
    const response = await fetch(endpoint, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
      headers: { ...internalEveHeaders({ ...scope, surface: 'factory' }), 'content-type': 'application/json' },
      body: JSON.stringify({ operation, threadId, attemptId }),
    })
    await response.body?.cancel()
    if (response.status !== 202) throw new ActionFailureError('coordinatorUnavailable')
  } catch (cause) {
    throw new ActionFailureError('coordinatorUnavailable', undefined, undefined, { cause })
  }
}

/** Resolves after durable acceptance. The Eve hook owns the eventual reply. */
export function driveThreadForeman(input: ThreadForemanInput): Promise<void> {
  return deliver(input, 'start')
}

export function stopThreadForeman(input: ThreadForemanInput): Promise<void> {
  return deliver(input, 'stop')
}

import { deviceForeman, deviceForemanCall } from './device'
import type { ForemanStreamChunk, ThreadForemanInput, ThreadForemanOperation } from './contract'

type Host = typeof import('../../threads/foreman-runtime')
type ForemanHost = Pick<Host, 'bindForemanSession'> & {
  readForemanTurn(input: ThreadForemanInput, sessionId: string | null): ReturnType<Host['readForemanTurn']>
  pushForemanStream?(input: ThreadForemanInput, sessionId: string, chunks: ForemanStreamChunk[]): Promise<void>
  finishForemanTurn(input: ThreadForemanInput, sessionId: string, result: Parameters<Host['finishForemanTurn']>[2]): ReturnType<Host['finishForemanTurn']>
}

// Worker wake-ups belong to the application's Workflow world, including
// self-hosted installs where Eve is a separate process on the same device.
async function call<T>(input: ThreadForemanInput, action: ThreadForemanOperation['action']): Promise<T> {
  if (deviceForeman()) {
    if (action.kind === 'stream') return undefined as T
    return deviceForemanCall<T>(input, action)
  }
  const { productRpc } = await import('../product-rpc')
  const { ownerId, workspaceId, botId, attemptId, threadId } = input
  return productRpc<T>({ ownerId, workspaceId, botId, surface: 'factory' },
    { operation: 'threadForeman', threadId, attemptId, action }, AbortSignal.timeout(30_000))
}

export const foremanHost: ForemanHost = {
  readForemanTurn: (input, sessionId) => call(input, { kind: 'read', sessionId }),
  bindForemanSession: (input, sessionId) => call(input, { kind: 'bind', sessionId }),
  pushForemanStream: async (input, sessionId, chunks) => {
    if (!chunks.length || deviceForeman()) return
    await call(input, { kind: 'stream', sessionId, chunks })
  },
  finishForemanTurn: (input, sessionId, result) => call(input, { kind: 'finish', sessionId, result }),
}

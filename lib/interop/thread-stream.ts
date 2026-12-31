export type ThreadStreamSignal = {
  kind: 'message' | 'status' | 'delta'
  runId?: string
  at: string
}

type Listener = (signal: ThreadStreamSignal) => void

const listenersByRoot = new Map<string, Set<Listener>>()

/**
 * In-process push bus for `/api/v1/threads/[runId]/stream` SSE subscribers.
 * Zero DB polling: subscribers wake only when `publishThreadStream` fires on
 * message sends or run state transitions.
 */
export function subscribeThreadStream(rootRunId: string, listener: Listener): () => void {
  let bucket = listenersByRoot.get(rootRunId)
  if (!bucket) {
    bucket = new Set()
    listenersByRoot.set(rootRunId, bucket)
  }
  bucket.add(listener)
  return () => {
    const current = listenersByRoot.get(rootRunId)
    if (!current) return
    current.delete(listener)
    if (current.size === 0) listenersByRoot.delete(rootRunId)
  }
}

export function publishThreadStream(rootRunId: string, signal: Omit<ThreadStreamSignal, 'at'>): void {
  const bucket = listenersByRoot.get(rootRunId)
  if (!bucket?.size) return
  const payload: ThreadStreamSignal = { ...signal, at: new Date().toISOString() }
  for (const listener of bucket) listener(payload)
}

export function threadStreamSubscriberCount(rootRunId: string): number {
  return listenersByRoot.get(rootRunId)?.size ?? 0
}

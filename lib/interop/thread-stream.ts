import { afterDatabaseCommit } from '@/lib/db/commit-effects'
import { notifyChannel, subscribeSharedCallback, THREAD_STREAM_CHANNEL } from '@/lib/db/listen'
import { pool } from '@/lib/db'
import { readEnv } from '@/lib/env/server'

export type ThreadStreamSignal = {
  kind: 'message' | 'status' | 'delta'
  runId: string
  at: string
}

type Listener = (signal: ThreadStreamSignal) => void

const listenersByKey = new Map<string, Set<Listener>>()

function dispatchLocal(id: string, signal: ThreadStreamSignal): void {
  const bucket = listenersByKey.get(id)
  if (!bucket?.size) return
  for (const listener of bucket) listener(signal)
}

export interface ThreadStreamSubscription {
  addKey(key: string): void
  unsubscribe(): void
}

/**
 * Multi-instance push subscription for `/api/v1/threads/[runId]/stream`.
 * Reuses Mikka's canonical shared PostgreSQL `LISTEN` session (`lib/db/listen.ts`)
 * on `THREAD_STREAM_CHANNEL` (row IDs only, zero DB polling, automatic idle teardown).
 */
export function subscribeThreadStream(
  initialKeys: readonly string[],
  listener: Listener,
): ThreadStreamSubscription {
  const trackedKeys = new Set<string>()
  const shared = readEnv('MIKKA_DATABASE_URL') && pool?.options
    ? subscribeSharedCallback(pool, THREAD_STREAM_CHANNEL, initialKeys, payload => {
        listener({ kind: 'delta', runId: payload, at: new Date().toISOString() })
      })
    : null

  const addKey = (key: string) => {
    if (trackedKeys.has(key)) return
    trackedKeys.add(key)
    shared?.addKey(key)
    let bucket = listenersByKey.get(key)
    if (!bucket) {
      bucket = new Set()
      listenersByKey.set(key, bucket)
    }
    bucket.add(listener)
  }
  for (const key of initialKeys) addKey(key)

  return {
    addKey,
    unsubscribe() {
      shared?.close()
      for (const key of trackedKeys) {
        const bucket = listenersByKey.get(key)
        if (!bucket) continue
        bucket.delete(listener)
        if (bucket.size === 0) listenersByKey.delete(key)
      }
      trackedKeys.clear()
    },
  }
}

/** Dispatches locally immediately and broadcasts row IDs across replicas via `lib/db/listen.ts`. */
export function publishThreadStream(
  id: string,
  signal: Omit<ThreadStreamSignal, 'at' | 'runId'> & { runId?: string },
): void {
  const at = new Date().toISOString()
  const runId = signal.runId ?? id
  const payload: ThreadStreamSignal = { kind: signal.kind, runId, at }
  dispatchLocal(id, payload)
  if (runId !== id) dispatchLocal(runId, payload)

  if (!readEnv('MIKKA_DATABASE_URL') || typeof pool?.query !== 'function') return
  const ids = runId === id ? [id] : [id, runId]
  void notifyChannel(pool, THREAD_STREAM_CHANNEL, ids).catch(error => {
    console.warn('[thread-stream] pg_notify unavailable', error instanceof Error ? error.name : 'unknown')
  })
}

/** Schedules a cross-replica PG `NOTIFY` after the writer's transaction commits. */
export function notifyThreadStreamAfterCommit(
  executor: object,
  runId: string,
  kind: ThreadStreamSignal['kind'],
): void {
  afterDatabaseCommit(executor, `thread-stream:${kind}:${runId}`, () => {
    publishThreadStream(runId, { kind, runId })
  })
}

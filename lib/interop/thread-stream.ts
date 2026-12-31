import type { PoolClient } from 'pg'
import { notifyChannel, subscribeSharedCallback, THREAD_STREAM_CHANNEL } from '@/lib/db/listen'
import { readEnv } from '@/lib/env/server'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type ThreadStreamSignal = {
  kind: 'message' | 'status' | 'delta'
  runId: string
  at: string
}

type Listener = (signal: ThreadStreamSignal) => void
type QueryExecutor = Pick<PoolClient, 'query'>

const listenersByKey = new Map<string, Set<Listener>>()

function dispatchLocal(ids: readonly string[], signal: ThreadStreamSignal): void {
  const notified = new Set<Listener>()
  for (const id of ids) {
    const bucket = listenersByKey.get(id)
    if (!bucket?.size) continue
    for (const listener of bucket) {
      if (notified.has(listener)) continue
      notified.add(listener)
      listener(signal)
    }
  }
}

export interface ThreadStreamSubscription {
  addKey(key: string): void
  readonly ready: Promise<boolean>
  unsubscribe(): void
}

async function loadAppPool() {
  const mod = await import('@/lib/db/request-scope')
  return mod.pool
}

/**
 * Multi-instance push subscription for `/api/v1/threads/[runId]/stream`.
 * Reuses Mikka's canonical shared PostgreSQL `LISTEN` session (`lib/db/listen.ts`)
 * on `THREAD_STREAM_CHANNEL` (row IDs only, zero DB polling, TCP keepAlive, fail-closed `ready`/`onLost`).
 */
export function subscribeThreadStream(
  initialKeys: readonly string[],
  listener: Listener,
  onLost?: () => void,
): ThreadStreamSubscription {
  const trackedKeys = new Set<string>()
  let shared: { addKey(key: string): void; ready: Promise<boolean>; close(): void } | null = null
  let unsubscribed = false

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

  const ready = readEnv('MIKKA_DATABASE_URL')
    ? loadAppPool()
        .then(pool => {
          if (unsubscribed) return false
          if (!pool?.options) return true
          const sub = subscribeSharedCallback(
            pool,
            THREAD_STREAM_CHANNEL,
            [...trackedKeys],
            payload => { listener({ kind: 'delta', runId: payload, at: new Date().toISOString() }) },
            onLost,
          )
          shared = sub
          return sub.ready
        })
        .catch(error => {
          console.warn(JSON.stringify({ event: 'thread_stream_subscribe_unavailable', error: error instanceof Error ? error.name : 'unknown' }))
          return false
        })
    : Promise.resolve(true)

  return {
    addKey,
    ready,
    unsubscribe() {
      unsubscribed = true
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
  signal: Omit<ThreadStreamSignal, 'at' | 'runId'> & { runId?: string; extraKeys?: readonly string[] },
): void {
  const at = new Date().toISOString()
  const runId = signal.runId ?? id
  const ids = [...new Set([id, runId, ...(signal.extraKeys ?? [])].filter(Boolean))]
  dispatchLocal(ids, { kind: signal.kind, runId, at })

  if (!readEnv('MIKKA_DATABASE_URL') || !UUID_RE.test(runId)) return
  void loadAppPool()
    .then(pool => (typeof pool?.query === 'function' ? notifyChannel(pool, THREAD_STREAM_CHANNEL, ids) : undefined))
    .catch(error => {
      console.warn(JSON.stringify({ event: 'thread_stream_notify_unavailable', error: error instanceof Error ? error.name : 'unknown' }))
    })
}

/**
 * Dispatches locally and awaits PG `NOTIFY` on the caller's post-commit pool
 * (reusing `afterLiveCommit`'s detached pool & `scheduleLive` lifecycle with zero extra queries).
 */
export async function publishThreadStreamWithPool(
  database: QueryExecutor,
  id: string,
  signal: Omit<ThreadStreamSignal, 'at' | 'runId'> & { runId?: string; extraKeys?: readonly string[] },
): Promise<void> {
  const at = new Date().toISOString()
  const runId = signal.runId ?? id
  const ids = [...new Set([id, runId, ...(signal.extraKeys ?? [])].filter(Boolean))]
  dispatchLocal(ids, { kind: signal.kind, runId, at })

  if (!readEnv('MIKKA_DATABASE_URL') || !UUID_RE.test(runId) || typeof database?.query !== 'function') return
  try {
    await notifyChannel(database, THREAD_STREAM_CHANNEL, ids)
  } catch (error) {
    console.warn(JSON.stringify({ event: 'thread_stream_notify_unavailable', error: error instanceof Error ? error.name : 'unknown' }))
  }
}

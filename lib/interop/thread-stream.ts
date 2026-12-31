import { z } from 'zod'
import { afterDatabaseCommit } from '@/lib/db/commit-effects'
import { openPgListenClient, type PgListenHandle } from '@/lib/db/listen'
import { pool } from '@/lib/db'
import { readEnv } from '@/lib/env/server'

const THREAD_STREAM_CHANNEL = 'mikka_thread_stream_v1'

export type ThreadStreamSignal = {
  kind: 'message' | 'status' | 'delta'
  runId: string
  at: string
}

const wireSignalSchema = z.object({
  id: z.uuid(),
  kind: z.enum(['message', 'status', 'delta']),
  runId: z.uuid().optional(),
  at: z.string().optional(),
})

type Listener = (signal: ThreadStreamSignal) => void

const listenersByKey = new Map<string, Set<Listener>>()
let pgHandle: PgListenHandle | null = null
let pgConnecting: Promise<void> | null = null

function dispatchLocal(id: string, signal: ThreadStreamSignal): void {
  const bucket = listenersByKey.get(id)
  if (!bucket?.size) return
  for (const listener of bucket) listener(signal)
}

function handlePgNotification(payload: string | undefined): void {
  if (!payload) return
  let parsed: unknown
  try {
    parsed = JSON.parse(payload)
  } catch (error) {
    console.warn('[thread-stream] invalid pg notification payload', error instanceof Error ? error.name : 'unknown')
    return
  }
  const result = wireSignalSchema.safeParse(parsed)
  if (!result.success) return
  const signal: ThreadStreamSignal = {
    kind: result.data.kind,
    runId: result.data.runId ?? result.data.id,
    at: result.data.at ?? new Date().toISOString(),
  }
  dispatchLocal(result.data.id, signal)
  if (signal.runId !== result.data.id) dispatchLocal(signal.runId, signal)
}

async function ensurePgListener(): Promise<void> {
  if (pgHandle || !listenersByKey.size) return
  if (pgConnecting) return pgConnecting
  pgConnecting = (async () => {
    let handle: PgListenHandle | null = null
    handle = await openPgListenClient(
      THREAD_STREAM_CHANNEL,
      'mikka-thread-stream',
      handlePgNotification,
      () => { if (pgHandle === handle) pgHandle = null },
    )
    if (!handle) return
    if (!listenersByKey.size) {
      await handle.close()
      return
    }
    pgHandle = handle
  })().finally(() => { pgConnecting = null })
  return pgConnecting
}

function releasePgListenerIfIdle(): void {
  if (listenersByKey.size > 0 || !pgHandle) return
  const handle = pgHandle
  pgHandle = null
  void handle.close()
}

export interface ThreadStreamSubscription {
  addKey(key: string): void
  unsubscribe(): void
}

/**
 * Multi-instance push subscription for `/api/v1/threads/[runId]/stream`.
 * Uses PostgreSQL `LISTEN mikka_thread_stream_v1` via `lib/db/listen.ts` while any
 * subscriber is active (zero idle connections, zero DB polling) and tears down cleanly when idle.
 */
export function subscribeThreadStream(
  initialKeys: readonly string[],
  listener: Listener,
): ThreadStreamSubscription {
  const trackedKeys = new Set<string>()
  const addKey = (key: string) => {
    if (trackedKeys.has(key)) return
    trackedKeys.add(key)
    let bucket = listenersByKey.get(key)
    if (!bucket) {
      bucket = new Set()
      listenersByKey.set(key, bucket)
    }
    bucket.add(listener)
  }
  for (const key of initialKeys) addKey(key)
  void ensurePgListener()

  return {
    addKey,
    unsubscribe() {
      for (const key of trackedKeys) {
        const bucket = listenersByKey.get(key)
        if (!bucket) continue
        bucket.delete(listener)
        if (bucket.size === 0) listenersByKey.delete(key)
      }
      trackedKeys.clear()
      releasePgListenerIfIdle()
    },
  }
}

/** Dispatches locally immediately and broadcasts across replicas via PostgreSQL `NOTIFY`. */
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
  const wire = JSON.stringify({ id, kind: signal.kind, runId, at })
  void pool.query('SELECT pg_notify($1, $2)', [THREAD_STREAM_CHANNEL, wire]).catch(error => {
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

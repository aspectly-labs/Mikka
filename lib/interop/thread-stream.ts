import { eq } from 'drizzle-orm'
import { afterDatabaseCommit } from '@/lib/db/commit-effects'
import { notifyChannel, subscribeSharedCallback, THREAD_STREAM_CHANNEL } from '@/lib/db/listen'
import { withoutDatabaseClient } from '@/lib/db/request-scope'
import { db, pool } from '@/lib/db'
import { agentRuns } from '@/lib/db/schema'
import { readEnv } from '@/lib/env/server'

export type ThreadStreamSignal = {
  kind: 'message' | 'status' | 'delta'
  runId: string
  at: string
}

type Listener = (signal: ThreadStreamSignal) => void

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
  const shared = readEnv('MIKKA_DATABASE_URL') && pool?.options
    ? subscribeSharedCallback(
        pool,
        THREAD_STREAM_CHANNEL,
        initialKeys,
        payload => { listener({ kind: 'delta', runId: payload, at: new Date().toISOString() }) },
        onLost,
      )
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
    ready: shared ? shared.ready : Promise.resolve(true),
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
  signal: Omit<ThreadStreamSignal, 'at' | 'runId'> & { runId?: string; extraKeys?: readonly string[] },
): void {
  const at = new Date().toISOString()
  const runId = signal.runId ?? id
  const ids = [...new Set([id, runId, ...(signal.extraKeys ?? [])].filter(Boolean))]
  const payload: ThreadStreamSignal = { kind: signal.kind, runId, at }
  dispatchLocal(ids, payload)

  if (!readEnv('MIKKA_DATABASE_URL') || typeof pool?.query !== 'function') return
  void notifyChannel(pool, THREAD_STREAM_CHANNEL, ids).catch(error => {
    console.warn('[thread-stream] pg_notify unavailable', error instanceof Error ? error.name : 'unknown')
  })
}

async function resolveThreadStreamKeys(runId: string): Promise<string[]> {
  if (!readEnv('MIKKA_DATABASE_URL') || typeof db?.select !== 'function') return [runId]
  try {
    const [row] = await db
      .select({
        threadId: agentRuns.threadId,
        retryOf: agentRuns.retryOf,
        continuesRunId: agentRuns.continuesRunId,
        parentRunId: agentRuns.parentRunId,
      })
      .from(agentRuns)
      .where(eq(agentRuns.id, runId))
      .limit(1)
    if (!row) return [runId]
    return [runId, row.threadId, row.retryOf, row.continuesRunId, row.parentRunId].filter((value): value is string => Boolean(value))
  } catch (error) {
    console.warn('[thread-stream] thread key resolution unavailable', error instanceof Error ? error.name : 'unknown')
    return [runId]
  }
}

/**
 * Schedules a cross-replica PG `NOTIFY` after commit covering both `runId` and
 * its durable `thread_id`/parent/continuation IDs so open SSE streams wake for
 * continuation turns initiated from Web, Slack, Linear, Eve, or Automations.
 */
export function notifyThreadStreamAfterCommit(
  executor: object,
  runId: string,
  kind: ThreadStreamSignal['kind'],
): void {
  afterDatabaseCommit(executor, `thread-stream:${kind}:${runId}`, () =>
    withoutDatabaseClient(async () => {
      const keys = await resolveThreadStreamKeys(runId)
      publishThreadStream(runId, { kind, runId, extraKeys: keys })
    }))
}

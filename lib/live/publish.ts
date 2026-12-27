import { afterDatabaseCommit } from '../db/commit-effects'
import type { PoolClient } from 'pg'
import { runtimeEnv } from '@/lib/env/server'
import type { LiveInvalidation } from '@mikka/protocol/live'
import { bumpLiveRevisions, withLiveRevisions, type LiveRevisions } from './revisions'
import { liveGatewayConfig, type LiveScope } from './scope'

type Database = Pick<PoolClient, 'query'>
export type Target = { scope: LiveScope; events: LiveInvalidation[] }

export const liveIdKey = (ids: readonly string[]) => [...new Set(ids)].sort((a, b) => a.localeCompare(b, 'en')).join(',')

/** Retain the writer's database context. scheduleLive detaches both transaction
 * clients before looking up current membership or sending any invalidations. */
export async function afterLiveCommit(executor: object, key: string, work: (database: Database, workspace: Database) => Promise<void>) {
  if (!liveGatewayConfig(runtimeEnv())) return
  const { scheduleLive } = await import('./notify')
  afterDatabaseCommit(executor, key, () => scheduleLive(async () => {
    const { pool } = await import('../db/request-scope')
    const { workspacePool } = await import('../workspace-db')
    await work(pool, workspacePool)
  }))
}

export function publishLiveTargets(executor: object, key: string, resolve: (database: Database, workspace: Database) => Promise<Target[]>) {
  return afterLiveCommit(executor, key, async (database, workspace) =>
    sendLiveTargets(database, await resolve(database, workspace)))
}

/** Raise each distinct key's revision once for the whole fan-out, then send.
 * A failed raise sends plain keys: a key without a revision always reads. */
export async function sendLiveTargets(database: Database, targets: readonly Target[], env = runtimeEnv()) {
  if (!targets.length || !liveGatewayConfig(env)) return
  const { sendLiveInvalidations } = await import('./notify')
  let revisions: LiveRevisions = {}
  try { revisions = await bumpLiveRevisions(database, targets.flatMap(target => target.events)) }
  catch (error) { console.warn('[live] revision unavailable', { name: (error as Error | undefined)?.name, code: (error as { code?: string } | undefined)?.code }) }
  // The gateway accepts at most 16 keys per request. Revision counters
  // are bumped once across all pages, only for kinds defined by the protocol.
  const sends: Promise<void>[] = []
  for (const { scope, events } of targets) {
    for (let start = 0; start < events.length; start += 16) {
      sends.push(sendLiveInvalidations(scope, withLiveRevisions(events.slice(start, start + 16), revisions)))
    }
  }
  await Promise.all(sends)
}

import type { Pool, PoolClient } from 'pg'
import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { bots } from '../db/schema'
import { runtimeEnv } from '@/lib/env/server'
import { afterCommit, hasCommitEffect } from '../db/commit-effects'
import { liveGatewayConfig, type LiveScope } from './scope'
import type { LiveInvalidation } from '@mikka/protocol/live'

const dialect = new PgDialect()
type Database = Pick<Pool, 'query'>
type Target = { botId?: string; ownerId?: string; workspaceId?: string }

/** Computer reads are owner-only, including in a shared workspace. Resolve
 * the persisted Bot again after COMMIT; a stale caller cannot choose a channel. */
export async function computerLiveTargets(database: Database, workspaceDatabase: Database, target: Target) {
  const botId = target.botId ?? null
  const ownerId = target.ownerId ?? null
  const workspaceId = target.workspaceId ?? null
  const stmt = dialect.sqlToQuery(sql`SELECT id,"ownerId","workspaceId" FROM ${bots} WHERE (${botId}::uuid IS NULL OR id=${botId})
      AND (${ownerId}::text IS NULL OR "ownerId"=${ownerId}) AND (${workspaceId}::uuid IS NULL OR "workspaceId"=${workspaceId})`)
  const { rows } = await database.query<{ id: string; ownerId: string; workspaceId: string }>(stmt.sql, stmt.params)
  if (!rows.length) return []
  const key = ({ ownerId, workspaceId }: LiveScope) => `${ownerId}:${workspaceId}`
  const groups = Map.groupBy(rows, key)
  const scopes = Array.from(groups.values(), ([{ ownerId, workspaceId }]) => ({ ownerId, workspaceId }))
  const { rows: members } = await workspaceDatabase.query<LiveScope>(
    `SELECT s.* FROM jsonb_to_recordset($1::jsonb) AS s("ownerId" text,"workspaceId" uuid)
     JOIN mikka_workspace_members m ON m."workspaceId"=s."workspaceId" AND m."userId"=s."ownerId" AND m.status='active'`,
    [JSON.stringify(scopes)],
  )
  const active = new Set(members.map(key))
  return scopes.filter(scope => active.has(key(scope))).map(scope => ({
    scope, events: groups.get(key(scope))!.map(({ id }): LiveInvalidation => ({ kind: 'computer_state', id })),
  }))
}

async function sender(database: Database, target: Target) {
  const { scheduleLive, sendLiveInvalidations } = await import('./notify')
  return () => scheduleLive(async () => {
    const { workspacePool } = await import('../workspace-db')
    const groups = await computerLiveTargets(database, workspacePool, target)
    for (const { scope, events } of groups) {
      for (let offset = 0; offset < events.length; offset += 16) await sendLiveInvalidations(scope, events.slice(offset, offset + 16))
    }
  })
}

async function changed(tx: PoolClient, database: Database, target: Target, key: string) {
  if (!liveGatewayConfig(runtimeEnv()) || hasCommitEffect(tx, key)) return
  afterCommit(tx, key, await sender(database, target))
}

export const computerChanged = (tx: PoolClient, database: Database, botId: string) =>
  changed(tx, database, { botId }, `computer_state:${botId}`)

export const machineChanged = (tx: PoolClient, database: Database, ownerId: string, workspaceId: string) =>
  changed(tx, database, { ownerId, workspaceId }, `computer_machine:${ownerId}:${workspaceId}`)

export const computerWorkspaceChanged = (tx: PoolClient, database: Database, workspaceId: string) =>
  changed(tx, database, { workspaceId }, `computer_workspace:${workspaceId}`)

/** Only for a provider reconciliation whose guarded UPDATE already committed. */
export async function machineCommitted(database: Database, ownerId: string, workspaceId: string) {
  if (!liveGatewayConfig(runtimeEnv())) return
  ;(await sender(database, { ownerId, workspaceId }))()
}

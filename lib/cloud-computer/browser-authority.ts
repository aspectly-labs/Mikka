import 'server-only'
import type { PoolClient } from 'pg'
import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { bots } from '@/lib/db/schema'
import { browserPermission, type BrowserEffect } from './visual-contract'
import type { Actor, Subagent } from './subagents'
import { ComputerError } from '@/lib/computer/store'
import { computerPermission } from '@/lib/computer/permission'

const pgDialect = new PgDialect()

export async function lockBrowserAuthority(tx: PoolClient, actor: Actor, botId: string, id: string, effect: BrowserEffect) {
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`computer-policy:${actor.workspaceId}`])
  // Match policy writers' locks: one decision, no new permission source.
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`workspace-external-write:${actor.workspaceId}`])
  const statement = pgDialect.sqlToQuery(sql`SELECT s.* FROM bot_subagents s JOIN ${bots} b ON b.id=s."botId" AND b."ownerId"=s."ownerId" AND b."workspaceId"=s."workspaceId" WHERE s.id=${id} AND s."ownerId"=${actor.userId} AND s."workspaceId"=${actor.workspaceId} AND s."botId"=${botId} FOR UPDATE OF s`)
  const row=(await tx.query<Subagent>(statement.sql, statement.params)).rows[0]
  if (!row || !['running','needs_you'].includes(row.status)) throw new ComputerError(409,'Browser task unavailable')
  const policy=(await tx.query(`SELECT permission,version,external_write_permissions,external_write_policy_version FROM workspace_computer_policies WHERE "workspaceId"=$1 FOR SHARE`,[actor.workspaceId])).rows[0]
  const computer=computerPermission(policy?.permission)
  if (!computer) throw new ComputerError(503,'Computer policy unavailable')
  const workspace=policy?.external_write_permissions ?? {}
  const permission=browserPermission(effect,computer,workspace)
  return {row,permission}
}

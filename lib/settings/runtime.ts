import 'server-only'
import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { z } from 'zod'
import { SEND_KEYS, type SendKey } from '@/lib/send-key'
import type { ResolvedSetting, SettingScope } from '@mikka/protocol/settings'
import type { db } from '@/lib/db'
import { personalSettingWorkspace, resolveSettingValue, SETTINGS_REGISTRY, type SettingKey, type SettingValueFor } from './registry'
import type { personalSettingValues } from './schema'

type Query = { query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> }
type Reader = Pick<typeof db, 'execute'> | Query
export type StoredSettingValue = Pick<typeof personalSettingValues.$inferSelect, 'booleanValue' | 'integerValue' | 'textValue' | 'textArrayValue'>
type Row = StoredSettingValue & { scope: SettingScope; key: string; workspaceScoped: boolean }
type ResolvedSettings<K extends SettingKey> = { [Key in K]: ResolvedSetting<SettingValueFor<Key>> } & { sendKey?: ResolvedSetting<SendKey> }
const sendKey = z.enum(SEND_KEYS)

function unpack(row?: Row) {
  return row?.booleanValue ?? row?.integerValue ?? row?.textValue ?? row?.textArrayValue ?? null
}

/** Runtime callers must already hold their workspace admission; use their current database/transaction. */
export async function readRuntimeSettings<K extends SettingKey>(reader: Reader, keys: readonly K[],
  context: { userId?: string; workspaceId: string; includeSendKey?: boolean }): Promise<ResolvedSettings<K>> {
  if (!keys.length) return {} as ResolvedSettings<K>
  const selectKeys = sql.join(keys.map(key => sql`${key}`), sql`, `)
  const columns = sql`key,"workspaceId" IS NOT NULL AS "workspaceScoped","booleanValue","integerValue","textValue","textArrayValue"`
  const statement = sql`SELECT 'workspace' AS scope,${columns} FROM workspace_setting_values
    WHERE "workspaceId"=${context.workspaceId} AND key IN (${selectKeys})`
  if (context.userId) statement.append(sql`
    UNION ALL SELECT 'personal' AS scope,${columns} FROM personal_setting_values
    WHERE "userId"=${context.userId} AND ("workspaceId"=${context.workspaceId} OR "workspaceId" IS NULL)
      AND key IN (${selectKeys})`)
  // Only full personal views project this account preference. The preferences
  // action remains its sole writer, outside the settings registry.
  if (context.userId && context.includeSendKey) statement.append(sql`
    UNION ALL SELECT 'personal','sendKey',false,NULL,NULL,"sendKey",NULL
    FROM user_preferences WHERE "userId"=${context.userId}`)
  let rows: Row[]
  if ('execute' in reader) rows = (await reader.execute<Row>(statement)).rows
  else {
    const { sql: text, params } = new PgDialect().sqlToQuery(statement)
    rows = (await reader.query(text, params)).rows as Row[]
  }
  const values = Object.fromEntries(keys.map(key => {
    const workspaceScoped = personalSettingWorkspace(SETTINGS_REGISTRY[key], context.workspaceId) !== null
    const personal = rows.find(row => row.key === key && row.scope === 'personal' && row.workspaceScoped === workspaceScoped)
    const workspace = rows.find(row => row.key === key && row.scope === 'workspace')
    return [key, resolveSettingValue(key, unpack(personal), unpack(workspace))]
  })) as ResolvedSettings<K>
  if (context.userId && context.includeSendKey) {
    const row = rows.find(row => row.key === 'sendKey')
    values.sendKey = row ? { value: sendKey.parse(row.textValue), source: 'personal' }
      : { value: 'enter', source: 'default' }
  }
  return values
}


type Query = { query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> }

/** Runtime callers must already hold their workspace admission; use their current database/transaction. */
export async function readRuntimeSetting<K extends SettingKey>(database: Query, key: K, context: { userId: string; workspaceId: string }): Promise<ResolvedSetting<SettingValueFor<K>>> {
  const field = SETTINGS_REGISTRY[key]
  const { rows } = await database.query(`SELECT 'personal' AS scope,"booleanValue","integerValue","textValue","textArrayValue"
    FROM personal_setting_values WHERE "userId"=$1 AND "workspaceId" IS NOT DISTINCT FROM $3::uuid AND key=$4
    UNION ALL SELECT 'workspace' AS scope,"booleanValue","integerValue","textValue","textArrayValue"
    FROM workspace_setting_values WHERE "workspaceId"=$2 AND key=$4`,
  [context.userId, context.workspaceId, personalSettingWorkspace(field, context.workspaceId), key])
  const value = (scope: SettingScope) => unpack(rows.find(row => row.scope === scope) as Row | undefined)
  return resolveSettingValue(key, value('personal'), value('workspace')) as ResolvedSetting<SettingValueFor<K>>
}

/** Held through commit, including when the workspace still uses its default. */
export async function lockSkillPublishingPolicy(database: Query, context: { userId: string; workspaceId: string }) {
  await database.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))', ['skill-publishing:' + context.workspaceId])
  return (await readRuntimeSettings(database, ['skillPublishingPolicy'], context)).skillPublishingPolicy
}

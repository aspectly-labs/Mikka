import 'server-only'
import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { z } from 'zod'
import { SEND_KEYS, type SendKey } from '@/lib/send-key'
import type { ResolvedSetting, SettingScope, SettingValue } from '@mikka/protocol/settings'
import type { db } from '@/lib/db'
import { personalSettingWorkspace, resolveSettingValue, SETTINGS_REGISTRY, type SettingKey, type SettingValueFor } from './registry'
import { personalSettingValues } from './schema'

type Query = { query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> }
type Reader = Pick<typeof db, 'execute'> | Query
type StoredSettingValue = Pick<typeof personalSettingValues.$inferSelect, 'booleanValue' | 'integerValue' | 'textValue' | 'textArrayValue'>
type Row = StoredSettingValue & { scope: SettingScope; key: string; workspaceScoped: boolean }
type ResolvedSettings<K extends SettingKey> = { [Key in K]: ResolvedSetting<SettingValueFor<Key>> } & { sendKey?: ResolvedSetting<SendKey> }
const sendKey = z.enum(SEND_KEYS)

function unpack(row?: Row) {
  return row?.booleanValue ?? row?.integerValue ?? row?.textValue ?? row?.textArrayValue ?? null
}

/** The input boundary already validated and normalized this value. Null resets the setting. */
export function storedValue(value: SettingValue | null) {
  return {
    booleanValue: typeof value === 'boolean' ? value : null,
    integerValue: typeof value === 'number' ? value : null,
    textValue: typeof value === 'string' ? value : null,
    textArrayValue: Array.isArray(value) ? value : null,
    updatedAt: new Date(),
  }
}

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
export async function writePersonalSetting(tx: Transaction, userId: string, workspaceId: string | null, key: string, value: SettingValue | null) {
  const changed = storedValue(value)
  await tx.insert(personalSettingValues).values({ userId, workspaceId, key, ...changed })
    .onConflictDoUpdate({ target: [personalSettingValues.userId, personalSettingValues.workspaceId, personalSettingValues.key], set: changed })
}

type SettingsRead = { userId?: string; workspaceId: string; includeSendKey?: boolean }

/** Callers hold workspace admission and supply their current database or transaction. */
async function readRows(reader: Reader, keys: readonly SettingKey[], context: SettingsRead): Promise<Row[]> {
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
  if ('execute' in reader) return (await reader.execute<Row>(statement)).rows
  const { sql: text, params } = new PgDialect().sqlToQuery(statement)
  return (await reader.query(text, params)).rows as Row[]
}

/** Titles combine both sets of instructions. The desktop view also exposes an inherited trigger as null. */
export async function readTitleSettings(reader: Reader, context: { workspaceId: string; userId: string }) {
  const rows = await readRows(reader, ['threadTitleInstructions', 'threadTitleTriggers', 'protectManualThreadTitles'], context)
  const value = (key: SettingKey, scope: SettingScope) => unpack(rows.find(row => row.workspaceScoped && row.key === key && row.scope === scope))
  const { threadTitleInstructions, threadTitleTriggers, protectManualThreadTitles } = SETTINGS_REGISTRY
  const instructions = (scope: SettingScope) => threadTitleInstructions.guard.parse(value('threadTitleInstructions', scope) ?? '')
  const triggers = (scope: SettingScope) => value('threadTitleTriggers', scope)
  return {
    workspace: { instructions: instructions('workspace'), triggers: threadTitleTriggers.guard.parse(triggers('workspace') ?? threadTitleTriggers.defaultValue) },
    mine: { instructions: instructions('personal'), triggers: threadTitleTriggers.guard.nullable().parse(triggers('personal')) },
    protectManual: protectManualThreadTitles.guard.parse(value('protectManualThreadTitles', 'personal')
      ?? value('protectManualThreadTitles', 'workspace') ?? protectManualThreadTitles.defaultValue),
  }
}

export async function readRuntimeSettings<K extends SettingKey>(reader: Reader, keys: readonly K[],
  context: SettingsRead): Promise<ResolvedSettings<K>> {
  if (!keys.length) return {} as ResolvedSettings<K>
  const rows = await readRows(reader, keys, context)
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

/** Held through commit, including when the workspace still uses its default. */
export async function lockSkillPublishingPolicy(database: Query, context: { userId: string; workspaceId: string }) {
  await database.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))', ['skill-publishing:' + context.workspaceId])
  return (await readRuntimeSettings(database, ['skillPublishingPolicy'], context)).skillPublishingPolicy
}

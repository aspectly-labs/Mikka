import 'server-only'
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import { WorkspaceError } from './workspace-error'
import { reconcileSubscriptionModels, type ModelSettings } from './enabled-models-policy'
import { modelDisplayName } from './model-display-name'
import { catalogIdFor } from './model-catalog'
import { jsonbFlagIsNotFalseSql } from './primitives/jsonb-predicates'

/** `manageWorkspaceKeys`: an admin of a team workspace, who also lists and changes the workspace's own keys (decision 2026-11-27-1740). */
type Scope = { ownerId: string; workspaceId: string; manageWorkspaceKeys?: boolean }
type ModelSourceKind = 'subscription' | 'api_key' | 'hosted'
export interface EnabledModelsSource {
  id: string; kind: ModelSourceKind
  /** A connection can list models outside the Gateway catalogue. */
  models: { id: string; family: string | null; enabled: boolean; fresh: boolean; known: boolean }[]
  enabledCount: number; total: number; freshCount: number; autoEnable?: boolean
  refreshedAt: string | null; refreshError: 'invalid' | 'unavailable' | null
}
type SourceRow = { id: string; kind: ModelSourceKind; ids: string[]; settings: ModelSettings | null; refreshedAt: string | null; refreshError: EnabledModelsSource['refreshError'] }
async function settingsCatalogue(ownerId: string) {
  const { modelCatalog } = await import('./model-catalog-server')
  const { creditsModels } = await import('./credits-models')
  const models = await modelCatalog()
  const hosted = await creditsModels(ownerId, models)
  return { hostedIds: hosted.map(model => model.id), known: new Set(models.map(model => model.id)) }
}
const project = (row: SourceRow, known: ReadonlySet<string>): EnabledModelsSource => {
  const models = row.ids.map(id => {
    const entry = catalogIdFor(id)
    return { id, family: modelDisplayName(id).family,
      enabled: row.settings?.models[id]?.enabled ?? true, fresh: row.settings?.models[id]?.fresh ?? false,
      known: row.kind === 'hosted' || (entry !== null && known.has(entry)) }
  })
  return { id: row.id, kind: row.kind, models, total: models.length, enabledCount: models.filter(item => item.enabled).length,
    freshCount: models.filter(item => item.fresh).length, ...(row.kind === 'subscription' ? { autoEnable: row.settings?.autoEnable ?? true } : {}),
    refreshedAt: row.refreshedAt, refreshError: row.refreshError }
}
async function sources(query: Pick<Pool | PoolClient, 'query'>, scope: Scope, hostedIds: string[]): Promise<SourceRow[]> {
  const subscriptions = await query.query<SourceRow>(`SELECT id::text,'subscription' AS kind,
    COALESCE("modelCatalog"->'models','[]'::jsonb) AS ids,"modelSettings" AS settings,
    "modelSettings"->>'refreshedAt' AS "refreshedAt",NULL AS "refreshError" FROM byos_connections
    WHERE "ownerId"=$1 AND "removedAt" IS NULL ORDER BY "createdAt",id`, [scope.ownerId])
  const keys = await query.query<SourceRow>(`SELECT id::text,'api_key' AS kind,models AS ids,"modelSettings" AS settings,
    "modelSettings"->>'refreshedAt' AS "refreshedAt","modelsError" AS "refreshError" FROM model_api_keys
    WHERE "ownerId"=$1 OR ($3::boolean AND "workspaceId"=$2::uuid) ORDER BY ("ownerId" IS NULL),"createdAt",id`,
  [scope.ownerId, z.uuid().safeParse(scope.workspaceId).success ? scope.workspaceId : null, scope.manageWorkspaceKeys === true])
  const hosted = await query.query<{ enabled: boolean }>('SELECT "hostedModelEnabled" AS enabled FROM "user" WHERE id=$1', [scope.ownerId])
  const hostedEnabled = hosted.rows[0]?.enabled ?? true
  return [...subscriptions.rows, ...keys.rows, { id: 'hosted', kind: 'hosted', ids: hostedIds,
    settings: { autoEnable: false, models: Object.fromEntries(hostedIds.map(id => [id, { enabled: hostedEnabled, fresh: false, manual: true }])) },
    refreshedAt: null, refreshError: null }]
}
export async function readEnabledModels(query: Pick<Pool | PoolClient, 'query'>, scope: Scope) {
  const { hostedIds, known } = await settingsCatalogue(scope.ownerId)
  const rows = await sources(query, scope, hostedIds)
  return { sources: rows.map(row => project(row, known)) }
}
export type ModelSettingsChange = { kind: 'model'; modelId: string; enabled: boolean } | { kind: 'all'; enabled: boolean }
  | { kind: 'auto'; enabled: boolean } | { kind: 'seen' }
const changeInput = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('model'), modelId: z.string().min(1).max(128), enabled: z.boolean() }),
  z.strictObject({ kind: z.literal('all'), enabled: z.boolean() }), z.strictObject({ kind: z.literal('auto'), enabled: z.boolean() }),
  z.strictObject({ kind: z.literal('seen') }),
])
/** Only the credential owner can change its catalogue: a person's own, or a workspace key through the workspace's admin.
 * Every mutation/refresh serializes on the same credential row. Runs already
 * frozen on a credential are neither stopped nor rewritten. */
export async function changeEnabledModels(pool: Pool, scope: Scope, sourceId: string, input: ModelSettingsChange) {
  const change = changeInput.parse(input)
  if (sourceId !== 'hosted') z.uuid().parse(sourceId)
  const { hostedIds, known } = await settingsCatalogue(scope.ownerId)
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    let kind: ModelSourceKind = 'hosted'
    if (sourceId === 'hosted') await client.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE', [scope.ownerId])
    else {
      const subscription = await client.query('SELECT id FROM byos_connections WHERE id=$1 AND "ownerId"=$2 AND "removedAt" IS NULL FOR UPDATE', [sourceId, scope.ownerId])
      kind = subscription.rowCount ? 'subscription' : 'api_key'
      if (!subscription.rowCount) {
        const key = await client.query(`SELECT id FROM model_api_keys WHERE id=$1 AND ("ownerId"=$2 OR ($4::boolean AND "workspaceId"=$3::uuid)) FOR UPDATE`,
          [sourceId, scope.ownerId, z.uuid().safeParse(scope.workspaceId).success ? scope.workspaceId : null, scope.manageWorkspaceKeys === true])
        if (!key.rowCount) throw new WorkspaceError('executionModelUnknown')
      }
    }
    const row = (await sources(client, scope, hostedIds)).find(row => row.id === sourceId)
    if (!row) throw new WorkspaceError('executionModelUnknown')
    if (change.kind === 'auto' && kind !== 'subscription') throw new WorkspaceError('validationGeneric')
    if (change.kind === 'model' && !row.ids.includes(change.modelId)) throw new WorkspaceError('executionModelUnknown')
    let settings: ModelSettings = row.settings ?? { autoEnable: true, models: Object.fromEntries(row.ids.map(id => [id, { enabled: true, fresh: false, manual: true }])) }
    if (change.kind === 'auto') {
      settings = reconcileSubscriptionModels(row.ids, { ...settings, autoEnable: change.enabled })
    } else for (const id of row.ids) {
      if (change.kind === 'model' && change.modelId !== id) continue
      const prior = settings.models[id] ?? { enabled: true, fresh: false, manual: false }
      settings.models[id] = change.kind === 'seen' ? { ...prior, fresh: false } : { enabled: change.enabled, fresh: false, manual: true }
    }
    if (kind === 'hosted') {
      if (change.kind === 'model' || change.kind === 'all') await client.query('UPDATE "user" SET "hostedModelEnabled"=$2 WHERE id=$1', [scope.ownerId, change.enabled])
    } else {
      // The table name is selected solely from this closed, server-derived set.
      const table = kind === 'subscription' ? 'byos_connections' : 'model_api_keys'
      // The row was locked above under the same owner rule; the id alone names it.
      await client.query(`UPDATE ${table} SET "modelSettings"=$2::jsonb WHERE id=$1`, [sourceId, JSON.stringify(settings)])
      const disabled = Object.entries(settings.models).filter(([, item]) => !item.enabled).map(([id]) => id)
      await client.query('DELETE FROM model_order_entries WHERE "sourceKind"=$1 AND "sourceId"=$2::uuid AND model=ANY($3::text[])', [kind, sourceId, disabled])
    }
    await client.query('COMMIT')
    return project({ ...row, settings }, known)
  } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
}

export async function hostedModelEnabled(query: Pick<Pool | PoolClient, 'query'>, ownerId: string) {
  const { rows: [row] } = await query.query<{ enabled: boolean }>(`SELECT ${jsonbFlagIsNotFalseSql('to_jsonb(u)', 'hostedModelEnabled')} AS enabled FROM "user" u WHERE id=$1`, [ownerId])
  return row?.enabled ?? true
}

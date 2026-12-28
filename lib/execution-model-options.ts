import { ActionFailureError } from './action-error'
import { subscriptionModelId } from './hosted-model-selection'
import type { Pool, PoolClient } from 'pg'
import type { BotSubscriptionChoice } from './bot-model-choice'
import { jsonbFlagIsNotFalseSql } from './primitives/jsonb-predicates'
import { memberCredentialsAllowedSql } from './member-credentials-sql'

/** A catalogue page, not a timer: each SQL read returns at most 128 options. */
const EXECUTION_MODEL_PAGE_SIZE = 128
type Query = Pick<Pool | PoolClient, 'query'>
type Scope = { ownerId: string; workspaceId: string }
type Cursor = { preferred: boolean; at: string; id: string }
type Binding = BotSubscriptionChoice & { route: string; workspaceId: string; consumerId: string }
type CatalogueRow = Pick<Binding, 'ownerId' | 'modelId' | 'connectionId' | 'provider'>
type Selection = { connectionId: string; model: string }
type PageRow = (Binding | CatalogueRow) & { _preferred: boolean; _at: string; _id: string }

const fullColumns = `b.id AS "bindingId",b."ownerId",b."consumerId",b."workspaceId",b."modelId",b.route,
  c.id AS "connectionId",c.provider,c."accountLabel",c.quota->>'plan' AS plan,c.quota`
const catalogueColumns = `b."ownerId",b."modelId",c.id AS "connectionId",c.provider`
const connected = `FROM byos_bindings b JOIN byos_connections c ON c.id=b."connectionId" AND c."ownerId"=b."ownerId"
  AND c.epoch=b."connectionRevision" AND c.state='connected' AND c.paused=false AND c."removedAt" IS NULL
  WHERE ${jsonbFlagIsNotFalseSql(`to_jsonb(c)->'modelSettings'->'models'->b."modelId"`, 'enabled')} AND b."ownerId"=$1 AND b.route IN ('codex_cpa','claude_cpa','openai_siwc')`

/** Saved binding lookup is exact and independent of catalogue deduplication. */
export async function executionBinding(query: Query, scope: Scope, bindingId: string) {
  // The owner's own subscription serves here only while the team switch allows members' own credentials (decision 2026-11-27-1740).
  const binding = (await query.query<Binding>(`SELECT ${fullColumns} ${connected} AND b.id=$2 AND ${memberCredentialsAllowedSql('$3')} LIMIT 1`, [scope.ownerId, bindingId, scope.workspaceId])).rows[0]
  if (binding && !subscriptionModelId.safeParse(binding.modelId).success) throw new ActionFailureError('executionModelUnknown')
  return binding
}

/**
 * Choose the same first binding per account/model as the former JS filter,
 * before duplicate Bot copies and repeated quota cross the database connection.
 * Settings' candidate list needs only four public catalogue columns. Runtime
 * lookups and chat availability keep their full, exact subscription snapshot.
 */
export function executionModelOptions(query: Query, scope: Scope): Promise<Binding[]>
export function executionModelOptions(query: Query, scope: Scope, catalogue: true, selected?: Selection): Promise<CatalogueRow[]>
export async function executionModelOptions(query: Query, scope: Scope, catalogue = false, selected?: Selection) {
  const rows: CatalogueRow[] = []
  let cursor: Cursor | null = null
  for (;;) {
    const page: PageRow[] = (await query.query<PageRow>(`WITH choices AS (
      SELECT DISTINCT ON (c.id,b."modelId") ${catalogue ? catalogueColumns : fullColumns},
        (b."workspaceId"=$2) AS "_preferred",b."createdAt"::text AS "_at",b.id AS "_id"
      ${connected}
        AND (c."modelCatalog" IS NULL OR c."modelCatalog"->>'revision'<>c.epoch::text OR c."modelCatalog"->'models' ? b."modelId")${selected ? ' AND c.id=$7::uuid AND b."modelId"=$8' : ''}
        AND ${memberCredentialsAllowedSql('$2')}
      ORDER BY c.id,b."modelId",(b."workspaceId"=$2) DESC,b."createdAt" DESC,b.id
    ) SELECT * FROM choices
      WHERE ($3::boolean IS NULL OR "_preferred"<$3
        OR ("_preferred"=$3 AND "_at"::timestamptz<$4::timestamptz)
        OR ("_preferred"=$3 AND "_at"::timestamptz=$4::timestamptz AND "_id">$5::uuid))
      ORDER BY "_preferred" DESC,"_at"::timestamptz DESC,"_id" LIMIT $6`,
    [scope.ownerId, scope.workspaceId, cursor?.preferred ?? null, cursor?.at ?? null, cursor?.id ?? null, EXECUTION_MODEL_PAGE_SIZE,
      ...(selected ? [selected.connectionId, selected.model] : [])])).rows
    for (const { _preferred, _at, _id, ...row } of page) {
      if (subscriptionModelId.safeParse(row.modelId).success) rows.push(row)
    }
    if (page.length < EXECUTION_MODEL_PAGE_SIZE) return rows
    const last = page.at(-1)!
    // PostgreSQL text retains microseconds; converting through JS Date would
    // lose the ordering of options created within the same millisecond.
    cursor = { preferred: last._preferred, at: last._at, id: last._id }
  }
}

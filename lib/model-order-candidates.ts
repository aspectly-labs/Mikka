import 'server-only'
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import type { UsableApiKey } from './model-api-keys'
import type { ExecutionSettings } from './execution-settings'
import { gatewayKeyHarnesses } from './model-api-key-providers'
import { apiKeyCapabilities, jsonBoolMap, subscriptionSpeedModes } from './model-capabilities-server'
import type { ModelCapabilities } from './model-capabilities'
import {
  MODEL_ROUTING_EFFORTS,
  MODEL_SERVICE_TIERS,
  type ModelRoutingEffort,
  type ModelServiceTier,
  type ModelSpeedMode,
} from './model-routing'
import { jsonbFlagIsNotFalseSql } from './primitives/jsonb-predicates'
import {
  defaultOrderByAgent,
  entryKey,
  latestDefaultCandidates,
  sourceId as entrySourceId,
  type OrderCandidate,
  type OrderEntry,
  type OrderHarness,
  type RunLocation,
  type StoredEntry,
} from './model-order-plan'

type Query = Pick<Pool | PoolClient, 'query'>

export interface OrderScope { ownerId: string; workspaceId: string }

export interface ModelCandidateSnapshot {
  rows?: Awaited<ReturnType<ExecutionSettings['botModels']>>
  keys?: UsableApiKey[]
}

interface EntryRow {
  id: string
  harness: OrderHarness
  model: string
  sourceKind: 'subscription' | 'api_key'
  sourceId: string
}

const toEntry = (row: EntryRow): StoredEntry => ({
  id: row.id,
  harness: row.harness,
  model: row.model,
  source: row.sourceKind === 'subscription' ? { kind: 'subscription', connectionId: row.sourceId } : { kind: 'api_key', keyId: row.sourceId },
})

function apiKeyCandidate(key: UsableApiKey, model: string, harness: OrderHarness) {
  const capabilities = apiKeyCapabilities(key, model)
  const { speedModes } = capabilities
  return {
    harness,
    model,
    name: key.modelInfo?.[model]?.name ?? model,
    capabilities,
    source: { kind: 'api_key' as const, keyId: key.id },
    provider: key.provider,
    responsesApi: key.responsesApi,
    credentialOwnerId: key.ownerId,
    ...(speedModes.length ? { speedModes } : {}),
  }
}

type AvailableCandidates = (OrderCandidate & { provider: string; credentialOwnerId: string; responsesApi?: boolean; capabilities?: ModelCapabilities; speedModes?: readonly ModelSpeedMode[] })[]

/** What the person can add here: their usable subscriptions' models and their usable keys' models. */
export async function orderCandidates(
  query: Query,
  scope: OrderScope,
  cached: ModelCandidateSnapshot = {},
): Promise<AvailableCandidates> {
  const { ExecutionSettings } = await import('./execution-settings')
  const { usableApiKeys } = await import('./model-api-keys')
  const settings = new ExecutionSettings(query as Pool)
  const rows = cached.rows ?? await settings.modelCandidates(scope, query)
  // A subscription serves its owner only (decision 2026-11-17): no teammate's account is a candidate.
  // Each account's models in the order the account listed them (its catalogue): the default takes the first Codex model.
  const connectionIds = [...new Set(rows.map(row => String(row.connectionId)))]
  const catalogRows = connectionIds.length ? (await query.query<{
    id: string; models: unknown; epoch: string; revision: string | null
    prioritySupport: unknown; ultrafastSupport: unknown; fastSupport: unknown
  }>(
    `SELECT id::text AS id,"modelCatalog"->'models' AS models,epoch::text AS epoch,"modelCatalog"->>'revision' AS revision,"modelCatalog"->'prioritySupport' AS "prioritySupport","modelCatalog"->'ultrafastSupport' AS "ultrafastSupport","modelCatalog"->'fastSupport' AS "fastSupport" FROM byos_connections WHERE id::text = ANY($1) AND "ownerId"=ANY($2::text[])`,
    [connectionIds, [...new Set(rows.map(row => String(row.ownerId)))]])).rows : []
  const usableKeys = cached.keys ?? await usableApiKeys(query, scope.ownerId, scope.workspaceId)
  const listed = new Map(catalogRows.map(row => [row.id, Array.isArray(row.models) ? row.models.map(String) : []]))
  const currentEpochCatalog = new Map(catalogRows.map(row => [
    row.id,
    {
      current: row.revision !== null && row.revision === row.epoch,
      priority: jsonBoolMap(row.prioritySupport),
      ultrafast: jsonBoolMap(row.ultrafastSupport),
      fast: jsonBoolMap(row.fastSupport),
    },
  ]))
  const rank = (connectionId: string, model: string) => { const at = listed.get(connectionId)?.indexOf(model) ?? -1; return at < 0 ? Number.MAX_SAFE_INTEGER : at }
  const subscriptions = rows.map(row => {
    const harness = (row.provider === 'codex' ? 'codex' : 'claude_code') as OrderHarness
    const model = String(row.modelId)
    const connId = String(row.connectionId)
    const provider = String(row.provider)
    const speedModes = subscriptionSpeedModes(provider, model, currentEpochCatalog.get(connId))
    return {
      harness, model, name: model,
      source: { kind: 'subscription' as const, connectionId: connId }, provider, credentialOwnerId: String(row.ownerId),
      ...(speedModes.length ? { speedModes } : {}),
    }
  }).map((item, at) => ({ item, at })).sort((a, b) => a.item.source.connectionId === b.item.source.connectionId
    ? rank(a.item.source.connectionId, a.item.model) - rank(b.item.source.connectionId, b.item.model) || a.at - b.at
    : a.at - b.at).map(({ item }) => item)
  // Through LiteLLM, any OpenAI-compatible key serves both Claude Code and Codex; Anthropic-protocol keys serve Claude Code.
  const keys = usableKeys.flatMap(key => key.models.flatMap(model =>
    gatewayKeyHarnesses(key).map(harness => apiKeyCandidate(key, model, harness as OrderHarness))))
  // Claude first, then ChatGPT/Codex, then keys (orchestration.md § 2).
  const ordered = [...subscriptions.filter(item => item.provider === 'claude'), ...subscriptions.filter(item => item.provider !== 'claude'), ...keys]
  return [...new Map(ordered.map(item => [entryKey(item), item])).values()]
}

/** A custom fixed Profile already names one source/model/harness. Recheck that
 * entry without enumerating unrelated accounts or choosing an alternative. */
export async function selectedOrderCandidates(
  query: Query,
  scope: OrderScope,
  entry: OrderEntry,
): Promise<AvailableCandidates> {
  // Mikka 额度 is no connected credential; it has no candidates to select.
  if (entry.source.kind === 'credits') return []
  if (!z.uuid().safeParse(entrySourceId(entry.source)).success) return []
  if (entry.source.kind === 'api_key') {
    const { usableApiKeys } = await import('./model-api-keys')
    return (await usableApiKeys(query, scope.ownerId, scope.workspaceId, entry.source.keyId))
      .filter(key => key.models.includes(entry.model) && gatewayKeyHarnesses(key).includes(entry.harness))
      .map(key => apiKeyCandidate(key, entry.model, entry.harness))
  }
  const { runMayUseCredentialSql } = await import('./personal-policy')
  // Derive the payor only from the exact source and its current workspace share.
  // The source owner's active membership is still checked before its catalogue.
  const { rows: [source] } = await query.query<{
    ownerId: string; epoch: string; revision: string | null
    prioritySupport: unknown; ultrafastSupport: unknown; fastSupport: unknown
  }>(`SELECT c."ownerId", c.epoch::text AS epoch, c."modelCatalog"->>'revision' AS revision,
       c."modelCatalog"->'prioritySupport' AS "prioritySupport",
       c."modelCatalog"->'ultrafastSupport' AS "ultrafastSupport",
       c."modelCatalog"->'fastSupport' AS "fastSupport"
     FROM byos_connections c
     WHERE c.id=$1 AND ${runMayUseCredentialSql('c."ownerId"', '$2', '$3')}`,
  [entry.source.connectionId, scope.ownerId, scope.workspaceId])
  if (!source) return []
  if (source.ownerId !== scope.ownerId) {
    const { authorizeSubscriptionWorkspace } = await import('./subscription-runtime')
    try {
      await authorizeSubscriptionWorkspace(source.ownerId, scope.workspaceId)
    } catch {
      // boundary-fallback: unauthorized shared-subscription workspace fails closed by returning no candidates
      return []
    }
  }
  const { executionModelOptions } = await import('./execution-model-options')
  const cap = {
    current: source.revision !== null && source.revision === source.epoch,
    priority: jsonBoolMap(source.prioritySupport),
    ultrafast: jsonBoolMap(source.ultrafastSupport),
    fast: jsonBoolMap(source.fastSupport),
  }
  return (await executionModelOptions(query, { ...scope, ownerId: source.ownerId }, true,
    { connectionId: entry.source.connectionId, model: entry.model }))
    .map(row => {
      const provider = String(row.provider)
      const model = String(row.modelId)
      const speedModes = subscriptionSpeedModes(provider, model, cap)
      return {
        harness: (row.provider === 'codex' ? 'codex' : 'claude_code') as OrderHarness,
        model, name: model, source: { kind: 'subscription' as const, connectionId: String(row.connectionId) },
        provider, credentialOwnerId: String(row.ownerId),
        ...(speedModes.length ? { speedModes } : {}),
      }
    })
    .filter(candidate => entryKey(candidate) === entryKey(entry))
}

async function settingsRow(query: Query, scope: OrderScope) {
  const { rows: [row] } = await query.query<{ location: RunLocation; customized: boolean; preferredHarness: OrderHarness; autoModelRouting: boolean; defaultEffort: string | null; defaultServiceTier: string | null }>(
    `SELECT location,customized,"preferredHarness","autoModelRouting",
      COALESCE(to_jsonb(model_order_settings)->>'defaultEffort','medium') AS "defaultEffort",
      COALESCE(to_jsonb(model_order_settings)->>'defaultServiceTier','standard') AS "defaultServiceTier"
    FROM model_order_settings WHERE "ownerId"=$1 AND "workspaceId"=$2`, [scope.ownerId, scope.workspaceId])
  const effort = MODEL_ROUTING_EFFORTS.find(item => item === row?.defaultEffort) ?? 'medium'
  const serviceTier = MODEL_SERVICE_TIERS.find(item => item === row?.defaultServiceTier) ?? 'standard'
  return row
    ? { ...row, defaultEffort: effort, defaultServiceTier: serviceTier }
    : { location: 'cloud' as RunLocation, customized: false, preferredHarness: 'claude_code' as OrderHarness, autoModelRouting: true, defaultEffort: 'medium' as ModelRoutingEffort, defaultServiceTier: 'standard' as ModelServiceTier }
}

/**
 * What a new Bot gets when its owner picks nothing (新建 Bot shows it as a real value, never 「默认」): the person's
 * 运行位置 and reasoning effort in this workspace, as the dispatcher reads them.
 */
export async function personalRunDefaults(query: Query, scope: OrderScope): Promise<{ location: RunLocation; effort: ModelRoutingEffort }> {
  const row = await settingsRow(query, scope)
  return { location: row.location, effort: row.defaultEffort }
}

/** The allowed models in order: the stored list, or for an untouched list the default preference (ids are stable per entry). */
export async function readOrder(
  query: Query,
  scope: OrderScope,
  candidates?: (OrderCandidate & { provider: string })[],
): Promise<{ location: RunLocation; customized: boolean; preferredHarness: OrderHarness; autoModelRouting: boolean; defaultEffort: ModelRoutingEffort; defaultServiceTier: ModelServiceTier; entries: StoredEntry[] }> {
  const settings = await settingsRow(query, scope)
  if (!settings.customized) {
    const available = latestDefaultCandidates(candidates ?? await orderCandidates(query, scope))
    const defaults = defaultOrderByAgent(available, settings.preferredHarness)
    // Each Agent's default list. The lighter models it once added for the
    // retired difficulty routing are no longer included (decision 2026-11-15-1630).
    const list = [...new Map(defaults.map(item => [entryKey(item), item])).values()]
    // The entry is also frozen in a run's JSONB definition. Keep the NUL-separated
    // identity key in memory, but give its opaque row id a stable JSONB-safe form.
    return { ...settings, entries: list.map(item => ({ id: `default:${encodeURIComponent(entryKey(item))}`, harness: item.harness, model: item.model, source: item.source })) }
  }
  const { rows } = await query.query<EntryRow>(
    `SELECT e.id,e.harness,e.model,e."sourceKind",e."sourceId"::text AS "sourceId" FROM model_order_entries e
      LEFT JOIN byos_connections c ON e."sourceKind"='subscription' AND c.id=e."sourceId"
      LEFT JOIN model_api_keys k ON e."sourceKind"='api_key' AND k.id=e."sourceId"
      WHERE e."ownerId"=$1 AND e."workspaceId"=$2
      AND ${jsonbFlagIsNotFalseSql(`COALESCE(to_jsonb(c)->'modelSettings',to_jsonb(k)->'modelSettings')->'models'->e.model`, 'enabled')}
      ORDER BY e.position,e.id`,
    [scope.ownerId, scope.workspaceId])
  return { ...settings, entries: rows.map(toEntry) }
}

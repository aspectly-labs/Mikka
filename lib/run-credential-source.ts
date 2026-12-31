import 'server-only'
import type { Pool, PoolClient } from 'pg'
import { usableApiKeys } from '@/lib/model-api-keys'
import { gatewayKeyHarnesses, type ApiKeyHarness } from '@/lib/model-api-key-providers'
import { isCatalogId, presetCatalogId } from '@/lib/model-catalog'
import { ActionFailureError } from './action-error'
import type { RunModel } from './computer/run-model'
import type { QuotaApiKey } from './coordinator-events'
import { apiKeyCapabilities } from './model-capabilities-server'
import type { ModelRoutingEffort } from './model-routing'
import { jsonbTextSql } from './primitives/jsonb-predicates'

type Query = Pick<Pool | PoolClient, 'query'>

/** The API key a run is frozen on: its id and the model asked of it. Never the key itself. */
export interface RunApiKey { keyId: string; model: string }

interface Binding { id: string; modelId: string; ownerId: string; connectionId: string; connectionRevision: number }

/** Keep the authorized workspace order, including only keys the requested CLI can use. */
async function runKeys(query: Query, ownerId: string, workspaceId: string, harness: ApiKeyHarness) {
  const keys = await usableApiKeys(query, ownerId, workspaceId)
  return keys.filter(key => key.modelsError !== 'invalid' && gatewayKeyHarnesses(key).includes(harness))
}

/** Resolve a new unbound model only once. If dispatch already chose a source,
 * the same model on a different subscription, key or credits is not a match. */
export async function runCredentialSource<S extends Binding>(query: Query, input: {
  ownerId: string; workspaceId: string; harness: string; model: string
  keyId?: string
  /** Host selection already admitted by model dispatch, including replay. */
  selection?: Pick<RunModel, 'modelDispatch' | 'subscriptionBindingId'>
  subscription: S | null
}): Promise<{ subscription: S | null; apiKey?: RunApiKey; credits?: { model: string } }> {
  const { ownerId, workspaceId, harness, model, keyId, subscription } = input
  const kept = { subscription }
  if (harness === 'cursor') {
    const entry = input.selection?.modelDispatch?.entry
    if (entry?.harness !== 'cursor' || entry.model !== model || entry.source.kind !== 'local_cli' ||
        keyId || input.selection?.subscriptionBindingId || subscription ||
        input.selection?.modelDispatch?.location !== 'local' || input.selection?.modelDispatch?.mode !== 'picked')
      throw new ActionFailureError('executionAccountUnavailable')
    return { subscription: null }
  }
  if (harness !== 'codex' && harness !== 'claude_code') return kept
  const entry = input.selection?.modelDispatch?.entry
  const bindingId = input.selection?.subscriptionBindingId
  if ((entry && (entry.harness !== harness || entry.model !== model)) ||
      (entry?.source.kind === 'api_key' && entry.source.keyId !== keyId) ||
      (entry?.source.kind === 'subscription' && entry.source.connectionId !== subscription?.connectionId) ||
      (bindingId && bindingId !== subscription?.id))
    throw new ActionFailureError('executionAccountUnavailable')
  if (entry?.source.kind === 'local_cli') {
    if (keyId || bindingId || subscription || input.selection?.modelDispatch?.location !== 'local' ||
        input.selection.modelDispatch.mode !== 'picked') throw new ActionFailureError('executionAccountUnavailable')
    return { subscription: null }
  }
  if (entry?.source.kind === 'credits') {
    if (keyId || bindingId || !isCatalogId(model)) throw new ActionFailureError('executionAccountUnavailable')
    return { subscription: null, credits: { model } }
  }
  if (bindingId || entry?.source.kind === 'subscription') {
    if (keyId || subscription?.modelId !== model) throw new ActionFailureError('executionAccountUnavailable')
    return kept
  }
  if (!keyId && subscription?.modelId === model) return kept
  const keys = await runKeys(query, ownerId, workspaceId, harness)
  if (keyId) {
    if (keys.some(key => key.id === keyId && key.models.includes(model))) return { subscription: null, apiKey: { keyId, model } }
    // Admission already resolved any preset alias. A withdrawn key/model pair cannot be resolved again.
    return { subscription: null }
  }
  const key = keys.find(key => key.models.includes(model))
  // A qualified ID can name a preset's native model only after literal matches.
  if (!subscription && !key && isCatalogId(model)) {
    const native = model.slice(model.indexOf('/') + 1)
    const preset = keys.find(key => key.models.includes(native) && presetCatalogId(key.provider, native) === model)
    if (preset) return { subscription: null, apiKey: { keyId: preset.id, model: native } }
    return { subscription: null, credits: { model } }
  }
  if (!key) return kept
  const keyed = { subscription: null, apiKey: { keyId: key.id, model } }
  if (!subscription) return keyed
  const provider = harness === 'codex' ? 'codex' : 'claude'
  const { rows: [offer] } = await query.query<{ quota: unknown }>(`SELECT quota FROM byos_connections
    WHERE "ownerId"=$1 AND provider=$2 AND state='connected' AND paused=false
      AND ($4::uuid IS NULL OR (id=$4::uuid AND epoch=$5::bigint))
      AND ${jsonbTextSql('"modelCatalog"', 'revision')}=epoch::text AND "modelCatalog"->'models' ? $3 LIMIT 1`,
    [ownerId, provider, model, subscription?.connectionId ?? null, subscription?.connectionRevision ?? null])
  if (!offer) return keyed
  return kept
}

/** Show compatible sources by opaque id. Selecting one is a separate owner action. */
export async function quotaKeyOffers(query: Query, input: {
  ownerId: string; workspaceId: string; harness: string; model?: string; effort?: ModelRoutingEffort
}): Promise<QuotaApiKey[]> {
  const { ownerId, workspaceId, harness, model } = input
  if (!model || (harness !== 'codex' && harness !== 'claude_code')) return []
  return (await runKeys(query, ownerId, workspaceId, harness)).filter(key =>
    key.models.includes(model) && (!input.effort || apiKeyCapabilities(key, model).efforts.includes(input.effort)))
    .map(key => ({ keyId: key.id, model, provider: key.provider, name: key.name, last4: key.last4 }))
}

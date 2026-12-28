import 'server-only'
import type { Pool, PoolClient } from 'pg'
import { apiKeyAfterQuota, usableApiKeys } from '@/lib/model-api-keys'
import { gatewayKeyHarnesses, type ApiKeyHarness } from '@/lib/model-api-key-providers'
import { isCatalogId, presetCatalogId } from '@/lib/model-catalog'
import { ActionFailureError } from './action-error'
import type { RunModel } from './computer/run-model'
import type { QuotaApiKey } from './coordinator-events'
import { apiKeyCapabilities } from './model-capabilities-server'
import type { ModelRoutingEffort } from './model-routing'
import { jsonbTextSql } from './primitives/jsonb-predicates'
import { subscriptionAvailability } from './subscription-quota'

type Query = Pick<Pool | PoolClient, 'query'>

/** The API key a run is frozen on: its id and the model asked of it. Never the key itself. */
export interface RunApiKey { keyId: string; model: string }

interface Binding { ownerId: string; connectionId: string; connectionRevision: number }

/** Keep the authorized workspace order, including only keys the requested CLI can use. */
async function runKeys(query: Query, ownerId: string, workspaceId: string, harness: ApiKeyHarness) {
  const keys = await usableApiKeys(query, ownerId, workspaceId)
  return keys.filter(key => key.modelsError !== 'invalid' && gatewayKeyHarnesses(key).includes(harness))
}

/**
 * Bind the run's chosen model in its execution workspace. An explicit key wins.
 * A model only a key offers uses that key. For a shared model, keep the selected
 * subscription or local CLI login until an authorized quota fallback applies.
 */
export async function runCredentialSource<S extends Binding>(query: Query, input: {
  ownerId: string; workspaceId: string; harness: string; model: string
  keyId?: string
  /** Host selection already admitted by model dispatch, including replay. */
  selection?: Pick<RunModel, 'modelDispatch' | 'subscriptionBindingId'>
  subscription: S | null
  localLogin?: boolean
}): Promise<{ subscription: S | null; apiKey?: RunApiKey; credits?: { model: string } }> {
  const { ownerId, workspaceId, harness, model, keyId, subscription } = input
  const kept = { subscription }
  if (harness !== 'codex' && harness !== 'claude_code') return kept
  const entry = input.selection?.modelDispatch?.entry
  if (entry?.source.kind === 'credits') {
    if (keyId || input.selection?.subscriptionBindingId || entry.harness !== harness ||
        entry.model !== model || !isCatalogId(model)) throw new ActionFailureError('executionAccountUnavailable')
    return { subscription: null, credits: { model } }
  }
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
  if (!subscription && !input.localLogin) return keyed
  // nativeRunBinding admits only the run owner's account. An unbound local CLI
  // may still use its login when that owner has a current offer for the model.
  const provider = harness === 'codex' ? 'codex' : 'claude'
  const { rows: [offer] } = await query.query<{ quota: unknown }>(`SELECT quota FROM byos_connections
    WHERE "ownerId"=$1 AND provider=$2 AND state='connected' AND paused=false
      AND ($4::uuid IS NULL OR (id=$4::uuid AND epoch=$5::bigint))
      AND ${jsonbTextSql('"modelCatalog"', 'revision')}=epoch::text AND "modelCatalog"->'models' ? $3 LIMIT 1`,
    [ownerId, provider, model, subscription?.connectionId ?? null, subscription?.connectionRevision ?? null])
  if (!offer) return keyed
  // Unknown allowance stays with the subscription until the execution check.
  if (input.localLogin || subscriptionAvailability(offer.quota, model, provider).status !== 'exhausted') return kept
  return await apiKeyAfterQuota(query, ownerId) ? keyed : kept
}

/** A quota retry can only use a key serving the frozen model literally. */
export async function quotaFallbackApiKey(query: Query, input: {
  ownerId: string; workspaceId: string; harness: string; model?: string; keyId?: string; effort?: ModelRoutingEffort
}): Promise<QuotaApiKey | undefined> {
  const { ownerId, workspaceId, harness, model } = input
  if (!model || (harness !== 'codex' && harness !== 'claude_code')) return undefined
  const key = (await runKeys(query, ownerId, workspaceId, harness)).find(key => (!input.keyId || input.keyId === key.id) &&
    key.models.includes(model) && (!input.effort || apiKeyCapabilities(key, model).efforts.includes(input.effort)))
  if (key) return { keyId: key.id, model, provider: key.provider, name: key.name, last4: key.last4 }
}

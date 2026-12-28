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

async function subscriptionOffers(query: Query, ownerId: string, harness: ApiKeyHarness, model: string, subscription: Binding | null) {
  // nativeBinding already authorized the selected credential for this run. A
  // teammate's subscription is still owned by that teammate: checking only
  // the borrower's accounts would silently turn it into a paid Key run.
  const { rowCount } = await query.query(`SELECT 1 FROM byos_connections WHERE "ownerId"=$1 AND provider=$2 AND state='connected' AND paused=false
    AND ($4::uuid IS NULL OR (id=$4::uuid AND epoch=$5::bigint))
    AND "modelCatalog"->>'revision'=epoch::text AND "modelCatalog"->'models' ? $3 LIMIT 1`,
    [subscription?.ownerId ?? ownerId, harness === 'codex' ? 'codex' : 'claude', model, subscription?.connectionId ?? null, subscription?.connectionRevision ?? null])
  return Boolean(rowCount)
}

/** Connected, not paused, on the binding's revision: what a subscription run can be leased now. */
async function subscriptionState(query: Query, binding: Binding, harness: string, model: string): Promise<'usable' | 'exhausted' | 'unusable'> {
  const { rows: [row] } = await query.query<{ state: string; paused: boolean; epoch: string; quota: unknown }>(
    'SELECT state,paused,epoch,quota FROM byos_connections WHERE id=$1 AND "ownerId"=$2', [binding.connectionId, binding.ownerId])
  if (!row || row.state !== 'connected' || row.paused || Number(row.epoch) !== binding.connectionRevision) return 'unusable'
  // Unknown allowance stays with the subscription for the execution check;
  // only an applicable, fresh exhausted window authorizes a paid fallback.
  return subscriptionAvailability(row.quota, model, harness === 'codex' ? 'codex' : 'claude').status === 'exhausted' ? 'exhausted' : 'usable'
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
    if (input.selection) return { subscription: null }
  }
  const key = keys.find(key => key.models.includes(model))
  // A qualified ID can name a preset's native model only after literal matches.
  if (!subscription && isCatalogId(model) && (!key || keyId)) {
    const native = model.slice(model.indexOf('/') + 1)
    const preset = keys.find(key => (!keyId || key.id === keyId) && key.models.includes(native) && presetCatalogId(key.provider, native) === model)
    if (preset) return { subscription: null, apiKey: { keyId: preset.id, model: native } }
    return keyId ? kept : { subscription: null, credits: { model } }
  }
  if (!key) return kept
  const keyed = { subscription: null, apiKey: { keyId: key.id, model } }
  if (!await subscriptionOffers(query, ownerId, harness, model, subscription)) return keyed
  if (input.localLogin) return kept
  if (!subscription) return keyed
  const state = await subscriptionState(query, subscription, harness, model)
  if (state === 'usable' || (state === 'exhausted' && !await apiKeyAfterQuota(query, ownerId))) return kept
  return keyed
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

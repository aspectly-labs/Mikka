import 'server-only'
import type { Pool, PoolClient } from 'pg'
import type { HarnessInfo } from '@mikka/protocol/harness'
import { ActionFailureError } from './action-error'
import { cloudModelSupport, type CloudModelState } from './cloud-template-models'
import { deviceOnlineStates } from './device-presence'
import { deviceSchedulingView, type SchedulingNode } from './device-scheduling'
import { providerHealthStates, providerSourceKey } from './model-provider-health'
import type { ModelRoutingEffort, ModelServiceTier, ModelSpeedMode } from './model-routing'
import { hasStaleOfficialAllowance, shownSubscriptionAvailability, subscriptionAvailability } from './subscription-quota'
import {
  agentsByOffer,
  deviceModel,
  effectiveAgentHarness,
  entriesForAgent,
  entryKey,
  offerKey,
  placeStage,
  planDispatch,
  whyNoDevice,
  type CredentialState,
  type DeviceStage,
  type NoDeviceWhy,
  type OrderCandidate,
  type OrderEntry,
  type OrderHarness,
  type PoolDevice,
  type RunLocation,
  type StoredEntry,
} from './model-order-plan'
import { catalogIdFor, type CatalogModel } from './model-catalog'
import {
  orderCandidatesWith,
  readOrderWith,
  selectedOrderCandidatesWith,
  type ModelCandidateSnapshot,
  type OrderScope,
} from './model-order-candidates'
import { changeOrderWith, type OrderChange } from './model-order-mutations'

export {
  creditsModelSpeedModes,
  jsonBoolMap,
  liveCatalogIndex,
  personalRunDefaults,
  type ModelCandidateSnapshot,
  type OrderScope,
} from './model-order-candidates'
export type { OrderChange } from './model-order-mutations'
export { displayModelOrder } from './model-order-plan'

export function gatewayEntryFor(catalog: ReadonlyMap<string, CatalogModel>, model: string, provider: string): CatalogModel | undefined {
  const id = catalogIdFor(model)
  if (!id) return undefined
  const entry = catalog.get(id)
  if (!entry) return undefined
  const directMatch = (provider === 'openai' && entry.vendor === 'openai')
    || ((provider === 'anthropic' || provider === 'claude') && entry.vendor === 'anthropic')
    || (provider === 'custom' && model.includes('/'))
  return directMatch ? entry : undefined
}

export async function orderCandidates(query: Query, scope: OrderScope, cached: ModelCandidateSnapshot = {}) {
  return (await orderCandidatesWith(query, scope, gatewayEntryFor, cached)).candidates
}

export function selectedOrderCandidates(query: Query, scope: OrderScope, entry: OrderEntry) {
  return selectedOrderCandidatesWith(query, scope, entry, gatewayEntryFor)
}

export function readOrder(query: Query, scope: OrderScope, candidates?: (OrderCandidate & { provider: string })[]) {
  return readOrderWith(query, scope, gatewayEntryFor, candidates)
}

export function changeOrder(pool: Pool, scope: OrderScope, change: OrderChange): Promise<void> {
  return changeOrderWith(pool, scope, change, gatewayEntryFor)
}

/**
 * 模型与订阅 › 优先使用的模型 and 运行位置 (decision 2026-11-02-1400), per
 * person and workspace: what dispatch reads (lib/model-dispatch.ts) and what
 * the page shows and edits. Candidates are only what the person actually
 * has here: each connected subscription's catalogue (the models its account
 * reported) and each usable API key's /models list. An untouched list is the
 * default preference over those candidates (`defaultOrderByAgent`), never stored
 * until the person changes it.
 */
type Query = Pick<Pool | PoolClient, 'query'>

/** One allowed model as the page shows it. */
export interface OrderRow extends Omit<OrderEntry, 'source'> {
  source: StoredEntry['source']
  /** The subscription's provider or the key's provider, for its mark and label. */
  provider: string
  /** The Agents this model and credential can run on: one, or both for a DeepSeek or Kimi key (the row's Agent menu). */
  agents: OrderHarness[]
  /** Why it cannot run now, or null when it can. noDevice when no place of 运行位置 runs it, with what the closest computer lacks. */
  block: null
    | { reason: 'checking' | 'quota' | 'expired' | 'paused' | 'missing' | 'removed' | 'modelGone' | 'keyRefused' | 'balance' | 'providerUnavailable'; resetsAt?: string | null }
    | { reason: 'noDevice'; device: NoDeviceWhy }
}

export interface OrderView {
  sponsoredTasksAvailable?: true
  /** Actual dispatch rank and availability, from the same planner as new runs. */
  dispatchOrder?: SchedulingNode[]
  location: RunLocation
  customized: boolean
  autoModelRouting: boolean
  /** 优先使用的 Harness: which Harness's own list is shown and tried first. */
  preferredHarness: OrderHarness
  /** Default reasoning effort selected in Settings > Models (BoardUI ModelPicker EffortSlider). */
  defaultEffort: ModelRoutingEffort
  /** Default serving speed tier selected in Settings > Models (Capy Fast mode / Ultrafast). */
  defaultServiceTier: ModelServiceTier
  /** Connected subscriptions and usable API keys here: none means 优先使用的模型 says to connect one (C8). */
  credentials: number
  entries: OrderRow[]
  candidates: (OrderCandidate & { provider: string; added: boolean; speedModes?: readonly ModelSpeedMode[]; capabilities?: import('./model-capabilities').ModelCapabilities })[]
  /** Devices that take part (参与调度 on). */
  devices: number
  /** 云端: the person's own E2B cloud would take a run now. */
  cloudReady: boolean
  cloudModels: Record<string, CloudModelState>
  /**
   * The 运行位置 chain, in dispatch order: 云端 (only when it is the location), then servers,
   * then computers, each device with how far it is from taking a run and why not.
   */
  places: { cloud: 'ready' | 'noKey' | null; devices: { id: string; name: string; server: boolean; stage: DeviceStage; lastSeenAt: number | null }[] }
  /** 会先用: where a new run would go now, by the same plan as dispatch; null when nowhere. */
  first: { kind: 'cloud' } | { kind: 'device'; id: string; name: string; server: boolean } | null
  /** Devices that can run the same list now, including credential readiness. */
  readyDeviceIds: string[]
}

/** The prompt's display facts; never a model admission or dispatch authority. */
export type OrderContextView = Pick<OrderView, 'location' | 'preferredHarness' | 'entries' | 'cloudReady' | 'cloudModels'> & {
  candidates: Omit<OrderView['candidates'][number], 'capabilities'>[]
}

export type RefreshOrderQuota = (scope: OrderScope, connectionId: string, signal: AbortSignal, credentialOwnerId?: string) => Promise<void>
const quotaRefreshes = new WeakMap<Query, Map<string, Promise<void>>>()
const refreshOrderQuota = (_query: Query): RefreshOrderQuota => async (scope, connectionId, signal, credentialOwnerId = scope.ownerId) => {
  const service = (await import('./subscription-runtime')).subscriptionRuntime()
  await service.member(scope.ownerId, scope.workspaceId)
  await service.workspace(credentialOwnerId, scope.workspaceId)
  if (credentialOwnerId !== scope.ownerId) throw new ActionFailureError('executionAccountUnavailable')
  await service.allowance(credentialOwnerId, connectionId, signal)
}

/** Each entry's credential, read now. Dispatch refreshes missing/stale allowance
 * once per connection; a final cloud claim can require a fresh usage check.
 * Settings can request a projection only. */
export async function credentialStates(query: Query, scope: OrderScope, entries: readonly OrderEntry[], candidates: readonly (OrderCandidate & { provider: string; credentialOwnerId?: string })[], now?: number, options: { probe?: boolean | 'always'; refresh?: RefreshOrderQuota; display?: boolean; deferStaleQuota?: true } = {}) {
  let checkedAt = now ?? Date.now()
  const available = new Set(candidates.map(entryKey))
  // Subscriptions whose account catalogue lists anything: only those can say a model has gone away.
  const listing = new Set(candidates.flatMap(candidate => candidate.source.kind === 'subscription' ? [candidate.source.connectionId] : []))
  const wanted = new Set(entries.map(entryKey))
  const authorizedCandidates = candidates.filter(candidate => wanted.has(entryKey(candidate)))
  const connectionIds = [...new Set(entries.flatMap(entry => entry.source.kind === 'subscription' ? [entry.source.connectionId] : []))]
  // Owners come only from the server's authorized candidates, never the
  // browser's stored order/source. The database verifies each (id, owner) pair.
  const owners = new Map(connectionIds.map(id => [id, scope.ownerId]))
  for (const candidate of candidates) if (candidate.source.kind === 'subscription' && connectionIds.includes(candidate.source.connectionId)) owners.set(candidate.source.connectionId, candidate.credentialOwnerId ?? scope.ownerId)
  // Any authorized candidate of a listed key, not only the listed model's: a key whose /models dropped that model is
  // still read, so the row can say 账号已不提供 rather than 未连接或不可用.
  const entryKeys = new Set(entries.flatMap(entry => entry.source.kind === 'api_key' ? [entry.source.keyId] : []))
  const keyOwners = new Map(candidates.flatMap(candidate => candidate.source.kind === 'api_key' && entryKeys.has(candidate.source.keyId)
    ? [[candidate.source.keyId, candidate.credentialOwnerId ?? scope.ownerId] as const] : []))
  const readConnections = async () => {
    const authorized = [] as [string, string][]
    for (const [id, owner] of owners) if (owner === scope.ownerId) authorized.push([id, owner])
    return new Map((authorized.length ? (await query.query<{ id: string; ownerId: string; state: string; paused: boolean; quota: unknown; provider: 'claude' | 'codex'; epoch: string; removed: boolean }>(
      'SELECT c.id::text AS id,c."ownerId",c.state,c.paused,c.quota,c.provider,c.epoch::text AS epoch,c."removedAt" IS NOT NULL AS removed FROM byos_connections c JOIN unnest($1::text[],$2::text[]) AS authorized(id,owner) ON c.id::text=authorized.id AND c."ownerId"=authorized.owner', [authorized.map(([id]) => id), authorized.map(([, owner]) => owner)])).rows : []).map(row => [row.id, row]))
  }
  let connections = await readConnections()
  if (options.probe !== false) {
    const pending = quotaRefreshes.get(query) ?? new Map<string, Promise<void>>()
    quotaRefreshes.set(query, pending)
    await Promise.all([...connections.values()].filter(row => row.state === 'connected' && !row.paused && entries.some(entry =>
      entry.source.kind === 'subscription' && entry.source.connectionId === row.id && available.has(entryKey(entry))
      && (options.probe === 'always' || subscriptionAvailability(row.quota, entry.model, row.provider, checkedAt).status === 'checking'))).map(row => {
      const key = `${scope.ownerId}:${scope.workspaceId}:${row.ownerId}:${row.id}:${row.epoch}`
      let refresh = pending.get(key)
      if (!refresh) {
        // boundary-fallback: best-effort quota probe never blocks reading stored connection state
        refresh = (options.refresh ?? refreshOrderQuota(query))(scope, row.id, AbortSignal.timeout(15_000), row.ownerId).catch(() => undefined).finally(() => { pending.delete(key) })
        pending.set(key, refresh)
      }
      return refresh
    }))
    // Disconnect, pause and reconnect win over the asynchronous provider read.
    connections = await readConnections()
    checkedAt = now ?? Date.now()
  }
  const { memberCredentialsAllowedSql } = await import('./personal-policy')
  const keys = new Map((keyOwners.size ? (await query.query<{ id: string; modelsError: string | null; provider: string }>(
    `SELECT k.id::text AS id,k."modelsError",k.provider FROM model_api_keys k
      JOIN unnest($1::text[],$2::text[]) AS authorized(id,owner) ON k.id::text=authorized.id AND COALESCE(k."ownerId",k."workspaceId"::text)=authorized.owner
      WHERE (k."ownerId"=$3 AND ${memberCredentialsAllowedSql('$4')}) OR k."workspaceId"::text=$4`,
    [[...keyOwners.keys()], [...keyOwners.values()], scope.ownerId, scope.workspaceId])).rows : []).map(row => [row.id, row]))
  const health = await providerHealthStates(query, scope, authorizedCandidates, checkedAt)
  const states = new Map<string, { credential: CredentialState; provider: string; quotaCheckPending?: true }>()
  for (const entry of entries) {
    // A Mikka 额度 model runs through the model gateway, which charges or refuses
    // each request itself (decision 2026-11-15-2000).
    if (entry.source.kind === 'credits') { states.set(entry.id, { credential: { usable: true }, provider: 'mikka' }); continue }
    if (entry.source.kind === 'subscription') {
      const row = connections.get(entry.source.connectionId)
      const provider = row?.provider ?? (entry.harness === 'codex' ? 'codex' : 'claude')
      // Only the settings page shows a reading up to 15 minutes old; dispatch, Profiles and fallback keep the 60 s rule.
      const availability = (options.display ? shownSubscriptionAvailability : subscriptionAvailability)(row?.quota, entry.model, provider, checkedAt)
      const credential: CredentialState = !row ? { usable: false, reason: 'missing' }
        : row.removed ? { usable: false, reason: 'removed' }
        : row.state === 'reconnect_required' ? { usable: false, reason: 'expired' }
          : row.paused ? { usable: false, reason: 'paused' }
            : row.state !== 'connected' ? { usable: false, reason: 'missing' }
              : !available.has(entryKey(entry)) ? { usable: false, reason: listing.has(entry.source.connectionId) ? 'modelGone' : 'missing' }
              : health.get(providerSourceKey(entry.source)) ?? health.get(entryKey(entry)) ?? (
                availability.status === 'exhausted' ? { usable: false, reason: 'quota', resetsAt: availability.resetsAt }
                : availability.status === 'checking' ? { usable: false, reason: 'checking' }
                : { usable: true })
      // Keep the credential refused. Only the group intent's read-only planner
      // can defer this specific stale allowance; admission still refreshes it.
      const quotaCheckPending = options.probe === false && options.deferStaleQuota && !credential.usable && credential.reason === 'checking'
        && hasStaleOfficialAllowance(row?.quota, entry.model, provider, checkedAt)
      states.set(entry.id, { credential, provider, ...(quotaCheckPending ? { quotaCheckPending: true as const } : {}) })
    } else {
      const row = keys.get(entry.source.keyId)
      const keyId = entry.source.keyId
      const credential: CredentialState = !row ? { usable: false, reason: 'missing' }
        : row.modelsError === 'invalid' ? { usable: false, reason: 'keyRefused' }
        // The provider's /models still answers, without this one (重新获取模型): kept in the list, marked.
        : !available.has(entryKey(entry)) ? { usable: false, reason: candidates.some(candidate => candidate.source.kind === 'api_key' && candidate.source.keyId === keyId) ? 'modelGone' : 'missing' }
          : health.get(providerSourceKey(entry.source)) ?? health.get(entryKey(entry)) ?? { usable: true }
      states.set(entry.id, { credential, provider: row?.provider ?? 'custom' })
    }
  }
  return states
}

/** An explicit Settings retry. A connection id identifies a currently allowed
 * candidate, never grants ownership or access to an arbitrary credential. */
export async function checkOrderQuota(query: Query, scope: OrderScope, connectionId: string, refresh?: RefreshOrderQuota): Promise<OrderView> {
  const candidates = await orderCandidates(query, scope)
  const order = await readOrder(query, scope, candidates)
  const allowed = new Set(candidates.map(entryKey))
  const entries = order.entries.filter(entry => entry.source.kind === 'subscription' && entry.source.connectionId === connectionId && allowed.has(entryKey(entry)))
  if (!entries.length) throw new ActionFailureError('executionAccountUnavailable')
  await credentialStates(query, scope, entries, candidates, undefined, { refresh })
  return orderView(query, scope)
}

/**
 * The person's own local devices as dispatch sees them; 参与调度 is `enabled`.
 * A run not yet ended counts toward its device's load (pickDevice).
 */
export async function poolDevices(query: Query, ownerId: string): Promise<(PoolDevice & { lastSeenAt: number | null })[]> {
  const { rows } = await query.query<{ id: string; name: string; enabled: boolean; lastSeenAt: Date | null; sessionOpenedAt: Date | null; sessionClosedAt: Date | null; harnesses: HarnessInfo[] | null; deviceType: string | null; createdAt: Date; activeRuns: number }>(
    `SELECT d.id,d.name,d.enabled,d."lastSeenAt",d."sessionOpenedAt",d."sessionClosedAt",d.harnesses,d."deviceType",d."createdAt",
      (SELECT count(*)::int FROM agent_runs r WHERE r."deviceId"=d.id AND r.status IN ('queued','preparing','running','paused','waiting_input','finishing')) AS "activeRuns"
    FROM devices d WHERE d."ownerId"=$1 AND d.kind='local' AND d."removedAt" IS NULL ORDER BY d."lastSeenAt" DESC NULLS LAST,d.id`, [ownerId])
  const presence = deviceOnlineStates(rows)
  return rows.map(row => ({
    id: row.id, name: row.name, enabled: row.enabled, online: presence.get(row.id) ?? false, harnesses: row.harnesses ?? [],
    server: row.deviceType === 'server', activeRuns: row.activeRuns, joinedAt: row.createdAt.getTime(), lastSeenAt: row.lastSeenAt?.getTime() ?? null,
  }))
}

/** The page: credentials' candidates, the list with each entry's status, and 运行位置.
 * A display caller may share its own device read; execution/dispatch never consumes this projection. */
export function orderView(query: Query, scope: OrderScope, readDevices?: () => Promise<PoolDevice[]>): Promise<OrderView>
export function orderView(query: Query, scope: OrderScope, readDevices: (() => Promise<PoolDevice[]>) | undefined, projection: 'context'): Promise<OrderContextView>
export async function orderView(query: Query, scope: OrderScope, readDevices: () => Promise<PoolDevice[]> = () => poolDevices(query, scope.ownerId), projection?: 'context'): Promise<OrderView | OrderContextView> {
  const { candidates, gatewayCatalog } = await orderCandidatesWith(query, scope, gatewayEntryFor)
  const order = await readOrder(query, scope, candidates)
  const states = await credentialStates(query, scope, order.entries, candidates, Date.now(), { probe: false, display: true })
  const devices = await readDevices()
  const added = new Set(order.entries.map(entryKey))
  const agents = agentsByOffer(candidates)
  let credentials: number | undefined
  // Only Settings consumes this count. Prompt facts already derive their
  // credential kinds from the freshly authorized candidates above.
  if (projection !== 'context') {
    const { usableApiKeys } = await import('./model-api-keys')
    const { rows: connected } = await query.query<{ id: string }>(`SELECT id::text AS id FROM byos_connections WHERE "ownerId"=$1 AND state='connected'`, [scope.ownerId])
    const subscriptions = new Set([...connected.map(row => row.id), ...candidates.flatMap(candidate => candidate.source.kind === 'subscription' ? [candidate.source.connectionId] : [])])
    credentials = subscriptions.size + (await usableApiKeys(query, scope.ownerId, scope.workspaceId)).length
  }
  // 会先用 and the ready devices follow single-Agent dispatch for the selected Agent (decision 2026-11-17-1800).
  const viewHarness = effectiveAgentHarness(order.entries, order.preferredHarness)
  const runnable = entriesForAgent(order.entries, viewHarness)
  const ready = order.location === 'cloud' && await (await import('./rule-dispatch')).cloudReady(query, { ...scope, botId: null, harness: runnable[0]?.harness ?? viewHarness })
  const credential = (entry: OrderEntry) => states.get(entry.id)?.credential ?? { usable: false, reason: 'missing' } as const
  // 会先用: what dispatch would pick for a new run now, from the same plan.
  const cloudModels = Object.fromEntries(order.entries.map(entry => [entry.id, cloudModelSupport(entry)]))
  const plan = planDispatch({ entries: runnable, harness: viewHarness, location: order.location, devices, credential, cloudReady: ready, cloudModel: entry => cloudModels[entry.id] })
  const firstDevice = plan.kind === 'device' ? devices.find(device => device.id === plan.deviceId) : undefined
  const menuCandidates = candidates.map(candidate => ({ ...candidate, added: added.has(entryKey(candidate)) }))
  const context: OrderContextView = {
    location: order.location,
    preferredHarness: order.preferredHarness,
    cloudReady: ready,
    cloudModels,
    entries: order.entries.map(entry => {
      const state = states.get(entry.id)!
      // 云端 that runs takes every model; otherwise a server or a computer must.
      const block: OrderRow['block'] = !state.credential.usable ? { reason: state.credential.reason, ...(state.credential.resetsAt ? { resetsAt: state.credential.resetsAt } : {}) }
        : !(ready && cloudModels[entry.id] === 'ready') && !devices.some(device => deviceModel(device, entry)) ? { reason: 'noDevice', device: whyNoDevice(devices, entry) } : null
      return { ...entry, provider: state.provider, agents: agents.get(offerKey(entry)) ?? [entry.harness], block }
    }),
    candidates: menuCandidates,
  }
  if (projection === 'context') return context
  const usable = runnable.filter(entry => credential(entry).usable)
  // Settings › Models adapts its level and speed controls to each model, from the same resolver the chat uses.
  const capabilityOf = candidates.length ? await (await import('./model-capabilities-server')).modelCapabilityReader(query,
    candidates.flatMap(candidate => candidate.source.kind === 'subscription' ? [candidate.source.connectionId] : []), gatewayCatalog) : undefined
  const settingsCandidates = capabilityOf ? menuCandidates.map(candidate => ({ ...candidate, capabilities: candidate.source.kind === 'subscription'
    ? capabilityOf({ source: 'subscription', connectionId: candidate.source.connectionId, provider: candidate.provider, modelId: candidate.model })
    : capabilityOf({ source: 'byok', provider: candidate.provider, responsesApi: candidate.responsesApi, modelId: candidate.model, ...(candidate.speedModes ? { advertisedSpeedModes: candidate.speedModes } : {}) }) })) : []
  return {
    dispatchOrder: deviceSchedulingView({ location: order.location, entries: runnable, devices, credential, cloudReady: ready, cloudModel: entry => cloudModels[entry.id] }),
    location: order.location,
    customized: order.customized,
    autoModelRouting: order.autoModelRouting,
    preferredHarness: order.preferredHarness,
    defaultEffort: order.defaultEffort,
    defaultServiceTier: order.defaultServiceTier,
    credentials: credentials!,
    devices: devices.filter(device => device.enabled).length,
    cloudReady: ready,
    cloudModels,
    places: {
      cloud: order.location === 'cloud' ? ready ? 'ready' : 'noKey' : null,
      devices: [...devices].sort((a, b) => Number(b.server) - Number(a.server)).map(device => {
        const lastSeenAt = device.lastSeenAt instanceof Date ? device.lastSeenAt.getTime() : typeof device.lastSeenAt === 'number' ? device.lastSeenAt : Date.parse(device.lastSeenAt ?? '')
        return { id: device.id, name: device.name, server: device.server,
          stage: placeStage(device, usable, viewHarness), lastSeenAt: Number.isFinite(lastSeenAt) ? lastSeenAt : null }
      }),
    },
    first: plan.kind === 'cloud' ? { kind: 'cloud' } : firstDevice ? { kind: 'device', id: firstDevice.id, name: firstDevice.name, server: firstDevice.server } : null,
    readyDeviceIds: devices.filter(device => planDispatch({ entries: runnable, location: 'local', devices: [device], credential, cloudReady: false }).kind === 'device').map(device => device.id),
    entries: context.entries,
    candidates: settingsCandidates,
  }
}

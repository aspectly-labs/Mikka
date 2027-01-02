import 'server-only'
import type { Pool, PoolClient } from 'pg'
import type { HarnessInfo } from '@mikka/protocol/harness'
import { ActionFailureError } from './action-error'
import { cloudModelSupport, type CloudModelState } from './cloud-template-models'
import { defaultModelConfigured } from './default-model-config'
import { deviceOnlineStates } from './device-presence'
import { deviceSchedulingView, type SchedulingNode } from './device-scheduling'
import { providerHealthStates, providerSourceKey } from './model-provider-health'
import { accountDisplayLabels, maskedKeyLabel } from './model-account-labels'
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
import { orderCandidates, readOrder, type OrderScope } from './model-order-candidates'
import { bestEffortCleanup } from '@/lib/primitives/cleanup'

export {
  orderCandidates,
  selectedOrderCandidates,
  readOrder,
  personalRunDefaults,
  type ModelCandidateSnapshot,
  type OrderScope,
} from './model-order-candidates'
export { changeOrder, type OrderChange } from './model-order-mutations'
export { displayModelOrder } from './model-order-plan'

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
    | Omit<Extract<CredentialState, { usable: false }>, 'usable'>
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
  candidates: (OrderCandidate & { provider: string; credentialOwnerId: string; workerCloudAvailable: boolean; accountLabel?: string; added: boolean; speedModes?: readonly ModelSpeedMode[]; capabilities?: import('./model-capabilities').ModelCapabilities })[]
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
  /** Explicit thread choices, independent of the account's automatic dispatch preference. */
}

/** The prompt's display facts; never a model admission or dispatch authority. */
export type OrderContextView = Pick<OrderView, 'location' | 'preferredHarness' | 'entries' | 'cloudReady' | 'cloudModels'> & {
  candidates: Omit<OrderView['candidates'][number], 'capabilities' | 'speedModes' | 'workerCloudAvailable'>[]
}

export type RefreshOrderQuota = (scope: OrderScope, connectionId: string, signal: AbortSignal) => Promise<void>
const quotaRefreshes = new WeakMap<Query, Map<string, Promise<void>>>()
const refreshOrderQuota: RefreshOrderQuota = async (scope, connectionId, signal) => {
  const service = (await import('./subscription-runtime')).subscriptionRuntime()
  await service.workspace(scope.ownerId, scope.workspaceId)
  await service.allowance(scope.ownerId, connectionId, signal)
}

/** Each entry's credential, read now. Dispatch refreshes missing/stale allowance
 * once per connection; a final cloud claim can require a fresh usage check.
 * Settings can request a projection only. */
export async function credentialStates(query: Query, scope: OrderScope, entries: readonly OrderEntry[], candidates: readonly (OrderCandidate & { provider: string; keyOwnerId?: string })[], now?: number, options: { probe?: boolean | 'always'; refresh?: RefreshOrderQuota; display?: boolean; deferStaleQuota?: true } = {}) {
  let checkedAt = now ?? Date.now()
  const available = new Set(candidates.map(entryKey))
  // Subscriptions whose account catalogue lists anything: only those can say a model has gone away.
  const listing = new Set(candidates.flatMap(candidate => candidate.source.kind === 'subscription' ? [candidate.source.connectionId] : []))
  const wanted = new Set(entries.map(entryKey))
  const authorizedCandidates = candidates.filter(candidate => wanted.has(entryKey(candidate)))
  const connectionIds = [...new Set(entries.flatMap(entry => entry.source.kind === 'subscription' ? [entry.source.connectionId] : []))]
  // Any authorized candidate of a listed key, not only the listed model's: a key whose /models dropped that model is
  // still read, so the row can say 账号已不提供 rather than 未连接或不可用.
  const entryKeys = new Set(entries.flatMap(entry => entry.source.kind === 'api_key' ? [entry.source.keyId] : []))
  const keyOwners = new Map(candidates.flatMap(candidate => candidate.source.kind === 'api_key' && entryKeys.has(candidate.source.keyId)
    ? [[candidate.source.keyId, candidate.keyOwnerId ?? scope.ownerId] as const] : []))
  const { memberCredentialsAllowedSql, runMayUseCredentialSql } = await import('./personal-policy')
  const readConnections = async () => new Map((connectionIds.length ? (await query.query<{ id: string; state: string; paused: boolean; quota: unknown; provider: 'claude' | 'codex'; epoch: string; removed: boolean }>(
    `SELECT c.id::text AS id,c.state,c.paused,c.quota,c.provider,c.epoch::text AS epoch,c."removedAt" IS NOT NULL AS removed
      FROM byos_connections c WHERE c.id::text=ANY($1) AND ${runMayUseCredentialSql('c."ownerId"', '$2', '$3')}`,
    [connectionIds, scope.ownerId, scope.workspaceId])).rows : []).map(row => [row.id, row]))
  let connections = await readConnections()
  const probes = options.probe === false ? [] : [...connections.values()].filter(row => row.state === 'connected' && !row.paused && authorizedCandidates.some(entry =>
    entry.source.kind === 'subscription' && entry.source.connectionId === row.id
    && (options.probe === 'always' || subscriptionAvailability(row.quota, entry.model, row.provider, checkedAt).status === 'checking')))
  if (probes.length) {
    const pending = quotaRefreshes.get(query) ?? new Map<string, Promise<void>>()
    quotaRefreshes.set(query, pending)
    await Promise.all(probes.map(row => {
      const key = `${scope.ownerId}:${scope.workspaceId}:${row.id}:${row.epoch}`
      let refresh = pending.get(key)
      if (!refresh) {
        refresh = bestEffortCleanup(
          'model-order.refreshQuota',
          () => (options.refresh ?? refreshOrderQuota)(scope, row.id, AbortSignal.timeout(15_000)),
          { connectionId: row.id },
        ).finally(() => { pending.delete(key) })
        pending.set(key, refresh)
      }
      return refresh
    }))
    // Disconnect, pause and reconnect win over the asynchronous provider read.
    connections = await readConnections()
    checkedAt = now ?? Date.now()
  }
  const keys = new Map((keyOwners.size ? (await query.query<{ id: string; modelsError: string | null; provider: string }>(
    `SELECT k.id::text AS id,k."modelsError",k.provider FROM model_api_keys k
      JOIN unnest($1::text[],$2::text[]) AS authorized(id,owner) ON k.id::text=authorized.id AND COALESCE(k."ownerId",k."workspaceId"::text)=authorized.owner
      WHERE (k."ownerId"=$3 AND ${memberCredentialsAllowedSql('$4')}) OR k."workspaceId"::text=$4`,
    [[...keyOwners.keys()], [...keyOwners.values()], scope.ownerId, scope.workspaceId])).rows : []).map(row => [row.id, row]))
  // Claim admission requires the same gateway for key and credits runs. Subscriptions have their own broker.
  const gateway: CredentialState = defaultModelConfigured() ? { usable: true } : { usable: false, reason: 'gatewayNotConfigured' }
  const health = await providerHealthStates(query, scope, authorizedCandidates, checkedAt)
  const states = new Map<string, { credential: CredentialState; provider: string; quotaCheckPending?: true }>()
  for (const entry of entries) {
    // A Mikka 额度 model runs through the model gateway, which charges or refuses
    // each request itself (decision 2026-11-15-2000).
    if (entry.source.kind === 'local_cli') { states.set(entry.id, { credential: { usable: false, reason: 'missing' }, provider: 'local_cli' }); continue }
    if (entry.source.kind === 'credits') { states.set(entry.id, { credential: gateway, provider: 'mikka' }); continue }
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
          : health.get(providerSourceKey(entry.source)) ?? health.get(entryKey(entry)) ?? gateway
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

/** Only the authenticated owner's settings and model pickers get labels.
 * The names and suffixes are display text, never credential selectors. */
export async function modelAccountLabels(query: Query, scope: OrderScope) {
  const { usableApiKeys } = await import('./model-api-keys')
  const { rows } = await query.query<{ id: string; accountLabel: string | null }>(
    `SELECT id::text AS id,"accountLabel" FROM byos_connections WHERE "ownerId"=$1 AND state='connected'`, [scope.ownerId])
  const keys = await usableApiKeys(query, scope.ownerId, scope.workspaceId)
  return accountDisplayLabels([
    ...rows.map(row => ['subscription:' + row.id, row.accountLabel] as const),
    ...keys.map(key => ['api_key:' + key.id, maskedKeyLabel(key)] as const),
  ])
}

/** A Worker's explicit location is independent of the account's preferred
 * location. Only a configured provider and supported image may be offered. */
export async function workerCloudAvailable(query: Query, scope: OrderScope, entry: Pick<OrderEntry,'harness'|'model'|'source'>) {
  const { cloudReady } = await import('./rule-dispatch')
  const target = {...scope,botId:null,harness:entry.harness}
  if (cloudModelSupport(entry,'task')==='ready' && await cloudReady(query,target,'task')) return true
  const { taskProviderSelectionConfigured } = await import('./cloud-computer/task-provider-admission')
  return taskProviderSelectionConfigured(scope.workspaceId) && cloudModelSupport(entry,'cloudflare_task')==='ready' &&
    await cloudReady(query,target,'cloudflare_task')
}

/** The page: credentials' candidates, the list with each entry's status, and 运行位置.
 * A display caller may share its own device read; execution/dispatch never consumes this projection. */
export function orderView(query: Query, scope: OrderScope, readDevices?: () => Promise<PoolDevice[]>): Promise<OrderView>
export function orderView(query: Query, scope: OrderScope, readDevices: (() => Promise<PoolDevice[]>) | undefined, projection: 'context'): Promise<OrderContextView>
export async function orderView(query: Query, scope: OrderScope, readDevices: () => Promise<PoolDevice[]> = () => poolDevices(query, scope.ownerId), projection?: 'context'): Promise<OrderView | OrderContextView> {
  const candidates = await orderCandidates(query, scope, { includeSubscriptionCapabilities: projection !== 'context' })
  const order = await readOrder(query, scope, candidates)
  const states = await credentialStates(query, scope, order.entries, candidates, Date.now(), { probe: false, display: true })
  const devices = await readDevices()
  const added = new Set(order.entries.map(entryKey))
  const agents = agentsByOffer(candidates)
  const accountLabels = projection === 'context' ? undefined : await modelAccountLabels(query, scope)
  // Automatic dispatch keeps its single-Agent policy. The thread picker can also select another Agent explicitly.
  const viewHarness = effectiveAgentHarness(order.entries, order.preferredHarness)
  const runnable = entriesForAgent(order.entries, viewHarness)
  const ready = order.location === 'cloud' && await (await import('./rule-dispatch')).cloudReady(query, { ...scope, botId: null, harness: runnable[0]?.harness ?? viewHarness })
  const credential = (entry: OrderEntry) => states.get(entry.id)?.credential ?? { usable: false, reason: 'missing' } as const
  // 会先用: what dispatch would pick for a new run now, from the same plan.
  const cloudModels = Object.fromEntries(order.entries.map(entry => [entry.id, cloudModelSupport(entry)]))
  const plan = planDispatch({ entries: runnable, harness: viewHarness, location: order.location, devices, credential, cloudReady: ready, cloudModel: entry => cloudModels[entry.id] })
  const firstDevice = plan.kind === 'device' ? devices.find(device => device.id === plan.deviceId) : undefined
  const menuCandidates = candidates.map(candidate => {
    const { capabilities: routeCapabilities, keyOwnerId, ...listed } = candidate
    const { source } = listed
    const accountLabel = accountLabels?.get(providerSourceKey(source))
    const capabilities = projection === 'context' ? undefined : routeCapabilities
    return {
      ...listed,
      credentialOwnerId: keyOwnerId ?? scope.ownerId,
      ...(accountLabel ? { accountLabel } : {}),
      added: added.has(entryKey(candidate)),
      ...(capabilities ? { capabilities } : {}),
      ...(capabilities?.speedModes.length ? { speedModes: capabilities.speedModes } : {}),
    }
  })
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
  // Template support is shared by a harness and credential kind. A BYOK
  // entry cannot inherit eligibility from an available subscription.
  const availability = new Map<string, Promise<boolean>>()
  const workerCandidates = await Promise.all(menuCandidates.map(async candidate => {
    const key = candidate.harness + ':' + candidate.source.kind
    const ready = availability.get(key) ?? workerCloudAvailable(query, scope, candidate)
    availability.set(key, ready)
    return { ...candidate, workerCloudAvailable: await ready }
  }))
  const usable = runnable.filter(entry => credential(entry).usable)
  const names = accountDisplayLabels(devices.map(device => [device.id, device.name] as const))
  const visibleDevices = devices.map(device => ({ ...device, name: names.get(device.id)! }))
  return {
    dispatchOrder: deviceSchedulingView({ location: order.location, entries: runnable, devices: visibleDevices, credential, cloudReady: ready, cloudModel: entry => cloudModels[entry.id] }),
    location: order.location,
    customized: order.customized,
    autoModelRouting: order.autoModelRouting,
    preferredHarness: order.preferredHarness,
    defaultEffort: order.defaultEffort,
    defaultServiceTier: order.defaultServiceTier,
    credentials: accountLabels!.size,
    devices: devices.filter(device => device.enabled).length,
    cloudReady: ready,
    cloudModels,
    places: {
      cloud: order.location === 'cloud' ? ready ? 'ready' : 'noKey' : null,
      devices: visibleDevices.slice().sort((a, b) => Number(b.server) - Number(a.server)).map(device => {
        const lastSeenAt = device.lastSeenAt instanceof Date ? device.lastSeenAt.getTime() : typeof device.lastSeenAt === 'number' ? device.lastSeenAt : Date.parse(device.lastSeenAt ?? '')
        return { id: device.id, name: device.name, server: device.server,
          stage: placeStage(device, usable, viewHarness), lastSeenAt: Number.isFinite(lastSeenAt) ? lastSeenAt : null }
      }),
    },
    first: plan.kind === 'cloud' ? { kind: 'cloud' } : firstDevice ? { kind: 'device', id: firstDevice.id, name: names.get(firstDevice.id)!, server: firstDevice.server } : null,
    entries: context.entries,
    candidates: workerCandidates,
  }
}

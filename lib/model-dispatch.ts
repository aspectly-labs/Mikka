import 'server-only'
import { stableIdentity } from '@/lib/stable-identity'
import { cloudModelSupport } from './cloud-template-models'
import type { Pool } from 'pg'
import { defaultAgentCopy } from './agent-copy'
import messages from '@/messages/zh-CN.json'
import type { SubscriptionPreflightFailure } from '@mikka/protocol/harness'
import { cloudReady } from './rule-dispatch'
import { byoE2BKeyEnabled } from './secrets/flag'
import { botModelPreference } from './bot-model-choice'
import { creditsModel } from './credits-models'
import { hostedModelEnabled } from './enabled-models'
import { safeErrorSummary } from './primitives/cleanup'
import { isCatalogId } from './model-catalog'
import { credentialStates, orderCandidates, selectedOrderCandidates, poolDevices, readOrder, type OrderScope, type RefreshOrderQuota } from './model-order'
import { effectiveAgentHarness, entriesForAgent, entryKey, sameModelSource, pickedModelEntries, planDispatch, whyNoDevice, type DispatchEntry, type NoDeviceWhy, type NothingReason, type OrderEntry, type OrderHarness, type PoolDevice, type RunLocation, type SkippedEntry, type WorkerHarness } from './model-order-plan'
import { modelRouteRejection, type ModelRouteRejection } from './model-route-rejection'
import { cyberAccessProgram, daybreakTierFor, parseDaybreakAccess, type CyberAccessProgram, type ModelCapabilities } from './model-capabilities'
import { codexDaybreakSupport } from './subscription-service-tier'
import type { ModelRoutingEffort, ModelSpeedMode } from './model-routing'
import { creditsCapabilities, subscriptionCapabilityReader } from './model-capabilities-server'
import type { TaskRunSettings } from './task-run-settings-schema'

/**
 * Where a new run goes and on which model (decision 2026-11-02-1400): the
 * thread's own model when the person picked one, else 优先使用的模型 in order;
 * the first that can run now. 云端 (the default) is the person's own E2B
 * machine, then a server, then a computer; 本地 a server, then a computer
 * (decision 2026-11-02-2330); among one kind the least busy (pickDevice). A run
 * the person put in the cloud (`location` cloud) goes nowhere else. Nothing can run: the
 * 没有能跑这个任务的模型 card with the reason. The plan is pure
 * (lib/model-order-plan.ts); this reads what it needs.
 *
 * A computer the person named (`deviceId`) fixes only where the run goes: the
 * model is chosen the same way, among what that computer can run. Nothing it
 * can run: the card says what it lacks; no other Agent is put in its place.
 */
/** Why nothing runs: the list's reasons, or the model the thread named (decision 2026-11-02-1400). */
export type DispatchNothingReason = NothingReason | 'cloudTemporarilyUnavailable' | 'notOffered' | 'namedDevice' | 'pickedNoDevice' | 'pickedUnavailable'
interface DispatchTarget<E extends DispatchEntry = DispatchEntry> {
  model: string
  /** A qualified request verified against the selected preset's own native ID. */
  matchedCatalogId?: string
  entry: E
  effort?: ModelRoutingEffort
  serviceTier?: ModelSpeedMode
  cyberAccessProgram?: CyberAccessProgram
  pro?: true
  quotaCheckPending?: true
}
export type ModelDispatch =
  | DispatchTarget<DispatchEntry> & { kind: 'device'; deviceId: string; agentId: string; subscriptionBindingId?: string }
  | DispatchTarget<OrderEntry> & { kind: 'cloud'; harness: OrderHarness; apiKey: boolean }
  | { kind: 'none'; reason: DispatchNothingReason; card: ReturnType<typeof modelUnavailableCard>; skipped?: SkippedEntry[] }

type ModelRequest = { harness: WorkerHarness; model?: string }

/** Qualified IDs are verified against the actual source. */
export async function modelNotAllowed(pool: Pool, scope: OrderScope, asked?: ModelRequest) {
  if (!asked?.model || isCatalogId(asked.model)) return null
  await new (await import('./execution-settings')).ExecutionSettings(pool).ensureCatalogues(scope)
  const { entries } = await readOrder(pool, scope)
  if (entries.some(entry => entry.harness === asked.harness && entry.model === asked.model)) return null
  return { error: 'modelNotAllowed' as const, asked, allowed: entries.map(({ harness, model }) => ({ harness, model })) }
}

type DispatchOptions = {
  cloudPurpose?: import('./cloud-template-models').CloudModelPurpose; refreshQuota?: RefreshOrderQuota
  /** Host-only placement constraint: the Agent is already chosen, but its model still follows preferences. */
  harness?: WorkerHarness
  /** Host-only continuation fence: a task never cycles through failed entries again. */
  excludeEntryKeys?: readonly string[]
  /** Provider recovery can try another model only on the already authorized source. */
  frozenSource?: OrderEntry['source']
  /** Host-only continuation constraint. Claim keeps the admitted Profile effort unless the target uses Pro. */
  frozenEffort?: ModelRoutingEffort
  /** Host-selected profile source; still verified against authorized candidates. */
  exactEntry?: DispatchEntry
  /** Candidate enumeration is read-only: bind only the selected Agent. */
  bindSubscription?: boolean
  probeQuota?: boolean
  skipCatalogueRefresh?: boolean
  /** Group intent only: never a dispatch option or a grant of fresh quota. */
  deferStaleQuota?: true
  /** An explicitly named physical Agent is never replaced by another one. */
  agentId?: string
  /** The cloud already failed to start this run: a server or a computer only. */
  withoutCloud?: boolean
  /** Host-verified request, never a model tool argument. */
  requestedModel?: TaskRunSettings['model']
}

function dispatchFilter({ excludeEntryKeys, frozenSource }: DispatchOptions) {
  const excluded = new Set(excludeEntryKeys)
  return (entry: Parameters<typeof entryKey>[0]) =>
    (!frozenSource || sameModelSource(frozenSource, entry.source)) && !excluded.has(entryKey(entry))
}

async function localCliTarget(pool: Pool, scope: OrderScope, exact: DispatchEntry, dependencies: DispatchOptions,
  asked?: ModelRequest | null, location?: RunLocation, deviceId?: string): Promise<ModelDispatch> {
  const { agentId, frozenEffort, requestedModel } = dependencies
  const unavailable = { kind: 'none', reason: 'notOffered', card: modelUnavailableCard('notOffered',
    { agent: HARNESS_NAMES[exact.harness], model: exact.model }) } as const
  if (location !== 'local' || !deviceId || !agentId || !dispatchFilter(dependencies)(exact) ||
      exact.harness !== dependencies.harness || asked?.harness !== exact.harness || asked.model !== exact.model ||
      (requestedModel && requestedModel.id !== exact.model)) return unavailable
  const { readLocalCliModels } = await import('./local-cli-models')
  const offers = await readLocalCliModels(pool, scope.ownerId, exact.harness, agentId, deviceId)
  const selected = offers.find(option => option.model === exact.model)
  const effort = frozenEffort ?? requestedModel?.effort ?? selected?.defaultEffort
  if (!selected || (effort && !selected.efforts.includes(effort))) return unavailable
  return { kind: 'device', deviceId, agentId, entry: { ...exact, id: agentId }, model: exact.model,
    ...(effort ? { effort } : {}) }
}

function namedDeviceUnavailable(devices: readonly PoolDevice[], wanted: OrderEntry): ModelDispatch {
  const device = whyNoDevice(devices, wanted)
  const named = { agent: HARNESS_NAMES[wanted.harness], model: wanted.model }
  if (device.why === 'notInstalled')
    return { kind: 'none', reason: 'namedDevice', card: modelUnavailableCard('namedDevice', { ...named, installed: false }) }
  return { kind: 'none', reason: 'noDevice', card: modelUnavailableCard('noDevice', { ...named, device }) }
}

async function resolveCodexPreferenceOverrides(
  pool: Pool,
  scope: OrderScope & { botId: string | null },
  entry: OrderEntry,
  model: string,
): Promise<{ pro: boolean; cyberProgram?: CyberAccessProgram }> {
  if (entry.source.kind !== 'subscription') {
    const keyId = entry.source.kind === 'api_key' ? entry.source.keyId : null
    const { rows: [row] } = await pool.query<{ pro: boolean; daybreak: unknown }>(
      `SELECT c.pro, CASE WHEN k.provider='openai' AND k."responsesApi" AND c.daybreak THEN k.daybreak END AS daybreak
         FROM bot_model_choices c LEFT JOIN model_api_keys k ON k.id=c."apiKeyId" AND k.id=$4
        WHERE c."ownerId"=$1 AND c."workspaceId"=$2 AND c."botKey"=$3
          AND (($4::uuid IS NULL AND c."creditsModel"=$5) OR (k.id=$4 AND c."apiKeyModel"=$5))`,
      [scope.ownerId, scope.workspaceId, scope.botId ?? 'coordinator', keyId, model])
    const tier = daybreakTierFor(parseDaybreakAccess(row?.daybreak), model)
    return { pro: row?.pro === true, ...(tier ? { cyberProgram: cyberAccessProgram(tier) } : {}) }
  }
  const { rows: [row] } = await pool.query<{ epoch: string; modelCatalog: unknown }>(
    `SELECT conn.epoch::text AS epoch, conn."modelCatalog" FROM bot_model_choices c
      JOIN byos_bindings b ON b.id=c."bindingId"
      JOIN byos_connections conn ON conn.id=b."connectionId"
      WHERE c."ownerId"=$1 AND c."workspaceId"=$2 AND c."botKey"=$3 AND (to_jsonb(c)->'daybreak' = 'true'::jsonb)
        AND conn.id=$4 AND conn.provider='codex' AND conn.state='connected' AND b."modelId"=$5`,
    [scope.ownerId, scope.workspaceId, scope.botId ?? 'coordinator', entry.source.connectionId, model])
  const tiers = row ? codexDaybreakSupport(row.modelCatalog, Number(row.epoch), model) : []
  const tier = tiers.includes('blue') ? 'blue' : tiers.includes('red') ? 'red' : undefined
  return { pro: false, ...(tier ? { cyberProgram: cyberAccessProgram(tier) } : {}) }
}

type PlannedDispatch = ReturnType<typeof planDispatch>

async function classifyDispatchFailure(
  pool: Pool,
  ownerId: string,
  plan: Extract<PlannedDispatch, { kind: 'none' }>,
  context: {
    deviceId?: string
    named?: { agent: string; model: string } | null
    chosen?: OrderEntry
    ordered: readonly OrderEntry[]
    devices: readonly PoolDevice[]
    places: RunLocation | 'cloudOnly'
    ready: boolean
  },
): Promise<ModelDispatch> {
  const { deviceId, named, chosen, ordered, devices, places, ready } = context
  if (deviceId && plan.reason === 'noDevice') {
    // What the named computer lacks for the model that would otherwise run (the thread's own model when it named one).
    const wanted = chosen ?? plan.skipped.find(item => item.block.reason === 'noDevice')?.entry ?? ordered[0]
    return namedDeviceUnavailable(devices, wanted)
  }
  if (plan.reason === 'noDevice' && !named) {
    // 云端 with a key that should run: the cloud being off is the news, not the computers.
    const keyFixes = places === 'cloud' && !ready && await e2bKeyWouldFix(pool, ownerId)
    if (places === 'cloud' && !ready && !keyFixes) return { kind: 'none', reason: 'cloudTemporarilyUnavailable', card: modelUnavailableCard('cloudTemporarilyUnavailable') }
    // What the computer closest to running the first allowed model lacks.
    const first = plan.skipped.find(item => item.block.reason === 'noDevice')!.entry
    return { kind: 'none', reason: 'noDevice', card: modelUnavailableCard('noDevice', { agent: HARNESS_NAMES[first.harness], model: first.model, device: whyNoDevice(devices, first) }, { offerE2B: keyFixes }) }
  }
  if (named && plan.reason !== 'cloudNotConfigured' && plan.reason !== 'checking' && plan.reason !== 'cloudModelsUnknown' && plan.reason !== 'cloudModelNotReported') {
    const reason = plan.reason === 'noDevice' ? 'pickedNoDevice' : 'pickedUnavailable'
    const block = plan.skipped[0]?.block
    const rejection = block && modelRouteRejection(block.reason, 'resetsAt' in block ? block.resetsAt : null)
    return { kind: 'none', reason, card: modelUnavailableCard(reason, { ...named, ...(plan.reason === 'noDevice' && chosen ? { device: whyNoDevice(devices, chosen) } : {}) }, { rejection }) }
  }
  return { kind: 'none', reason: plan.reason, card: modelUnavailableCard(plan.reason), skipped: plan.skipped }
}

async function finalizeDispatchTarget(
  pool: Pool,
  scope: OrderScope & { botId: string | null },
  plan: Exclude<PlannedDispatch, { kind: 'none' }>,
  context: {
    dependencies: DispatchOptions
    deferStaleQuota: boolean
    states: Awaited<ReturnType<typeof credentialStates>>
    byKey: Map<string, Awaited<ReturnType<typeof orderCandidates>>[number]>
    offer: Awaited<ReturnType<typeof creditsModel>> | undefined
    supports: (capabilities: ModelCapabilities | undefined, pro: boolean) => boolean | undefined
    matchedCatalogId: string | undefined
    defaultEffort: Awaited<ReturnType<typeof readOrder>>['defaultEffort']
    defaultServiceTier: Awaited<ReturnType<typeof readOrder>>['defaultServiceTier']
    seats: Awaited<ReturnType<typeof subscriptionCapabilityReader>> | undefined
  },
): Promise<ModelDispatch> {
  const { dependencies, deferStaleQuota, states, byKey, offer, supports, matchedCatalogId, defaultEffort, defaultServiceTier, seats } = context
  const { frozenEffort, requestedModel: request } = dependencies
  const quotaCheckPending = deferStaleQuota && states.get(plan.entry.id)?.quotaCheckPending ? { quotaCheckPending: true as const } : {}
  // A chat preference applies only to the exact route and model a task follows. Recheck the
  // actual key provider or subscription epoch before the run gets its immutable gateway grant.
  const selected = byKey.get(entryKey(plan.entry))
  let capabilities = offer ? creditsCapabilities(offer) : selected?.capabilities
  const codexOverrides = plan.entry.harness === 'codex'
    ? await resolveCodexPreferenceOverrides(pool, scope, plan.entry, plan.model) : { pro: false, cyberProgram: undefined }
  const { pro, cyberProgram } = codexOverrides
  // A concurrent change to the exact Pro preference must not send the Profile effort to an incompatible key.
  if (plan.entry.harness === 'codex' && plan.entry.source.kind !== 'subscription' && !supports(capabilities, pro)) {
    return { kind: 'none', reason: 'pickedUnavailable', card: modelUnavailableCard('pickedUnavailable', { agent: HARNESS_NAMES[plan.entry.harness], model: plan.model }) }
  }
  const daybreak = cyberProgram ? { cyberAccessProgram: cyberProgram } : {}
  const effort = (request?.id === (matchedCatalogId ?? plan.model) ? request.effort : undefined)
    ?? (defaultEffort !== 'medium' ? defaultEffort : undefined)
  const serviceTier = defaultServiceTier !== 'standard' ? defaultServiceTier : undefined
  if (selected && plan.entry.source.kind === 'subscription' && (effort || serviceTier)) {
    const { connectionId } = plan.entry.source
    const read = seats ?? await subscriptionCapabilityReader(pool, [connectionId])
    capabilities = read(connectionId, selected.provider, plan.model)
  }
  const options = pro ? { pro: true as const } : {
    ...(!frozenEffort && effort && capabilities?.efforts.includes(effort) ? { effort } : {}),
    ...(serviceTier && capabilities?.speedModes.includes(serviceTier) ? { serviceTier } : {}),
  }
  const target = { model: plan.model, entry: plan.entry, ...(matchedCatalogId ? { matchedCatalogId } : {}), ...options, ...daybreak, ...quotaCheckPending }
  if (plan.kind === 'cloud') return { kind: 'cloud', harness: plan.entry.harness, apiKey: plan.entry.source.kind === 'api_key', ...target }
  const { rows: [agent] } = await pool.query<{ id: string }>('SELECT id FROM agents WHERE "userId"=$1 AND "deviceId"=$2 AND harness=$3 AND ($4::text IS NULL OR id::text=$4) ORDER BY "createdAt",id LIMIT 1',
    [scope.ownerId, plan.deviceId, plan.entry.harness, dependencies.agentId ?? null])
  if (!agent) return { kind: 'none', reason: 'noDevice', card: modelUnavailableCard('noDevice') }
  const subscriptionBindingId = dependencies.bindSubscription !== false && plan.entry.source.kind === 'subscription' ? await bindAgentToConnection(pool, scope, agent.id, plan.entry.harness, plan.entry.source.connectionId, plan.entry.model) : undefined
  return { kind: 'device', deviceId: plan.deviceId, agentId: agent.id, ...target, ...(subscriptionBindingId ? { subscriptionBindingId } : {}) }
}

export async function resolveModelDispatch(pool: Pool, scope: OrderScope & { botId: string | null }, asked?: ModelRequest | null, location?: RunLocation, deviceId?: string, dependencies: DispatchOptions = {}): Promise<ModelDispatch> {
  const exact = dependencies.exactEntry
  if (exact?.source.kind === 'local_cli') return localCliTarget(pool, scope, exact, dependencies, asked, location, deviceId)
  if (exact?.harness === 'cursor' || asked?.harness === 'cursor' || dependencies.harness === 'cursor') {
    return { kind: 'none', reason: 'notOffered', card: modelUnavailableCard('notOffered', { agent: HARNESS_NAMES.cursor, model: exact?.model ?? asked?.model ?? '' }) }
  }
  // A subscription never asked for its models offers none yet: ask it first (once per revision).
  if (!dependencies.skipCatalogueRefresh) await new (await import('./execution-settings')).ExecutionSettings(pool).ensureCatalogues(scope)
  // A host-frozen source cannot fall through to another account. A harness-only
  // request still needs the full preference list to resolve its unspecified model.
  const candidates = exact && (!asked || asked.model)
    ? await selectedOrderCandidates(pool, scope, exact) : await orderCandidates(pool, scope)
  const stored = await readOrder(pool, scope, candidates)
  const targetHarness = effectiveAgentHarness(stored.entries, stored.preferredHarness, asked?.harness ?? dependencies.harness ?? exact?.harness)
  const preferences = entriesForAgent(stored.entries, targetHarness)
  const offered = entriesForAgent(candidates, targetHarness)
  const byKey = new Map(offered.map(candidate => [entryKey(candidate), candidate]))
  // A harness-only request pins the first preference, even when its credential has since failed.
  const model = asked && (asked.model || preferences[0]?.model || offered[0]?.model)
  const named = asked && { agent: HARNESS_NAMES[targetHarness], model: model || '' }
  const available = dispatchFilter(dependencies)
  if (exact && (exact.harness !== targetHarness || (model && model !== exact.model) || !available(exact)
    || (exact.source.kind !== 'credits' && !byKey.has(entryKey(exact))))) {
    return { kind: 'none', reason: 'notOffered', card: modelUnavailableCard('notOffered', { agent: HARNESS_NAMES[exact.harness], model: exact.model }) }
  }
  if (named && (!model || (dependencies.harness && dependencies.harness !== targetHarness))) {
    return { kind: 'none', reason: 'notOffered', card: modelUnavailableCard('notOffered', named) }
  }
  const places = deviceId || dependencies.withoutCloud ? 'local' : location === 'cloud' ? 'cloudOnly' : location ?? stored.location
  const ordered = preferences.filter(available)
  const match = model && !exact ? pickedModelEntries(ordered, offered.filter(available), model)[0] : undefined
  const picked = exact ?? (match && ('id' in match ? match : {
    id: `thread:${match.harness}:${match.model}`, harness: match.harness, model: match.model, source: match.source,
  }))
  // A fresh explicit pick or a frozen credits route needs a current offer for both admission and capabilities.
  const wanted = exact?.model ?? asked?.model
  const offer = wanted && (!picked || picked.source.kind === 'credits') && isCatalogId(wanted) && await hostedModelEnabled(pool, scope.ownerId)
    ? await creditsModel(wanted) : undefined
  if (picked?.source.kind === 'credits' && !offer) {
    return { kind: 'none', reason: 'notOffered', card: modelUnavailableCard('notOffered', { agent: HARNESS_NAMES[targetHarness], model: picked.model }) }
  }
  const chosen = picked ?? (offer
    ? { id: `credits:${targetHarness}:${offer.id}`, harness: targetHarness, model: offer.id, source: { kind: 'credits' as const } } : undefined)
  if (named && !chosen) return { kind: 'none', reason: 'notOffered', card: modelUnavailableCard('notOffered', named) }
  const entries = chosen ? [chosen] : ordered
  const deferStaleQuota = dependencies.deferStaleQuota === true && dependencies.probeQuota === false
    && dependencies.bindSubscription === false && dependencies.skipCatalogueRefresh === true
  const states = await credentialStates(pool, scope, entries, candidates, undefined, { refresh: dependencies.refreshQuota, probe: dependencies.probeQuota, ...(deferStaleQuota ? { deferStaleQuota: true } : {}) })
  const devices = places !== 'cloudOnly' ? (await poolDevices(pool, scope.ownerId)).filter(device => !deviceId || device.id === deviceId) : []
  const ready = places !== 'local' && await cloudReady(pool, { ownerId: scope.ownerId, workspaceId: scope.workspaceId, botId: scope.botId, harness: targetHarness }, dependencies.cloudPurpose)
  // Deferring a positive old allowance does not establish failure or permit a
  // later source. Keep the dispatch spending fence through that pending entry.
  const pendingAt = deferStaleQuota ? entries.findIndex(entry => states.get(entry.id)?.quotaCheckPending) : -1
  const plannedEntries = pendingAt < 0 ? entries : entries.slice(0, pendingAt + 1)
  const { frozenEffort } = dependencies
  const seats = frozenEffort ? await subscriptionCapabilityReader(pool, plannedEntries.flatMap(entry =>
    entry.source.kind === 'subscription' && byKey.has(entryKey(entry)) ? [entry.source.connectionId] : [])) : undefined
  const preference = frozenEffort && targetHarness === 'codex' ? await botModelPreference(pool, scope, scope.botId) : undefined
  const proKey = preference?.chat.modes.pro ? preference.key : undefined
  const supports = (capabilities: ModelCapabilities | undefined, pro: boolean) =>
    pro ? capabilities?.pro : !frozenEffort || capabilities?.efforts.includes(frozenEffort)
  const plan = planDispatch({ entries: chosen ? [] : plannedEntries, harness: targetHarness, explicit: chosen ?? null, location: places, devices, credential: entry => {
    const state = states.get(entry.id)
    if (frozenEffort && state?.credential.usable) {
      const candidate = byKey.get(entryKey(entry))
      const capabilities = candidate?.source.kind === 'subscription'
        ? seats?.(candidate.source.connectionId, candidate.provider, candidate.model) : candidate?.capabilities
      const pro = entry.source.kind === 'api_key' && proKey?.keyId === entry.source.keyId && proKey.model === entry.model
      if (!supports(capabilities, pro)) return { usable: false, reason: 'modelGone' }
    }
    return deferStaleQuota && state?.quotaCheckPending ? { usable: true } : state?.credential ?? { usable: false, reason: 'missing' }
  }, cloudReady: ready, cloudModel: entry => cloudModelSupport(entry, dependencies.cloudPurpose) })
  if (plan.kind === 'none') {
    return classifyDispatchFailure(pool, scope.ownerId, plan, { deviceId, named, chosen, ordered, devices, places, ready })
  }
  const matchedCatalogId = match && model && match.model !== model ? model : undefined
  return finalizeDispatchTarget(pool, scope, plan, {
    dependencies, deferStaleQuota, states, byKey, offer, supports, matchedCatalogId,
    defaultEffort: stored.defaultEffort, defaultServiceTier: stored.defaultServiceTier, seats,
  })
}

/**
 * The run's subscription is the entry's: return its exact binding id for
 * queue-time authorization, independent of another task's later choice for
 * this Agent. The id is fixed per Agent, connection, its revision
 * and model, so switching back and forth reuses the same rows (it is only made
 * the latest again); a binding is never moved to another revision, so a run
 * frozen on an old one stays refused after a reconnect.
 */
export async function bindAgentToConnection(pool: Pick<Pool, 'query'>, scope: OrderScope, agentId: string, harness: OrderEntry['harness'], connectionId: string, model: string) {
  const route = harness === 'codex' ? 'codex_cli' : 'claude_code_cli'
  const { runMayUseCredentialSql } = await import('./personal-policy')
  const params = [scope.ownerId, scope.workspaceId, agentId, route, model, connectionId, harness === 'codex' ? 'codex' : 'claude', harness]
  const eligible = `FROM byos_connections c WHERE c.id::text=$6 AND c.state='connected' AND c.paused=false
    AND c.provider=$7 AND ${runMayUseCredentialSql('c."ownerId"', '$1', '$2')}
    AND EXISTS (SELECT 1 FROM agents a WHERE a.id::text=$3 AND a."userId"=$1 AND a.harness=$8)`
  const { rows: [connection] } = await pool.query<{ epoch: string; bindingId: string | null }>(
    `SELECT c.epoch::text AS epoch,(SELECT CASE WHEN b."connectionId"=c.id AND b."connectionRevision"=c.epoch
        AND b."workspaceId"=$2 AND b."modelId"=$5 THEN b.id END
      FROM byos_bindings b WHERE b."ownerId"=$1 AND b."consumerId"=$3 AND b.route=$4
      ORDER BY b."createdAt" DESC,b.id DESC LIMIT 1) AS "bindingId" ${eligible}`, params)
  if (!connection) throw new (await import('./action-error')).ActionFailureError('executionAccountUnavailable')
  if (connection.bindingId) return connection.bindingId
  const { id } = stableIdentity(JSON.stringify(['model-order-binding', scope.ownerId, scope.workspaceId, agentId, route, connectionId, connection.epoch, model]))
  const inserted = await pool.query(`INSERT INTO byos_bindings (id,"ownerId","workspaceId","consumerId","connectionId","connectionRevision",route,"modelId","createdAt")
    SELECT $9,$1,$2,$3,c.id,c.epoch,$4,$5,clock_timestamp() ${eligible} AND c.epoch::text=$10
    ON CONFLICT (id) DO UPDATE SET "createdAt"=clock_timestamp() RETURNING id`,
  [...params, id, connection.epoch])
  if (!inserted.rowCount) throw new (await import('./action-error')).ActionFailureError('executionAccountUnavailable')
  return id
}

/** No E2B key of their own, or one E2B refused: 填入 E2B Key would let 云端 run. A failed read offers nothing. */
async function e2bKeyWouldFix(query: Pick<Pool, 'query'>, ownerId: string) {
  if (!byoE2BKeyEnabled()) return false
  const { ownE2BKeyReadySql } = await import('./secrets/e2b-owner-sql')
  try {
    const { rows: [row] } = await query.query<{ fixes: boolean }>(`SELECT NOT ${ownE2BKeyReadySql('$1::text')} AS fixes`, [ownerId])
    return row?.fixes === true
  } catch (error) {
    console.warn('[model-dispatch] e2bKeyWouldFix lookup failed', safeErrorSummary(error))
    return false
  }
}

const HARNESS_NAMES: Record<WorkerHarness, string> = { claude_code: 'Claude Code', codex: 'Codex', cursor: 'Cursor' }

/** 没有能跑这个任务的模型: the reason, and the rows that fix it. A model or computer the thread named is named in it. */
export function modelUnavailableCard(reason: DispatchNothingReason, named?: { agent: string; model: string; installed?: boolean; device?: NoDeviceWhy; detail?: SubscriptionPreflightFailure }, place: { /** 云端 without a cloud that runs: an E2B key would also fix it on self-hosted. */ offerE2B?: boolean; rejection?: ModelRouteRejection } = {}) {
  const copy = defaultAgentCopy
  const allowByoE2b = byoE2BKeyEnabled()
  const line = {
    noModels: copy.needsModelNoModels, cloudNotConfigured: allowByoE2b ? copy.needsModelCloud : copy.needsModelCloudUnavailable, cloudModelsUnknown: copy.needsModelCloudModelsUnknown, cloudModelNotReported: copy.needsModelCloudModelNotReported, cloudTemporarilyUnavailable: copy.needsModelCloudUnavailable, noDevice: noDeviceLine(named?.device), checking: copy.needsModelChecking, unavailable: copy.needsModelUnavailable,
    // Installed but nothing it can run: a subscription model on a Mikka too old to take a subscription run.
    notOffered: copy.needsModelNotOffered, namedDevice: named?.installed ? copy.needsModelDeviceUpdate : copy.needsModelDeviceAgent,
    pickedNoDevice: copy.needsModelPickedNoDevice, pickedUnavailable: copy.needsModelPickedUnavailable,
  }[reason]
  const detail = named?.detail ?? (named?.device?.why === 'subscriptionRuntimeUnavailable' ? named.device.detail : undefined)
  const description = (detail ? messages.RunErrors.subscription_local_runtime_unavailable[detail]
    : reason === 'notOffered' && named && !named.model ? copy.needsModelAgentNotOffered : line).replace('{agent}', named?.agent ?? '').replace('{model}', named?.model ?? '')
    .replace('{device}', named?.device && named.device.why !== 'none' ? named.device.device : '')
  const options = reason === 'cloudNotConfigured'
    ? [...(allowByoE2b ? [{ value: 'e2b', label: copy.needsMachineE2B, action: 'e2bKey' as const }] : []), { value: 'models', label: copy.needsModelSettings, action: 'modelSettings' as const }]
    : reason === 'noDevice' || reason === 'pickedNoDevice'
      ? [{ value: 'computer', label: copy.needsMachineConnect, action: 'connectServer' as const },
        ...(allowByoE2b && place.offerE2B ? [{ value: 'e2b', label: copy.needsMachineE2B, action: 'e2bKey' as const }] : []),
        { value: 'models', label: copy.needsModelSettings, action: 'modelSettings' as const }]
      : [{ value: 'models', label: copy.needsModelSettings, action: 'modelSettings' as const }]
  return { title: copy.needsModelTitle, description, options, ...place.rejection }
}

/** 优先使用的模型都没有电脑能跑, or what the one computer closest to running it lacks. */
function noDeviceLine(device?: NoDeviceWhy) {
  const copy = defaultAgentCopy
  if (!device) return copy.needsModelNoDevice
  if (device.why === 'none') return copy.needsModelNoComputer
  if (device.why === 'subscriptionRuntimeUnavailable') return device.detail ? messages.RunErrors.subscription_local_runtime_unavailable[device.detail] : messages.RunErrors.subscription_local_runtime_unavailable.default
  if (device.count !== 1) return copy.needsModelNoDevice
  return { off: copy.needsModelNamedOff, offline: copy.needsModelNamedOffline, notInstalled: copy.needsModelNamedAgent, needsUpdate: copy.needsModelNamedUpdate }[device.why]
}

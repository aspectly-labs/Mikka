import 'server-only'
import { createHash } from 'node:crypto'
import { cloudModelSupport } from './cloud-template-models'
import type { Pool } from 'pg'
import { defaultAgentCopy } from './agent-copy'
import messages from '@/messages/zh-CN.json'
import type { SubscriptionPreflightFailure } from '@mikka/protocol/harness'
import { cloudReady } from './rule-dispatch'
import { credentialStates, creditsModelSpeedModes, orderCandidates, selectedOrderCandidates, poolDevices, providerModelCatalogue, readOrder, type OrderScope, type RefreshOrderQuota } from './model-order'
import { effectiveAgentHarness, entriesForAgent, entryKey, planDispatch, threadModelHarness, whyNoDevice, type NoDeviceWhy, type NothingReason, type OrderEntry, type RunLocation, type SkippedEntry } from './model-order-plan'
import { modelRouteRejection, type ModelRouteRejection } from './model-route-rejection'
import { cyberAccessProgram, daybreakTierFor, modelKeyOf, parseDaybreakAccess, PRO_MODELS, type CyberAccessProgram } from './model-capabilities'
import { codexDaybreakSupport } from './subscription-service-tier'
import { isCatalogId } from './model-catalog'
import { currentModelRouteOffer, matchesModelRouteOffer } from './model-route-offer'
import { supportedModelEfforts, type ModelRoutingEffort, type ModelSpeedMode } from './model-routing'
export { workerModelDispatchFromTarget } from './agent-kit/worker'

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
type ReviewRoute = Pick<OrderEntry, 'harness' | 'model' | 'source'> & { connectionRevision?: string }
export type ReviewRoutePolicy = { pinned?: ReviewRoute; remember(route: ReviewRoute): void }
export type ModelDispatch =
  | { kind: 'device'; deviceId: string; agentId: string; model: string; entry: OrderEntry; effort?: ModelRoutingEffort; serviceTier?: ModelSpeedMode; pro?: true; cyberAccessProgram?: CyberAccessProgram; subscriptionBindingId?: string; quotaCheckPending?: true }
  | { kind: 'cloud'; harness: OrderEntry['harness']; model: string; entry: OrderEntry; apiKey: boolean; reviewConnectionRevision?: string; effort?: ModelRoutingEffort; serviceTier?: ModelSpeedMode; pro?: true; cyberAccessProgram?: CyberAccessProgram; quotaCheckPending?: true }
  | { kind: 'none'; reason: DispatchNothingReason; card: ReturnType<typeof modelUnavailableCard>; skipped?: SkippedEntry[]
      /** For internal background admission; public refusal stays the same. */
      catalogueRefusal?: 'notOffered' | 'modelGone' | 'unconfirmed' }

/**
 * The Agent or model a Bot passed for a new thread must be one of 优先使用的模型: the same list its prompt shows
 * (lib/coordinator/execution-context.ts modelListText). A model only a credential offers, or an Agent with no entry,
 * is refused before anything is queued. Null when it is listed, or when nothing was named (the list's first runnable entry).
 */
export async function modelNotAllowed(pool: Pool, scope: OrderScope, asked?: { harness: OrderEntry['harness']; model?: string } | null): Promise<{ error: 'modelNotAllowed'; asked: { harness: OrderEntry['harness']; model?: string }; allowed: { harness: OrderEntry['harness']; model: string }[] } | null> {
  // The Agent alone is not a model: with nothing on its list, dispatch's own card says what to add.
  if (!asked?.model) return null
  // Any catalogue model may run on Mikka 额度 (decision 2026-11-15-2000).
  if (asked.model && (await import('./model-catalog')).isCatalogId(asked.model)) return null
  await new (await import('./execution-settings')).ExecutionSettings(pool).ensureCatalogues(scope)
  const { entries } = await readOrder(pool, scope)
  if (entries.some(entry => entry.harness === asked.harness && (!asked.model || entry.model === asked.model))) return null
  return { error: 'modelNotAllowed', asked, allowed: entries.map(entry => ({ harness: entry.harness, model: entry.model })) }
}

export async function resolveModelDispatch(pool: Pool, scope: OrderScope & { botId: string | null }, requested?: { harness: OrderEntry['harness']; model?: string } | null, location?: RunLocation, deviceId?: string, dependencies: {
  cloudPurpose?: import('./cloud-template-models').CloudModelPurpose; refreshQuota?: RefreshOrderQuota
  /** Host-only placement constraint: the Agent is already chosen, but its model still follows preferences. */
  harness?: OrderEntry['harness']
  /** Host-only continuation fence: a task never cycles through failed entries again. */
  excludeEntryKeys?: readonly string[]
  /** Host-selected profile source; still verified against authorized candidates. */
  exactEntry?: OrderEntry
  /** Candidate enumeration is read-only: bind only the selected Agent. */
  bindSubscription?: boolean
  probeQuota?: boolean
  skipCatalogueRefresh?: boolean
  /** A background review may stop retrying only on confirmed catalogue evidence. */
  confirmExplicitCatalogueRefusal?: true
  /** Host-only custody for a review's selected model and payer. */
  reviewRoute?: ReviewRoutePolicy
  /** Cloud review did not name an Agent; choose one using this same observation. */
  inferReviewHarness?: true
  reviewSnapshot?: { candidates: Awaited<ReturnType<typeof orderCandidates>>; order: Awaited<ReturnType<typeof readOrder>> }
  /** Group intent only: never a dispatch option or a grant of fresh quota. */
  deferStaleQuota?: true
  /** An explicitly named physical Agent is never replaced by another one. */
  agentId?: string
  /** The cloud already failed to start this run: a server or a computer only. */
  withoutCloud?: boolean
  /** Actual task dispatch only. Catalogue/settings/availability reads omit it. */
} = {}): Promise<ModelDispatch> {
  // A subscription never asked for its models offers none yet: ask it first (once per revision).
  if (!dependencies.skipCatalogueRefresh) await new (await import('./execution-settings')).ExecutionSettings(pool).ensureCatalogues(scope)
  const exact = dependencies.exactEntry
  const review = dependencies.confirmExplicitCatalogueRefusal === true
  const route = review ? dependencies.reviewRoute : undefined
  const pinned = route?.pinned
  const rememberRoute = ({ harness, model, source }: OrderEntry, connectionRevision?: string) =>
    route?.remember({ harness, model, source, ...(connectionRevision ? { connectionRevision } : {}) })
  const reviewSnapshot = review && !exact ? dependencies.reviewSnapshot : undefined
  // A host-frozen source cannot fall through to another account. A harness-only
  // request still needs the full preference list to resolve its unspecified model.
  const candidates = reviewSnapshot?.candidates ?? (exact && (!requested || requested.model)
    ? await selectedOrderCandidates(pool, scope, exact) : await orderCandidates(pool, scope))
  const stored = reviewSnapshot?.order ?? await readOrder(pool, scope, candidates)
  const reviewModel = review ? requested?.model : undefined
  const observed = reviewModel ? candidates.filter(candidate =>
    matchesModelRouteOffer(reviewModel, candidate.provider, candidate.model)) : []
  const observedPreferences = observed.length ? stored.entries.flatMap(entry => {
    const offer = currentModelRouteOffer(entry, observed)
    return offer ? [{ entry, offer }] : []
  }) : []
  const infer = review && dependencies.inferReviewHarness === true && !dependencies.harness && !exact
  const fixedHarness = dependencies.harness ?? (!infer ? requested?.harness : undefined)
  // Resolve the inferred Agent and later the source from one authorized
  // observation, preserving the saved order between compatible Agents.
  const inferredHarness = infer && reviewModel ? threadModelHarness({
    ...stored, entries: observedPreferences.map(({ offer }) => ({ harness: offer.harness, model: reviewModel })),
  }, reviewModel, observed.map(candidate => ({ harness: candidate.harness, model: reviewModel }))) : undefined
  const asked = requested
    ? infer ? { ...requested, harness: pinned?.harness ?? inferredHarness ?? requested.harness } : requested
    : pinned ? { harness: fixedHarness ?? pinned.harness, model: pinned.model } : null
  // The person named only the Agent ("派给 Codex"): its first model in 优先使用的模型, else the first one a connected credential offers on it.
  const agentModel = asked && !asked.model ? (stored.entries.find(entry => entry.harness === asked.harness) ?? candidates.find(candidate => candidate.harness === asked.harness))?.model : undefined
  if (asked && !asked.model && !agentModel) return { kind: 'none', reason: 'notOffered', card: modelUnavailableCard('notOffered', { agent: HARNESS_NAMES[asked.harness], model: '' }) }
  const explicit = asked ? { harness: asked.harness, model: asked.model || agentModel! } : null
  // A named computer, or a run the person put in the cloud, goes only there.
  const places = deviceId || dependencies.withoutCloud ? 'local' as const : location === 'cloud' ? 'cloudOnly' as const : location ?? stored.location
  const excluded = new Set(dependencies.excludeEntryKeys)
  const allowedAgent = (entry: Pick<OrderEntry, 'harness'>) => (!dependencies.harness || entry.harness === dependencies.harness)
    && (!asked?.harness || entry.harness === asked.harness)
  const targetHarness = effectiveAgentHarness(stored.entries, stored.preferredHarness, asked?.harness ?? dependencies.harness ?? exact?.harness)
  // Single-Agent dispatch only (decision 2026-11-17-1800): never include another Agent's entries as fallback.
  const order = { ...stored, entries: entriesForAgent(stored.entries, targetHarness).filter(entry => allowedAgent(entry) && !excluded.has(entryKey(entry))), location: places }
  // A model the thread named: the first credential that offers it on that Agent (its own entry if it is listed).
  if (exact && (!allowedAgent(exact) || (explicit && (explicit.harness !== exact.harness || explicit.model !== exact.model)) || !candidates.some(candidate => entryKey(candidate) === entryKey(exact)))) return { kind: 'none', reason: 'notOffered', card: modelUnavailableCard('notOffered', { agent: HARNESS_NAMES[exact.harness], model: exact.model }) }
  const entryFor = ({ harness, model, source }: ReviewRoute): OrderEntry => ({ id: `thread:${harness}:${model}`, harness, model, source })
  const eligible = (entry: ReviewRoute) => allowedAgent(entry) && !excluded.has(entryKey(entry))
  const preferred = observedPreferences.find(item => eligible(item.offer))
  const native = preferred?.offer ?? observed.find(eligible)
  // This only prefers an already-supported literal cloud spelling within
  // the same payer. It does not permit translating a hosted launch.
  const cloudSpelling = places === 'cloudOnly' ? explicit?.model : undefined
  const pinnedOffer = pinned && pinned.source.kind !== 'credits' ? currentModelRouteOffer(pinned, candidates, cloudSpelling) : undefined
  const current = !pinned && native ? currentModelRouteOffer(native, observed, cloudSpelling) : undefined
  const observedEntry = current && eligible(current)
    ? preferred && entryKey(current) === entryKey(preferred.entry) ? preferred.entry : entryFor(current) : undefined
  const picked = pinned ? entryFor(pinnedOffer ?? pinned) : exact ?? observedEntry ?? (explicit
    ? order.entries.find(entry => entry.harness === explicit.harness && entry.model === explicit.model)
      ?? candidates.filter(candidate => allowedAgent(candidate) && candidate.model === explicit.model).map(entryFor)[0]
    : undefined)
  // A catalogue model (`vendor/model`) no connected credential offers runs on
  // Mikka 额度 through the model gateway (decision 2026-11-15-2000).
  const credits = explicit && !picked && !exact && isCatalogId(explicit.model)
    ? { id: `credits:${explicit.harness}:${explicit.model}`, harness: explicit.harness, model: explicit.model, source: { kind: 'credits' as const } } : undefined
  const chosen = picked ?? credits
  const named = explicit ? { agent: HARNESS_NAMES[explicit.harness], model: explicit.model } : null
  const eligibleCatalogue = (wanted: Pick<OrderEntry, 'harness' | 'model'>) =>
    providerModelCatalogue(pool, scope, wanted, undefined, infer)
  const withhold = (catalogueRefusal: 'notOffered' | 'unconfirmed') => ({
    kind: 'none' as const, reason: 'notOffered' as const, card: modelUnavailableCard('notOffered', named!), catalogueRefusal,
  })
  const observation = review && chosen && chosen.source.kind !== 'credits'
    ? candidates.find(candidate => entryKey(candidate) === entryKey(chosen)) : undefined
  const revisionOf = (candidate: typeof observation) => candidate && 'connectionRevision' in candidate
    && typeof candidate.connectionRevision === 'string' ? candidate.connectionRevision : undefined
  let reviewConnectionRevision = revisionOf(observation)
  if (review && explicit && named) {
    if (!allowedAgent(explicit)) return withhold('unconfirmed')
    if (pinned && (!eligible(pinned) || (chosen && !eligible(chosen)))) return withhold('unconfirmed')
    // Model-only preferences are not payment decisions. A current offer on
    // another explicitly disallowed Agent still disproves terminal absence.
    if (!pinned && observed.length && !observation) return withhold('unconfirmed')
    if (chosen?.source.kind === 'subscription' &&
      ((observation && !reviewConnectionRevision) || (pinned && pinned.connectionRevision !== reviewConnectionRevision))) return withhold('unconfirmed')
    if (observation && chosen) rememberRoute(chosen, reviewConnectionRevision)
    if (!chosen || chosen.source.kind === 'credits') {
      // A priced listing is not an entitlement to substitute for an
      // unconfirmed native source. A verified earlier credits selection
      // remains credits even if a new native route subsequently appears.
      if (!chosen) return withhold(await eligibleCatalogue(explicit) === 'absent' ? 'notOffered' : 'unconfirmed')
      if (!await confirmReviewCreditsRoute(pool, scope, chosen, { pinned: Boolean(pinned), inferHarness: infer })) return withhold('unconfirmed')
      rememberRoute(chosen)
    }
    // The hosted reviewer still does not translate a qualified name into a
    // native model id. Keep that observed route rather than use credits.
    if (places === 'cloudOnly' && chosen.source.kind !== 'credits' && chosen.model !== explicit.model) return withhold('unconfirmed')
  }
  if (explicit && named && !chosen) return { kind: 'none', reason: 'notOffered', card: modelUnavailableCard('notOffered', named) }
  const entries = chosen ? [chosen] : order.entries
  const deferStaleQuota = dependencies.deferStaleQuota === true && dependencies.probeQuota === false
    && dependencies.bindSubscription === false && dependencies.skipCatalogueRefresh === true
  const states = await credentialStates(pool, scope, entries, candidates, undefined, { refresh: dependencies.refreshQuota, probe: dependencies.probeQuota, ...(deferStaleQuota ? { deferStaleQuota: true } : {}) })
  const devices = places !== 'cloudOnly' ? (await poolDevices(pool, scope.ownerId)).filter(device => !deviceId || device.id === deviceId) : []
  const ready = places !== 'local' && await cloudReady(pool, { ownerId: scope.ownerId, workspaceId: scope.workspaceId, botId: scope.botId, harness: entries[0]?.harness ?? 'claude_code' }, dependencies.cloudPurpose)
  // Deferring a positive old allowance does not establish failure or permit a
  // later source. Keep the dispatch spending fence through that pending entry.
  const pendingAt = deferStaleQuota ? entries.findIndex(entry => states.get(entry.id)?.quotaCheckPending) : -1
  const plannedEntries = pendingAt < 0 ? entries : entries.slice(0, pendingAt + 1)
  let plan = planDispatch({ entries: chosen ? [] : plannedEntries, harness: targetHarness, explicit: chosen ?? null, location: order.location, devices, credential: entry => {
    const state = states.get(entry.id)
    return deferStaleQuota && state?.quotaCheckPending ? { usable: true } : state?.credential ?? { usable: false, reason: 'missing' }
  }, cloudReady: ready, cloudModel: entry => cloudModelSupport(entry, dependencies.cloudPurpose) })
  if (plan.kind === 'none' && deviceId && devices[0] && plan.reason === 'noDevice') {
    // What the named computer lacks for the model that would otherwise run (the thread's own model when it named one).
    const wanted = chosen ?? plan.skipped.find(item => item.block.reason === 'noDevice')?.entry ?? order.entries[0]
    const installed = devices[0].harnesses.some(item => item.harness === wanted.harness && item.installed)
    const detail = wanted.source.kind === 'subscription' ? devices[0].harnesses.find(info => info.harness === wanted.harness)?.subscriptionPreflight : undefined
    return { kind: 'none', reason: 'namedDevice', card: modelUnavailableCard('namedDevice', { agent: HARNESS_NAMES[wanted.harness], model: wanted.model, installed, detail }) }
  }
  if (plan.kind === 'none' && plan.reason === 'noDevice' && !named) {
    // 云端 with a key that should run: the cloud being off is the news, not the computers.
    const keyFixes = places === 'cloud' && !ready && await e2bKeyWouldFix(pool, scope.ownerId)
    if (places === 'cloud' && !ready && !keyFixes) return { kind: 'none', reason: 'cloudTemporarilyUnavailable', card: modelUnavailableCard('cloudTemporarilyUnavailable') }
    // What the computer closest to running the first allowed model lacks.
    const first = plan.skipped.find(item => item.block.reason === 'noDevice')!.entry
    return { kind: 'none', reason: 'noDevice', card: modelUnavailableCard('noDevice', { agent: HARNESS_NAMES[first.harness], model: first.model, device: whyNoDevice(devices, first) }, { offerE2B: keyFixes }) }
  }
  const pickedCredential = chosen && states.get(chosen.id)?.credential
  // A stale model-order row never established a payer. Its own complete
  // omission cannot rule out the other authorized compatible sources.
  const rejectedCatalogue = plan.kind === 'none' && review && !pinned && !observation &&
    explicit && chosen && chosen.source.kind !== 'credits' && pickedCredential?.usable === false &&
    (pickedCredential.reason === 'modelGone' || pickedCredential.reason === 'missing')
    ? await eligibleCatalogue(explicit) : null
  const catalogueRefusal = rejectedCatalogue || (plan.kind === 'none' && (pinned || observation) && pickedCredential?.usable === false)
    ? { catalogueRefusal: rejectedCatalogue === 'absent' ? 'modelGone' as const : 'unconfirmed' as const } : {}
  if (plan.kind === 'none' && named && plan.reason !== 'cloudNotConfigured' && plan.reason !== 'checking' && plan.reason !== 'cloudModelsUnknown' && plan.reason !== 'cloudModelNotReported') {
    const reason = plan.reason === 'noDevice' ? 'pickedNoDevice' : 'pickedUnavailable'
    const block = plan.skipped[0]?.block
    const rejection = block && modelRouteRejection(block.reason, 'resetsAt' in block ? block.resetsAt : null)
    return { kind: 'none', reason, card: modelUnavailableCard(reason, { ...named, ...(plan.reason === 'noDevice' && chosen ? { device: whyNoDevice(devices, chosen) } : {}) }, { rejection }), ...catalogueRefusal }
  }
  if (plan.kind === 'none') return { kind: 'none', reason: plan.reason, card: modelUnavailableCard(plan.reason), skipped: plan.skipped, ...catalogueRefusal }
  // When no model was explicitly picked, preserve the ordinary preference
  // order until it actually selects a route; then the pending attempt owns it.
  if (!explicit && route) {
    if (plan.entry.source.kind === 'subscription') {
      reviewConnectionRevision = revisionOf(candidates.find(candidate => entryKey(candidate) === entryKey(plan.entry)))
      if (!reviewConnectionRevision) return { kind: 'none', reason: 'pickedUnavailable',
        card: modelUnavailableCard('pickedUnavailable', { agent: HARNESS_NAMES[plan.entry.harness], model: plan.model }), catalogueRefusal: 'unconfirmed' }
    }
    rememberRoute(plan.entry, reviewConnectionRevision)
  }
  const quotaCheckPending = deferStaleQuota && states.get(plan.entry.id)?.quotaCheckPending ? { quotaCheckPending: true as const } : {}
  // A chat preference applies only to the exact route and model a task follows. Recheck the
  // actual key provider or subscription epoch before the run gets its immutable gateway grant.
  let pro = false
  if (plan.entry.harness === 'codex' && plan.entry.source.kind !== 'subscription' &&
    PRO_MODELS.has(modelKeyOf(plan.model, plan.entry.source.kind === 'credits' ? 'mikka' : 'openai'))) {
    const keyId = plan.entry.source.kind === 'api_key' ? plan.entry.source.keyId : null
    const { rows } = await pool.query(`SELECT 1 FROM bot_model_choices c
      LEFT JOIN model_api_keys k ON k.id=c."apiKeyId"
      WHERE c."ownerId"=$1 AND c."workspaceId"=$2 AND c."botKey"=$3 AND c.pro
        AND (($4::uuid IS NULL AND c."creditsModel"=$5) OR (k.id=$4 AND k.provider='openai' AND k."responsesApi" AND c."apiKeyModel"=$5))`,
      [scope.ownerId, scope.workspaceId, scope.botId ?? 'coordinator', keyId, plan.model])
    pro = rows.length > 0
  }
  let cyberProgram: CyberAccessProgram | undefined
  if (plan.entry.harness === 'codex' && plan.entry.source.kind === 'api_key') {
    const { rows: [row] } = await pool.query<{ daybreak: unknown }>(
      `SELECT to_jsonb(k)->'daybreak' AS daybreak FROM bot_model_choices c
        JOIN model_api_keys k ON k.id=c."apiKeyId"
        WHERE c."ownerId"=$1 AND c."workspaceId"=$2 AND c."botKey"=$3 AND (to_jsonb(c)->'daybreak' = 'true'::jsonb)
          AND k.id=$4 AND k.provider='openai' AND k."responsesApi" AND c."apiKeyModel"=$5`,
      [scope.ownerId, scope.workspaceId, scope.botId ?? 'coordinator', plan.entry.source.keyId, plan.model])
    const tier = daybreakTierFor(parseDaybreakAccess(row?.daybreak), plan.model)
    if (tier) cyberProgram = cyberAccessProgram(tier)
  } else if (plan.entry.harness === 'codex' && plan.entry.source.kind === 'subscription') {
    const { rows: [row] } = await pool.query<{ epoch: string; modelCatalog: unknown }>(
      `SELECT conn.epoch::text AS epoch, conn."modelCatalog" FROM bot_model_choices c
        JOIN byos_bindings b ON b.id=c."bindingId"
        JOIN byos_connections conn ON conn.id=b."connectionId"
        WHERE c."ownerId"=$1 AND c."workspaceId"=$2 AND c."botKey"=$3 AND (to_jsonb(c)->'daybreak' = 'true'::jsonb)
          AND conn.id=$4 AND conn.provider='codex' AND conn.state='connected' AND b."modelId"=$5`,
      [scope.ownerId, scope.workspaceId, scope.botId ?? 'coordinator', plan.entry.source.connectionId, plan.model])
    const tiers = row ? codexDaybreakSupport(row.modelCatalog, Number(row.epoch), plan.model) : []
    const tier = tiers.includes('blue') ? 'blue' : tiers.includes('red') ? 'red' : undefined
    if (tier) cyberProgram = cyberAccessProgram(tier)
  }
  const daybreak = cyberProgram ? { cyberAccessProgram: cyberProgram } : {}
  const resolvedSpeedModes = plan.entry.source.kind === 'credits'
    ? (stored.defaultServiceTier !== 'standard' ? await creditsModelSpeedModes(plan.model) : [])
    : (candidates.find(candidate => entryKey(candidate) === entryKey(plan.entry))?.speedModes ?? [])
  const serviceTier = pro ? { pro: true as const } : stored.defaultServiceTier !== 'standard' && resolvedSpeedModes.includes(stored.defaultServiceTier)
    ? { serviceTier: stored.defaultServiceTier as ModelSpeedMode }
    : {}
  const bareModel = plan.model.includes('/') ? plan.model.split('/').pop()! : plan.model
  const effortModelId = /^claude-(?:fable|opus|sonnet|haiku)-\d+\.\d+$/.test(bareModel) ? bareModel.replace('.', '-') : bareModel
  const effort = !pro && stored.defaultEffort !== 'medium' && supportedModelEfforts(effortModelId, plan.entry.harness).includes(stored.defaultEffort)
    ? { effort: stored.defaultEffort }
    : {}
  if (plan.kind === 'cloud') return { kind: 'cloud', harness: plan.entry.harness, model: plan.model, entry: plan.entry, apiKey: plan.entry.source.kind === 'api_key',
    ...(reviewConnectionRevision ? { reviewConnectionRevision } : {}), ...effort, ...serviceTier, ...daybreak, ...quotaCheckPending }
  const { rows: [agent] } = await pool.query<{ id: string }>('SELECT id FROM agents WHERE "userId"=$1 AND "deviceId"=$2 AND harness=$3 AND ($4::text IS NULL OR id::text=$4) ORDER BY "createdAt",id LIMIT 1',
    [scope.ownerId, plan.deviceId, plan.entry.harness, dependencies.agentId ?? null])
  if (!agent) return { kind: 'none', reason: 'noDevice', card: modelUnavailableCard('noDevice') }
  const subscriptionBindingId = dependencies.bindSubscription !== false && plan.entry.source.kind === 'subscription' ? await bindAgentToConnection(pool, scope, agent.id, plan.entry.harness, plan.entry.source.connectionId, plan.entry.model, reviewConnectionRevision) : undefined
  return { kind: 'device', deviceId: plan.deviceId, agentId: agent.id, model: plan.model, entry: plan.entry, ...effort, ...serviceTier, ...daybreak,
    ...(subscriptionBindingId ? { subscriptionBindingId } : {}), ...quotaCheckPending }
}

/** A new credits payer has one APP decision snapshot bracketed by the
 * same live price observation. An already pinned payer only rechecks its
 * own hosted authorization; native changes never substitute a new payer. */
export async function confirmReviewCreditsRoute(query: Pick<Pool, 'query'>, scope: OrderScope, model: Pick<OrderEntry, 'harness' | 'model'>,
  { pinned = false, inferHarness = false, refreshCatalogue = true, expectedReviewModel }: {
    pinned?: boolean; inferHarness?: boolean; refreshCatalogue?: boolean; expectedReviewModel?: string
  } = {}) {
  const { observeReviewCreditsOffer } = await import('./credits-models')
  const read = pinned
    ? (await import('./enabled-models')).hostedModelEnabled.bind(null, query, scope.ownerId)
    : (await import('./model-review-authority')).reviewCreditsAuthority.bind(null, query, scope, model, inferHarness, expectedReviewModel)
  let offer = await observeReviewCreditsOffer(model.model)
  if (!offer && refreshCatalogue) {
    // Do not read Gateway metadata for an unresolved or unauthorized payer.
    if (!await read()) return false
    offer = await observeReviewCreditsOffer(model.model, true)
  }
  // The APP snapshot is the decision point, not a lock against subsequent
  // setting writes. Price proof is synchronous, cache-only and always last.
  return Boolean(offer && await read() && offer())
}

/**
 * The run's subscription is the entry's: return its exact binding id for
 * queue-time authorization, independent of another task's later choice for
 * this Agent. The id is fixed per Agent, connection, its revision
 * and model, so switching back and forth reuses the same rows (it is only made
 * the latest again); a binding is never moved to another revision, so a run
 * frozen on an old one stays refused after a reconnect.
 */
export async function bindAgentToConnection(pool: Pick<Pool, 'query'>, scope: OrderScope, agentId: string, harness: OrderEntry['harness'], connectionId: string, model: string,
  expectedRevision?: string) {
  const route = harness === 'codex' ? 'codex_cli' : 'claude_code_cli'
  const { runMayUseCredentialSql } = await import('./personal-policy')
  const { rows: [connection] } = await pool.query<{ epoch: string; ownerId: string }>(
    `SELECT c.epoch::text AS epoch,c."ownerId" FROM byos_connections c WHERE c.id::text=$1 AND c.state='connected' AND c.paused=false
      AND c.provider=$4 AND ${runMayUseCredentialSql('c."ownerId"', '$2', '$3')}
      AND ($7::text IS NULL OR c.epoch::text=$7)
      AND EXISTS (SELECT 1 FROM agents a WHERE a.id::text=$5 AND a."userId"=$2 AND a.harness=$6)`,
    [connectionId, scope.ownerId, scope.workspaceId, harness === 'codex' ? 'codex' : 'claude', agentId, harness, expectedRevision ?? null])
  if (!connection) throw new (await import('./action-error')).ActionFailureError('executionAccountUnavailable')
  if (connection.ownerId !== scope.ownerId) {
    const { authorizeSubscriptionWorkspace } = await import('./subscription-runtime')
    await authorizeSubscriptionWorkspace(scope.ownerId, scope.workspaceId)
    await authorizeSubscriptionWorkspace(connection.ownerId, scope.workspaceId)
  }
  const { rows: [latest] } = await pool.query<{ id: string; connectionId: string; modelId: string; connectionRevision: string; workspaceId: string }>(
    'SELECT id,"connectionId"::text AS "connectionId","modelId","connectionRevision"::text AS "connectionRevision","workspaceId" FROM byos_bindings WHERE "ownerId"=$1 AND "consumerId"=$2 AND route=$3 ORDER BY "createdAt" DESC,id DESC LIMIT 1',
    [connection.ownerId, agentId, route])
  if (latest && latest.connectionId === connectionId && latest.modelId === model && latest.connectionRevision === connection.epoch && latest.workspaceId === scope.workspaceId) return latest.id
  const hash = createHash('sha256').update(JSON.stringify(['model-order-binding', connection.ownerId, scope.workspaceId, agentId, route, connectionId, connection.epoch, model])).digest('hex')
  const id = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`
  const inserted = await pool.query(`INSERT INTO byos_bindings (id,"ownerId","workspaceId","consumerId","connectionId","connectionRevision",route,"modelId","createdAt")
    SELECT $1,$2,$3,$4,c.id,c.epoch,$5,$6,clock_timestamp() FROM byos_connections c WHERE c.id::text=$7 AND c."ownerId"=$2 AND c.state='connected' AND c.paused=false AND c.epoch::text=$8
      AND ${runMayUseCredentialSql('c."ownerId"', '$9', '$3')}
    ON CONFLICT (id) DO UPDATE SET "createdAt"=clock_timestamp() RETURNING id`,
  [id, connection.ownerId, scope.workspaceId, agentId, route, model, connectionId, connection.epoch, scope.ownerId])
  if (!inserted.rowCount) throw new (await import('./action-error')).ActionFailureError('executionAccountUnavailable')
  return id
}

/** No E2B key of their own, or one E2B refused: 填入 E2B Key would let 云端 run. A failed read offers nothing. */
async function e2bKeyWouldFix(query: Pick<Pool, 'query'>, ownerId: string) {
  if (!(await import('./secrets/flag')).byoE2BKeyEnabled()) return false
  const { ownE2BKeySql } = await import('./secrets/e2b-owner-sql')
  try {
    const { rows: [row] } = await query.query<{ fixes: boolean }>(`SELECT NOT ${ownE2BKeySql('$1::text')} OR EXISTS (SELECT 1 FROM user_e2b_keys uk WHERE uk."userId"=$1::text AND uk."lastErrorCode"='invalid') AS fixes`, [ownerId])
    return row?.fixes === true
  } catch { return false }
}

const HARNESS_NAMES: Record<OrderEntry['harness'], string> = { claude_code: 'Claude Code', codex: 'Codex' }

/** 没有能跑这个任务的模型: the reason, and the rows that fix it. A model or computer the thread named is named in it. */
export function modelUnavailableCard(reason: DispatchNothingReason, named?: { agent: string; model: string; installed?: boolean; device?: NoDeviceWhy; detail?: SubscriptionPreflightFailure }, place: { /** 云端 without a cloud that runs: an E2B key would also fix it. */ offerE2B?: boolean; rejection?: ModelRouteRejection } = {}) {
  const copy = defaultAgentCopy
  const line = {
    noModels: copy.needsModelNoModels, cloudNotConfigured: copy.needsModelCloud, cloudModelsUnknown: copy.needsModelCloudModelsUnknown, cloudModelNotReported: copy.needsModelCloudModelNotReported, cloudTemporarilyUnavailable: copy.needsModelCloudUnavailable, noDevice: noDeviceLine(named?.device), checking: copy.needsModelChecking, unavailable: copy.needsModelUnavailable,
    // Installed but nothing it can run: a subscription model on a Mikka too old to take a subscription run.
    notOffered: copy.needsModelNotOffered, namedDevice: named?.installed ? copy.needsModelDeviceUpdate : copy.needsModelDeviceAgent,
    pickedNoDevice: copy.needsModelPickedNoDevice, pickedUnavailable: copy.needsModelPickedUnavailable,
  }[reason]
  const detail = named?.detail ?? (named?.device?.why === 'subscriptionRuntimeUnavailable' ? named.device.detail : undefined)
  const description = (detail ? messages.RunErrors.subscription_local_runtime_unavailable[detail]
    : reason === 'notOffered' && named && !named.model ? copy.needsModelAgentNotOffered : line).replace('{agent}', named?.agent ?? '').replace('{model}', named?.model ?? '')
    .replace('{device}', named?.device && named.device.why !== 'none' ? named.device.device : '')
  const options = reason === 'cloudNotConfigured'
    ? [{ value: 'e2b', label: copy.needsMachineE2B, action: 'e2bKey' as const }, { value: 'models', label: copy.needsModelSettings, action: 'modelSettings' as const }]
    : reason === 'noDevice' || reason === 'pickedNoDevice'
      ? [{ value: 'computer', label: copy.needsMachineConnect, action: 'connectServer' as const },
        ...(place.offerE2B ? [{ value: 'e2b', label: copy.needsMachineE2B, action: 'e2bKey' as const }] : []),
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

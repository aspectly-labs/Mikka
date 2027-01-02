import { subscriptionModelId, throwIfModelCancelled, type HostedSubscriptionSnapshot } from './hosted-model-selection'
import { wrapLanguageModel } from 'ai'
import { APP_BUILD } from './app-build'
import { createSubscriptionChatModel, createSubscriptionSearchModel } from './model-gateway/litellm-client'
import { nativeWebSearchBackendForTools, type NativeWebSearchBackend } from './model-gateway/provider-config'
import { modelGatewayProtocolBody } from '@mikka/protocol/model-gateway-protocol-fields'
import { workerSubscriptionMatches } from './agent-kit/worker'
import { SUBSCRIPTION_CHAT_MAX_BYTES } from './subscription-chat-ticket'
import { quotaSnapshotSchema, type QuotaSnapshot } from '@mikka/protocol'
import { authorizeSubscriptionUse, subscriptionQuotaState, SubscriptionRefusal, type SubscriptionBinding, type SubscriptionRoute, type SubscriptionUse } from '@mikka/protocol/subscription'
import { WorkerRefusal, type SubscriptionWorkerClient, type WorkerMetadata } from './subscription-worker-client'
import { readSubscriptionQuota } from '@mikka/protocol/quota-decode'
import { SubscriptionRepository } from './subscription-repository'
import { runMayUseCredentialSql } from './personal-policy'
import { subscriptionStream } from './subscription-model'
import { nativeBrokerContextSchema, type NativeBrokerRequest } from '@mikka/protocol/subscription'
import { accountLabel, failedUsage, parseSubscriptionUsage, type SubscriptionUsage, type WorkerUsage } from './subscription-usage'
import { knownSubscriptionFailure, generationFailureDetails } from './subscription-generation-diagnostics'
import { stepIdentity } from './model-call-timing'
import { CLEANUP_DUE_SQL, expireSubscriptionAcquisitions } from './subscription-acquire-expiry'
import { ownerSettingsChanged } from './live/lists'
import { measureSubscriptionNative } from './subscription-native-timing'
import { approvedSubscriptionPolicyFields, claudeFastSupport, codexDaybreakSupport, codexPrioritySupport, codexUltrafastSupport, subscriptionModelRequestPolicySchema, subscriptionWebSearchSupported } from './subscription-service-tier'
import type { SubscriptionCatalogueModel, SubscriptionModelRequestPolicy, SubscriptionPrioritySupport } from './subscription-service-tier'
import { channel } from 'node:diagnostics_channel'
import { daybreakTierFromProgram } from './model-capabilities'
const subscriptionLogFailureChannel = channel('mikka:subscription:log-emit-failed')

// Matches modelRequestMaxBytes in the Go worker. The conversation's 100k
// compaction estimate excludes the system prompt and tool schemas.
const MODEL_REQUEST_MAX_BYTES = SUBSCRIPTION_CHAT_MAX_BYTES
// Allowlisted upstream OpenAI ChatGPT/Codex quota tier strings (`plan_type`),
// distinct from Mikka workspace entitlement plans.
const UPSTREAM_CODEX_QUOTA_TIERS: ReadonlySet<string> = new Set(['plus', 'pro', 'free', 'team', 'business', 'enterprise', 'go'])
function isUpstreamCodexQuotaTier(tier: unknown): tier is string {
  return typeof tier === 'string' && UPSTREAM_CODEX_QUOTA_TIERS.has(tier)
}
/** A provider's reasoning level name, as the worker passes it on (short lowercase word). */
const EFFORT_NAME = /^[a-z][a-z0-9_-]{0,15}$/

export interface SubscriptionCapabilities {
  /** Whether the route runs for this subscription owner (lib/subscription-routes.ts). */
  ready(route: SubscriptionRoute, ownerId: string): boolean | Promise<boolean>
  nativeIsolation: 'verified_runtime' | 'none'
  oauth?: Partial<Record<'codex' | 'claude', boolean>>
}

export type SubscriptionChatTransport = (use: SubscriptionUse, modelId: string, payload: string, signal?: AbortSignal) => Promise<Response>

type ModelBinding = HostedSubscriptionSnapshot | (SubscriptionBinding & { modelId: string })

export class SubscriptionService {
  private readonly modelRequestPolicy?: SubscriptionModelRequestPolicy
  constructor(readonly repository: SubscriptionRepository,
    readonly worker: (scope: ReturnType<SubscriptionRepository['scope']>) => SubscriptionWorkerClient,
    readonly capabilities: SubscriptionCapabilities,
    readonly quota: (provider: 'codex' | 'claude', result: {status: number; body: unknown}) => Promise<QuotaSnapshot> | QuotaSnapshot = readSubscriptionQuota,
    readonly workspace: (ownerId: string, workspaceId: string, consumerId?: string) => Promise<void> = async () => { throw new SubscriptionRefusal('account_unavailable', { detail: 'workspace_hook_absent' }) },
    readonly admitModel: (scope: { ownerId: string; workspaceId: string; runId?: string }, model: string, route: string, signal?: AbortSignal, auditAllowed?: boolean) => Promise<void> = async (...args) => {
      const { assertSubscriptionModelTransport } = await import('./model-admission/runtime')
      await assertSubscriptionModelTransport(...args)
    },
    modelRequestPolicy?: SubscriptionModelRequestPolicy,
    readonly chatTransport?: SubscriptionChatTransport) {
    this.modelRequestPolicy = modelRequestPolicy === undefined ? undefined : subscriptionModelRequestPolicySchema.parse(modelRequestPolicy)
  }

  /** A binding belongs to the execution workspace. Its owner's connection may originate elsewhere. */
  private async currentBinding(use: SubscriptionUse, expected?: ModelBinding, includeCatalog = false) {
    const { binding, connection } = await this.repository.bindingConnection(use.ownerId, use.bindingId, includeCatalog)
    if (binding.id !== use.bindingId || binding.ownerId !== use.ownerId || binding.workspaceId !== use.workspaceId || binding.consumerId !== use.consumerId
      || (expected && (binding.modelId !== expected.modelId || binding.route !== expected.route
        || binding.connectionId !== expected.connectionId || binding.connectionRevision !== expected.connectionRevision)))
      throw new SubscriptionRefusal('binding_mismatch', { detail: 'scope_mismatch' })
    if (!connection) throw new SubscriptionRefusal('account_unavailable')
    if (connection.paused) throw new SubscriptionRefusal('account_unavailable', { detail: 'account_paused' })
    if (expected && 'type' in expected && (connection.ownerId !== expected.ownerId || connection.state !== 'connected' || Number(connection.epoch) !== expected.connectionRevision))
      throw new SubscriptionRefusal('binding_mismatch', { detail: 'frozen_connection_changed' })
    return { binding, connection }
  }

  async check(use: SubscriptionUse, signal?: AbortSignal, modelOverride?: string | null, includeCatalog = false, expected?: ModelBinding) {
    throwIfModelCancelled(signal)
    const selected = expected ?? (await this.currentBinding(use)).binding
    if (use.execution === 'model' && modelOverride !== undefined && modelOverride !== selected.modelId)
      throw new SubscriptionRefusal('binding_mismatch', { detail: 'chat_model_mismatch' })
    await this.workspace(use.ownerId, use.workspaceId, use.consumerId)
    throwIfModelCancelled(signal)
    const readiness = (await this.capabilities.ready(selected.route, use.ownerId)) ? 'ready' : 'unavailable'
    const { binding: { modelId: boundModel, ...binding }, connection: row } = await this.currentBinding(use, selected, includeCatalog)
    throwIfModelCancelled(signal)
    const modelId = modelOverride ?? boundModel
    const quotaModel = modelOverride === null ? undefined : modelId
    const revision = Number(row.epoch)
    const baseQuota = { vendor: row.provider === 'codex' ? 'codex' : 'claude_code', status: 'unknown', source: 'local_credentials', plan: null, observedAt: new Date().toISOString(), windows: [] }
    let quota = quotaSnapshotSchema.safeParse(row.quota).data ?? quotaSnapshotSchema.parse(baseQuota)
    let current = row
    // Probe only after scope/state/revision and server-side capability checks.
    if ((use.execution !== 'native' || this.capabilities.nativeIsolation === 'verified_runtime') && readiness === 'ready' && row.state === 'connected' && revision === binding.connectionRevision && (subscriptionQuotaState(quota, binding.route, Date.now(), quotaModel) === 'unknown' || Date.now() - Date.parse(quota.observedAt) > 45_000)) {
      const client = this.worker(this.repository.scope(row)).forUse(use)
      await client.call(use.execution === 'model' && !use.runId ? 'prepareStream' : 'prepare', { revision }, signal)
      const result = await client.call<{status: number; body: unknown}>('quota', { revision }, signal)
      quota = quotaSnapshotSchema.parse(await this.quota(row.provider, result))
      await this.repository.saveQuota(row, quota)
      // Recheck the execution workspace policy and the credential epoch after the probe.
      current = (await this.currentBinding(use, selected, includeCatalog)).connection
      throwIfModelCancelled(signal)
    }
    const authorized = authorizeSubscriptionUse(use, {
      binding, modelId: quotaModel,
      connection: { id: current.id, ownerId: current.ownerId, workspaceId: current.workspaceId, provider: current.provider === 'codex' ? 'openai' : 'anthropic', revision: Number(current.epoch), state: current.state === 'connected' ? 'connected' : current.state === 'disconnected' ? 'disconnected' : current.state === 'pending' ? 'pending' : 'reconnect_required', quota },
      backend: { connectionId: row.id, connectionRevision: revision, ownerId: row.ownerId, workspaceId: row.workspaceId, route: binding.route, readiness, billing: 'subscription_only', isolation: use.execution === 'native' ? this.capabilities.nativeIsolation : 'credential_broker' }
    })
    return {
      ...authorized, modelId, scope: this.repository.scope(current),
      ...(includeCatalog ? {
        webSearch: !use.runId && binding.route === `${current.provider}_cpa` && subscriptionWebSearchSupported(current.modelCatalog, revision, modelId) ? authorized.connection.provider : undefined,
        codexPrioritySupport: current.provider === 'codex' ? codexPrioritySupport(current.modelCatalog, revision, modelId) : 'unknown' as const,
        codexUltrafastSupport: current.provider === 'codex' ? codexUltrafastSupport(current.modelCatalog, revision, modelId) : 'unknown' as const,
        claudeFastSupport: current.provider === 'claude' ? claudeFastSupport(current.modelCatalog, revision, modelId) : 'unknown' as const,
        codexDaybreakTiers: current.provider === 'codex' ? codexDaybreakSupport(current.modelCatalog, revision, modelId) : [],
      } satisfies SubscriptionPrioritySupport & { webSearch?: NativeWebSearchBackend } : {}),
    }
  }
  async model(use: SubscriptionUse, signal?: AbortSignal, frozen?: HostedSubscriptionSnapshot) {
    if (use.execution !== 'model') throw new SubscriptionRefusal('binding_mismatch', { detail: 'model_execution_required' })
    const binding = frozen ?? (await this.currentBinding(use)).binding
    const { modelId } = binding
    const admit = (callSignal = signal) =>
      this.admitModel({ workspaceId: use.workspaceId, ownerId: use.ownerId, runId: use.runId }, modelId, binding.route, callSignal, false)
    const check = (callSignal = signal, includeCatalog = false) => this.check(use, callSignal, undefined, includeCatalog, binding)
    await admit()
    throwIfModelCancelled(signal)
    if (frozen) await this.currentBinding(use, frozen)
    const { connection } = await check()
    const model = createSubscriptionChatModel(modelId, async init => {
      if (typeof init?.body !== 'string') {
        await logRequestFailure('body_invalid', null)
        throw new SubscriptionRefusal('backend_unavailable', { detail: 'request_body_not_string' })
      }
      const bytes = Buffer.byteLength(init.body, 'utf8')
      if (bytes > MODEL_REQUEST_MAX_BYTES) {
        await logRequestFailure('payload_too_large', bytes)
        throw new SubscriptionRefusal('backend_unavailable', { detail: 'payload_over_transport_limit' })
      }
      const payload = JSON.parse(init.body)
      if (payload.model !== binding.modelId || payload.stream !== true) throw new SubscriptionRefusal('binding_mismatch', { detail: 'stream_request_mismatch' })
      const codexTierIntent = binding.route === 'codex_cpa' ? this.modelRequestPolicy?.codexServiceTier : undefined
      const codexCyberIntent = binding.route === 'codex_cpa' ? this.modelRequestPolicy?.codexCyberAccessProgram : undefined
      const claudeFastIntent = binding.route === 'claude_cpa' && this.modelRequestPolicy?.claudeSpeed === 'fast'
      const callSignal = init.signal ?? signal
      const authorized = await check(callSignal, Boolean(codexTierIntent || claudeFastIntent || codexCyberIntent))
      // Only server policy and this fresh catalogue authorize a paid tier or access program.
      delete payload.access_programs
      if (binding.route === 'codex_cpa') {
        delete payload.service_tier
        Object.assign(payload, approvedSubscriptionPolicyFields(this.modelRequestPolicy, 'openai', authorized))
        if (codexTierIntent) {
          const capability = codexTierIntent === 'ultrafast' ? (authorized.codexUltrafastSupport ?? 'unknown') : (authorized.codexPrioritySupport ?? 'unknown')
          await writeSubscriptionLog('info', identity => ({ msg: 'subscription_service_tier_policy', intent: codexTierIntent, capability, requested: payload.service_tier === 'priority' || payload.service_tier === 'ultrafast' ? payload.service_tier : 'omitted', ...identity }))
        }
      } else if (binding.route === 'claude_cpa') {
        delete payload.speed
        Object.assign(payload, approvedSubscriptionPolicyFields(this.modelRequestPolicy, 'anthropic', authorized))
      }
      const prepared = JSON.stringify(payload)
      if (Buffer.byteLength(prepared, 'utf8') > MODEL_REQUEST_MAX_BYTES)
        throw new SubscriptionRefusal('backend_unavailable', { detail: 'prepared_payload_over_transport_limit' })
      if (this.chatTransport) {
        await admit(callSignal)
        return this.chatTransport(use, modelId, prepared, callSignal)
      }
      const { streamSubscriptionChat } = await import('./subscription-chat-bridge')
      return streamSubscriptionChat(use, modelId, callSignal, () => this.startChat(use, authorized, payload, callSignal))
    })
    return wrapLanguageModel({
      model,
      middleware: {
        specificationVersion: 'v4',
        // Each SDK step rechecks the binding, including repeated tool calls.
        async transformParams({ params }) {
          const abortSignal = signal && params.abortSignal && signal !== params.abortSignal ? AbortSignal.any([signal, params.abortSignal]) : params.abortSignal ?? signal
          if (frozen) await admit(abortSignal)
          await check(abortSignal)
          return { ...params, abortSignal }
        },
        wrapStream: async ({ doStream, params }) => {
          const { prompt, tools, providerOptions, headers, abortSignal } = params
          return subscriptionStream(() => {
            const search = nativeWebSearchBackendForTools(tools)
            return search ? this.nativeSearchModel(use, binding, search, abortSignal ?? signal).doStream(params) : doStream()
          }, {
            credential: 'subscription', appVersion: APP_BUILD,
            provider: connection.provider === 'openai' ? 'codex' : 'claude_code',
            requestBodyValues: { prompt, tools, providerOptions, headers },
          }, logGenerationFailure, abortSignal, signal)
        },
      },
    })
  }

  async modelSearchBackend(use: SubscriptionUse, refresh = false): Promise<NativeWebSearchBackend | undefined> {
    if (use.execution !== 'model' || use.runId) return
    const { binding, connection: row } = await this.repository.bindingConnection(use.ownerId, use.bindingId, true)
    if (binding.workspaceId !== use.workspaceId || binding.consumerId !== use.consumerId || !row || row.paused
      || row.state !== 'connected' || binding.connectionRevision !== Number(row.epoch) || binding.route !== `${row.provider}_cpa`) return
    if (refresh && row.modelCatalog?.webSearchVersion !== 1 && !row.modelCatalog?.webSearchSupport) {
      const [{ pool }, { ExecutionSettings }] = await Promise.all([import('./db'), import('./execution-settings')])
      try {
        await new ExecutionSettings(pool).refreshSubscriptionCatalogue(use.ownerId, row.id,
          (ownerId, connectionId) => this.models(ownerId, connectionId, AbortSignal.timeout(8000)))
      } catch (error) { await logWarning('subscription_search_catalogue_refresh_failed', error); return }
      return this.modelSearchBackend(use)
    }
    if (subscriptionWebSearchSupported(row.modelCatalog, Number(row.epoch), binding.modelId)) return row.provider === 'claude' ? 'anthropic' : 'openai'
  }

  private nativeSearchModel(use: SubscriptionUse, binding: ModelBinding, protocol: NativeWebSearchBackend, signal?: AbortSignal) {
    const { modelId } = binding
    return createSubscriptionSearchModel(modelId, protocol, async init => {
      const callSignal = init?.signal ?? signal
      if (typeof init?.body !== 'string' || Buffer.byteLength(init.body, 'utf8') > MODEL_REQUEST_MAX_BYTES)
        throw new SubscriptionRefusal('backend_unavailable', { detail: 'search_payload_invalid' })
      const payload = JSON.parse(init.body)
      if (payload.model !== modelId || payload.stream !== true) throw new SubscriptionRefusal('binding_mismatch', { detail: 'search_request_mismatch' })
      const authorized = await this.check(use, callSignal, undefined, true, binding)
      if (authorized.webSearch !== protocol) throw new SubscriptionRefusal('binding_mismatch', { detail: 'native_search_unavailable' })
      await this.admitModel({ workspaceId: use.workspaceId, ownerId: use.ownerId }, modelId, authorized.binding.route, callSignal)
      const [{ pool }, { admitWebRequest }] = await Promise.all([import('./db'), import('./search/rate-limit')])
      if (!await admitWebRequest(pool, use.ownerId, callSignal)) throw new WorkerRefusal('subscription_rate_limited')
      const headers = new Headers(init.headers)
      const body: Record<string, unknown> = { ...modelGatewayProtocolBody(protocol, payload), model: modelId }
      delete body.metadata
      delete body.service_tier
      const approvedFields = {
        ...(protocol === 'openai' ? { store: false } : {}),
        ...approvedSubscriptionPolicyFields(this.modelRequestPolicy, protocol, authorized),
      }
      const request = {
        path: protocol === 'anthropic' ? '/v1/messages' : '/responses',
        body: { ...body, ...approvedFields },
        headers: Object.fromEntries(['accept', 'anthropic-version', 'anthropic-beta'].flatMap(name => {
          const value = headers.get(name)
          return value ? [[name, value]] : []
        })),
      }
      if (protocol === 'anthropic' && 'speed' in approvedFields)
        request.headers['anthropic-beta'] = [request.headers['anthropic-beta'], 'fast-mode-2026-02-01'].filter(Boolean).join(',')
      const { streamSubscriptionModelSearch } = await import('./subscription-chat-bridge')
      return streamSubscriptionModelSearch(use, modelId, protocol, callSignal,
        () => this.worker(authorized.scope).forUse(use).modelSearchRequest(authorized.binding.connectionRevision, request, callSignal))
    })
  }
  /** Revalidate live custody before starting a CPA stream. */
  async openLiteLLMChat(use: SubscriptionUse, modelId: string, payload: unknown, signal?: AbortSignal) {
    if (use.execution !== 'model') throw new SubscriptionRefusal('binding_mismatch', { detail: 'chat_execution_required' })
    return this.startChat(use, await this.check(use, signal, modelId), payload, signal)
  }
  private async startChat(use: SubscriptionUse, { binding, scope, modelId }: Awaited<ReturnType<SubscriptionService['check']>>, payload: unknown, signal?: AbortSignal) {
    await this.admitModel({ workspaceId: binding.workspaceId, ownerId: use.ownerId, runId: use.runId }, modelId, binding.route, signal)
    const client = this.worker(scope).forUse(use)
    return { start: () => client.stream(binding.connectionRevision, modelId, payload, signal) }
  }
  async nativeRun(ownerId: string, deviceId: string, runId: string) {
    const { rows } = await this.repository.pool.query(`select b.id,b."workspaceId",b."consumerId",b.route,b."modelId",r."agentDefinition" from byos_native_runs n join agent_runs r on r.id=n."runId" join agents a on a.id=r."agentId" join devices d on d.id=r."deviceId" and d."ownerId"=r."userId" and d.enabled=true join byos_bindings b on b.id=n."bindingId" where r.id=$1 and r."userId"=$2 and r."deviceId"=$3 and a."userId"=$2 and ${runMayUseCredentialSql('b."ownerId"', '$2', 'b."workspaceId"')} and b."consumerId"=a.id::text and d.harnesses @> jsonb_build_array(jsonb_build_object('harness',r."agentDefinition"->>'harness','installed',true,'subscriptionBroker',true))
      and not exists (select 1 from jsonb_array_elements(d.harnesses) info where info->>'harness'=r."agentDefinition"->>'harness' and info ? 'subscriptionPreflight')
      and r.status in ('preparing','running','paused','waiting_input') and r."leaseExpiresAt">now() and r."stopRequestedAt" is null`, [runId,ownerId,deviceId])
    if (!rows[0]) throw new SubscriptionRefusal('account_unavailable', { detail: 'native_run_not_found' })
    const row=rows[0]
    if (!workerSubscriptionMatches(row.agentDefinition, row)) throw new SubscriptionRefusal('binding_mismatch', { detail: 'harness_contract_mismatch' })
    return {ownerId,workspaceId:row.workspaceId,consumerId:row.consumerId,bindingId:row.id,execution:'native',runId} as const
  }
  async nativeContext(use: SubscriptionUse, signal?: AbortSignal, requireModelCatalogue = false) {
    return measureSubscriptionNative('context', use.runId, async timing => {
      const { binding } = await timing.measure('binding', () => this.currentBinding(use))
      const selectedModel = await timing.measure('selection', () => this.nativeRunSelection(use, binding))
      const scope = { ownerId: use.ownerId, workspaceId: binding.workspaceId, runId: use.runId }
      // Context probes enforce policy without recording a model generation.
      await timing.measure('admit_before', () => this.admitModel(scope, selectedModel ?? binding.modelId, binding.route, signal, false))
      const authorized=await timing.measure('access', () => this.check(use,signal,selectedModel ?? null,false,binding))
      await timing.measure('admit_after', () => this.admitModel(scope, selectedModel ?? binding.modelId, binding.route, signal, false))
      const row=await timing.measure('connection', () => this.repository.connection(use.ownerId,binding.connectionId))
      // Requested only by a daemon that could not resolve a full ID through its
      // shortcut menu. The evidence belongs to this exact authorized binding and
      // credential epoch; a different account's catalogue grants nothing.
      if (requireModelCatalogue && (binding.route !== 'claude_code_cli' || row.state !== 'connected'
        || row.paused || Number(row.epoch) !== authorized.binding.connectionRevision
        || !row.modelCatalog || Number(row.modelCatalog.revision) !== Number(row.epoch)
        || !Array.isArray(row.modelCatalog.models) || !row.modelCatalog.models.includes(binding.modelId))) {
        throw new SubscriptionRefusal('binding_mismatch', { detail: 'catalogue_out_of_epoch' })
      }
      const client=this.worker(this.repository.scope(row)).forUse(use)
      await timing.measure('prepare', () => client.call('prepare',{revision:authorized.binding.connectionRevision},signal))
      const info=await timing.measure('context', () => client.call<{accountId:string;plan?:string;expiresAt:string}>('nativeContext',{revision:authorized.binding.connectionRevision},signal))
      return nativeBrokerContextSchema.parse({ accountId: info.accountId, ...(info.plan ? { plan: info.plan } : {}),
        expiresAt: typeof info.expiresAt === 'string' ? new Date(info.expiresAt).toISOString() : info.expiresAt,
        route: binding.route, modelId: selectedModel ?? binding.modelId, revision: authorized.binding.connectionRevision })
    })
  }
  async nativeRequest(use: SubscriptionUse, request: NativeBrokerRequest, signal?: AbortSignal) {
    return measureSubscriptionNative('request', use.runId, async timing => {
      const { binding } = await timing.measure('binding', () => this.currentBinding(use))
      if(!request.body || typeof request.body!=='object' || Array.isArray(request.body) || !('model' in request.body) || typeof request.body.model!=='string' || !subscriptionModelId.safeParse(request.body.model).success)throw new SubscriptionRefusal('binding_mismatch', { detail: 'model_field_invalid' })
      const selectedModel = await timing.measure('selection', () => this.nativeRunSelection(use, binding))
      if (selectedModel !== undefined && request.body.model!==selectedModel) throw new SubscriptionRefusal('binding_mismatch', { detail: 'model_not_selected' })
      if(binding.route==='codex_cli'?request.path!=='/responses':binding.route!=='claude_code_cli'||!['/v1/messages','/v1/messages?beta=true','/v1/messages/count_tokens'].includes(request.path))throw new SubscriptionRefusal('backend_unavailable', { detail: 'route_not_allowed_for_binding' })
      const scope = { ownerId: use.ownerId, workspaceId: binding.workspaceId, runId: use.runId }
      const model = request.body.model
      await timing.measure('admit_before', () => this.admitModel(scope, model, binding.route, signal))
      const authorized=await timing.measure('access', () => this.check(use,signal,model,false,binding))
      await timing.measure('admit_after', () => this.admitModel(scope, model, binding.route, signal))
      const row=await timing.measure('connection', () => this.repository.connection(use.ownerId,binding.connectionId))
      let forwardedRequest = request
      if ('access_programs' in request.body) {
        const body = { ...(request.body as Record<string, unknown>) }
        const requestedCyber = body.access_programs && typeof body.access_programs === 'object' && !Array.isArray(body.access_programs)
          ? (body.access_programs as { cyber?: unknown }).cyber : undefined
        const tier = binding.route === 'codex_cli' ? daybreakTierFromProgram(requestedCyber) : undefined
        const supported = tier ? codexDaybreakSupport(row.modelCatalog, Number(row.epoch), model).includes(tier) : false
        delete body.access_programs
        if (supported && typeof requestedCyber === 'string') body.access_programs = { cyber: requestedCyber }
        forwardedRequest = { ...request, body }
      }
      return timing.measure('provider_headers', () => this.worker(this.repository.scope(row)).forUse(use).nativeRequest(authorized.binding.connectionRevision,forwardedRequest,signal))
    })
  }
  private async nativeRunSelection(use: SubscriptionUse, binding: { id: string; route: string; modelId: string }): Promise<string | undefined> {
    if (!use.runId) return binding.modelId
    const row=(await this.repository.pool.query(`SELECT r."userId",r."agentDefinition" FROM agent_runs r JOIN byos_native_runs n ON n."runId"=r.id JOIN byos_bindings b ON b.id=n."bindingId" WHERE r.id=$1 AND b."ownerId"=$2 AND ${runMayUseCredentialSql('$2', 'r."userId"', 'b."workspaceId"')} AND r."agentId"::text=$3 AND n."bindingId"=$4 AND r.status IN ('preparing','running','paused','waiting_input') AND r."leaseExpiresAt">now() AND r."stopRequestedAt" IS NULL`,[use.runId,use.ownerId,use.consumerId,use.bindingId])).rows[0]
    if (!row || typeof row.userId !== 'string' || !row.userId) throw new SubscriptionRefusal('binding_mismatch', { detail: 'owner_id_invalid' })
    if (!workerSubscriptionMatches(row.agentDefinition, binding)) throw new SubscriptionRefusal('binding_mismatch', { detail: 'harness_contract_mismatch' })
    if (row.agentDefinition.cliModelSelection === 'auto') return undefined
    return row.agentDefinition.cliModelSelection === 'explicit' ? row.agentDefinition.model : binding.modelId
  }
  private async notifyIfConnectionStateChanged(ownerId: string, id: string, previousState: string) {
    try {
      const now = await this.repository.connection(ownerId, id)
      if (now.state !== previousState) await ownerSettingsChanged(this.repository.pool, ownerId)
    } catch (error) {
      if (!(error instanceof SubscriptionRefusal && error.code === 'account_unavailable')) await logWarning('subscription_state_notify_failed', error)
    }
  }
  /** Fresh allowance for model admission, under the same owner custody as Usage.
   * Settings-only account/profile reads and account writes stay in usage(). */
  async allowance(ownerId: string, id: string, signal?: AbortSignal): Promise<void> {
    const row = await this.repository.connection(ownerId, id)
    if (row.state !== 'connected') return
    try {
      const result = await this.worker(this.repository.scope(row)).call<Pick<WorkerUsage, 'status' | 'body'>>('allowance', { revision: Number(row.epoch) }, signal)
      const quota = quotaSnapshotSchema.parse(await this.quota(row.provider, result))
      const upstreamTier = result.body && typeof result.body === 'object' && 'plan_type' in result.body ? result.body.plan_type : undefined
      // Only the already-returned, allowlisted Codex quota tier is new metadata.
      // Claude and missing/unknown tiers keep the current DB value in the same
      // epoch-fenced UPDATE, including a Settings change during this await.
      const hasUpstreamTier = row.provider === 'codex' && result.status === 200
        && isUpstreamCodexQuotaTier(upstreamTier) && typeof quota.plan === 'string' && quota.plan.length > 0
      await this.repository.saveQuota(row, quota, hasUpstreamTier ? undefined : { preservePlan: true })
    } catch { await this.notifyIfConnectionStateChanged(ownerId, id, row.state) }
  }
  /** The owner's own Settings read: no binding, a connected revision only.
   * Never throws for a provider or worker failure: the row degrades instead,
   * keeping the last known email. */
  async usage(ownerId: string, id: string, signal?: AbortSignal): Promise<SubscriptionUsage> {
    const row = await this.repository.connection(ownerId, id)
    if (row.state !== 'connected') return failedUsage(row.id, 'unavailable', row.accountLabel)
    try {
      const result = await this.worker(this.repository.scope(row)).call<WorkerUsage>('usage', { revision: Number(row.epoch) }, signal)
      // The same safe provider projection drives Settings and the next Bot/Agent
      // use. saveQuota fences the read to this owner and connected revision.
      await this.repository.saveQuota(row, quotaSnapshotSchema.parse(await this.quota(row.provider, result)))
      const usage = parseSubscriptionUsage(row.id, row.provider, result)
      if (usage.account && usage.account !== row.accountLabel)
        await this.repository.saveAccountLabel(row, usage.account).catch(error => logWarning('subscription_account_label_save_failed', error))
      return { ...usage, account: usage.account ?? accountLabel(row.accountLabel) }
    } catch {
      // The list shows a connection the runtime itself moved to reconnect_required; open 模型与订阅 pages re-read it.
      await this.notifyIfConnectionStateChanged(ownerId, id, row.state)
      return failedUsage(row.id, 'unavailable', row.accountLabel)
    }
  }
  /** Account catalogue refresh; no inference, no static model names or binding required. */
  async models(ownerId: string, id: string, signal?: AbortSignal): Promise<(SubscriptionCatalogueModel & { name: string })[]> {
    // The owner's own account-level read: no workspace membership needed (decision 2026-10-31-2130).
    const row = await this.repository.connection(ownerId, id)
    if (row.state !== 'connected') throw new SubscriptionRefusal('account_unavailable', { detail: 'connection_not_connected' })
    const result = await this.worker(this.repository.scope(row)).call<unknown>('models', { revision: Number(row.epoch) }, signal)
    const current = await this.repository.connection(ownerId, id)
    if (current.state !== 'connected' || current.epoch !== row.epoch) throw new SubscriptionRefusal('stale_binding', { detail: 'connection_epoch_changed' })
    if (!Array.isArray(result) || result.length > 500) throw new SubscriptionRefusal('backend_unavailable', { detail: 'catalogue_response_invalid' })
    const options = new Map<string, SubscriptionCatalogueModel & { name: string }>()
    for (const item of result) {
      if (!item || typeof item !== 'object' || !subscriptionModelId.safeParse(item.id).success || typeof item.name !== 'string' || !item.name.trim() || item.name.length > 200 || Array.from(item.name as string).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) throw new SubscriptionRefusal('backend_unavailable', { detail: 'catalogue_entry_invalid' })
      if ([item.prioritySupported, item.ultrafastSupported, item.fastSupported].some(flag => flag !== undefined && typeof flag !== 'boolean')) throw new SubscriptionRefusal('backend_unavailable', { detail: 'catalogue_priority_flag_invalid' })
      if (item.webSearchSupported !== undefined && typeof item.webSearchSupported !== 'boolean') throw new SubscriptionRefusal('backend_unavailable', { detail: 'catalogue_web_search_flag_invalid' })
      if (item.efforts !== undefined && (!Array.isArray(item.efforts) || item.efforts.length > 12 || item.efforts.some((level: unknown) => typeof level !== 'string' || !EFFORT_NAME.test(level)))) throw new SubscriptionRefusal('backend_unavailable', { detail: 'catalogue_effort_invalid' })
      if (item.defaultEffort !== undefined && (typeof item.defaultEffort !== 'string' || !item.efforts?.includes(item.defaultEffort))) throw new SubscriptionRefusal('backend_unavailable', { detail: 'catalogue_default_effort_invalid' })
      if (item.daybreak !== undefined && (!Array.isArray(item.daybreak) || item.daybreak.length > 2 || item.daybreak.some((tier: unknown) => tier !== 'blue' && tier !== 'red'))) throw new SubscriptionRefusal('backend_unavailable', { detail: 'catalogue_daybreak_invalid' })
      if (!options.has(item.id)) options.set(item.id, {
        id: item.id, name: item.name,
        ...(row.provider === 'codex' && typeof item.prioritySupported === 'boolean' ? { prioritySupported: item.prioritySupported } : {}),
        ...(row.provider === 'codex' && typeof item.ultrafastSupported === 'boolean' ? { ultrafastSupported: item.ultrafastSupported } : {}),
        ...(row.provider === 'claude' && typeof item.fastSupported === 'boolean' ? { fastSupported: item.fastSupported } : {}),
        ...(typeof item.webSearchSupported === 'boolean' ? { webSearchSupported: item.webSearchSupported } : {}),
        ...(Array.isArray(item.efforts) ? { efforts: [...new Set(item.efforts as string[])] } : {}),
        ...(typeof item.defaultEffort === 'string' ? { defaultEffort: item.defaultEffort } : {}),
        ...(row.provider === 'codex' && Array.isArray(item.daybreak) && item.daybreak.length ? { daybreak: [...new Set(item.daybreak as ('blue' | 'red')[])] } : {}),
      })
    }
    return [...options.values()]
  }
  async status(ownerId: string, id: string, signal?: AbortSignal) {
    const row = await this.repository.connection(ownerId, id)
    const status = await this.worker(this.repository.scope(row)).call<WorkerMetadata>('status', {}, signal)
    return { id: row.id, provider: row.provider, state: status.state, revision: status.revision, cleanup: status.cleanup }
  }
  async cleanupBatch() {
    // Operator-authenticated caller only. Each worker remains fixed to one
    // owner/connection; this never lists or exports credential values.
    const expired = await expireSubscriptionAcquisitions(this.repository.pool)
    await Promise.all(expired.ownerIds.map(ownerId => ownerSettingsChanged(this.repository.pool, ownerId)))
    const { rows } = await this.repository.pool.query(`with due as(${CLEANUP_DUE_SQL}) select c.id,c."ownerId",c."workspaceId",c.provider from due d join byos_connections c on c.id=d."connectionId" group by c.id,c."ownerId",c."workspaceId",c.provider order by coalesce(max(d.attempted),'epoch'::timestamptz),c.id limit 2`)
    const results = []
    for (const row of rows) {
      try { results.push(await this.worker(this.repository.scope(row)).call<{pending: number; failed: number; providerRevocation: 'not_implemented'}>('cleanup')) }
      catch { results.push({ pending: null, failed: true }) }
    }
    return { expired: expired.expired, processed: results.length, results }
  }
}

async function writeSubscriptionLog(level: 'info' | 'warn', build: (identity: Awaited<ReturnType<typeof stepIdentity>>) => Record<string, unknown>) {
  try {
    const line = JSON.stringify({ level, ...build(await stepIdentity()) })
    if (level === 'info') console.info(line); else console.warn(line)
  } catch { subscriptionLogFailureChannel.publish({ event: 'subscription_log_emit_failed', level }) }
}

const nullableIdentity = (identity: Awaited<ReturnType<typeof stepIdentity>>) =>
  ({ workflowRunId: identity.workflowRunId ?? null, stepId: identity.stepId ?? null, attempt: identity.attempt ?? null })
const logWarning = (msg: string, error: unknown, stage?: string) =>
  writeSubscriptionLog('warn', identity => {
    const details = generationFailureDetails(error)
    const code = (error instanceof SubscriptionRefusal || error instanceof WorkerRefusal) && knownSubscriptionFailure(error.code)
      ? error.code : details.errorClass
    return { msg, code, ...(stage ? { stage, ...details } : {}), ...nullableIdentity(identity) }
  })
const logGenerationFailure = (stage: string, error: unknown) => logWarning('subscription_generation_failed', error, stage)
const logRequestFailure = (reason: 'body_invalid' | 'payload_too_large', bytes: number | null) =>
  writeSubscriptionLog('warn', identity => ({ msg: 'subscription_request_failure', phase: 'host_input', reason, bytes, limit: MODEL_REQUEST_MAX_BYTES, ...nullableIdentity(identity) }))

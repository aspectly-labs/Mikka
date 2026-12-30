import 'server-only'
import { GatewayError } from '@ai-sdk/gateway'
import { randomUUID } from 'node:crypto'
import type { LanguageModel } from 'ai'
import { modelAdmission } from '@/lib/model-admission/runtime'
import { ModelAdmissionError } from '@/lib/model-admission/contract'
import { createLiteLLMModel, liteLLMBaseUrl, liteLLMCost, liteLLMGenerationId } from '@/lib/model-gateway/litellm-client'
import { creditsModel, managedSearchBackend } from '../credits-models'
import { nativeWebSearchBackendForTools } from '@/lib/model-gateway/provider-config'
import { creditModeError } from '@/lib/model-gateway/upstream'
import type { ModelRoutingEffort, ModelSpeedMode } from '../model-routing'
import { hostedBillingScope } from './context'
import { checkAbuseAlerts } from './alerts'
import { canUseMikkaPaid, hostedUsage as defaultHostedUsage } from './runtime'
import type { HostedUsageStore } from './store'
import { withSharedCredits } from '@/lib/credit-shares'
import { observedModel, recordAiRoute, recordAiUsage, type AiMetadata } from '@/lib/tracing/ai'
import { modelTokenUsage, stepIdentity } from '@/lib/model-call-timing'
import { hostedCallId } from '@mikka/protocol/hosted-call-id'
import { isGatewayGenerationId } from '@mikka/protocol/model-gateway-generation-id'
import { HOSTED_CALL_TIMEOUT_MS, PaidResourceError, UnsentModelRoleError } from './policy'
import { runtimeEnv } from '@/lib/env/server'
type Model = Extract<LanguageModel, { specificationVersion: 'v4' }>

/** Server-owned billing adapter. Callers cannot provide this through model options. */
export interface HostedModelBilling {
  usage: Pick<HostedUsageStore, 'metered' | 'reserve' | 'settle' | 'recordGeneration'>
  admit(workspaceId: string): Promise<unknown>
}
export const HOSTED_MODEL_BILLING_VERSION = 1

/** Admission precedes reservation and every outbound model call. */
export async function admitHostedModel(scope: { workspaceId: string; ownerId?: string }, modelId: string,
  options: { signal?: AbortSignal; auditAllowed?: boolean } = {}) {
  const billing = hostedBillingScope.getStore()
  const ownerId = scope.ownerId ?? (billing?.workspaceId === scope.workspaceId ? billing.ownerId : undefined)
  const endpoint = liteLLMBaseUrl()
  if (!endpoint) throw new ModelAdmissionError('modelRouteDenied')
  return modelAdmission.litellm({ ...scope, ownerId }, modelId, endpoint, options)
}

type CallArgs = Parameters<Model['doGenerate']>[0]

function gatewayErrorGenerationId(error: unknown) {
  const id = GatewayError.isInstance(error) ? error.generationId : undefined
  return id && isGatewayGenerationId(id) ? id : undefined
}

type StreamResult = Awaited<ReturnType<Model['doStream']>>
type ProviderReceipt = Pick<Awaited<ReturnType<Model['doGenerate']>>, 'usage' | 'providerMetadata'>

async function settleReceipt(store: HostedModelBilling['usage'], id: string, result: ProviderReceipt, generationId?: string) {
  const cost = liteLLMCost(result.providerMetadata)
  recordAiUsage(result.usage)
  recordAiRoute({ totalCostUsd: cost === null ? null : cost / 1_000_000 })
  const tokens = modelTokenUsage(result.usage)
  const state = await store.settle(
    id,
    cost,
    result.usage.inputTokens.total ?? 0,
    result.usage.outputTokens.total ?? 0,
    liteLLMGenerationId(result.providerMetadata) ?? generationId,
    result.usage.inputTokens.total === undefined || result.usage.outputTokens.total === undefined
      ? null : { read: tokens.cacheReadTokens, write: tokens.cacheWriteTokens },
  )
  return store.metered === false || (state !== 'unknown' && (cost !== null || state === 'queued'))
}

async function wrapHostedStream(hostedUsage: HostedModelBilling['usage'], id: string, result: StreamResult): Promise<StreamResult> {
  const reader = result.stream.getReader()
  let finished = false
  let consumerCancelled = false
  let generationId = new Headers(result.response?.headers).get('x-litellm-call-id') ?? undefined
  if (generationId) {
    try { await hostedUsage.recordGeneration(id, generationId) }
    catch (error) { await reader.cancel(error); throw error }
  }
  const interrupt = async (reason: unknown) => {
    // Stop provider work immediately, even when accounting is waiting
    // for a database connection or row lock. Still await both outcomes.
    const [upstream, settlement] = await Promise.allSettled([
      reader.cancel(reason),
      finished ? Promise.resolve() : hostedUsage.settle(id, null, 0, 0, generationId),
    ])
    if (settlement.status === 'rejected') throw settlement.reason
    if (upstream.status === 'rejected') throw upstream.reason
  }
  return {
    ...result,
    stream: new ReadableStream({
      async pull(controller) {
        try {
          const { value: chunk, done } = await reader.read()
          if (done) {
            if (!finished && !consumerCancelled) await hostedUsage.settle(id, null, 0, 0, generationId)
            if (!consumerCancelled) controller.close()
            return
          }
          // Persist the lookup ID before a finish receipt can be lost to interruption.
          if (chunk.type !== 'finish' && 'providerMetadata' in chunk) {
            const observed = liteLLMGenerationId(chunk.providerMetadata)
            if (observed && observed !== generationId) {
              generationId = observed
              await hostedUsage.recordGeneration(id, observed)
            }
          }
          if (chunk.type === 'finish') {
            finished = true
            if (!await settleReceipt(hostedUsage, id, chunk, generationId)) throw new PaidResourceError('usage_cost_unavailable')
            if (hostedUsage.metered !== false) await checkAbuseAlerts()
          }
          if (!consumerCancelled) controller.enqueue(chunk)
        } catch (error) {
          generationId ??= gatewayErrorGenerationId(error)
          let failure = error
          try { await interrupt(error) } catch (cleanupError) { failure = cleanupError }
          if (!consumerCancelled) controller.error(failure)
        }
      },
      async cancel(reason) {
        consumerCancelled = true
        await interrupt(reason)
      },
    }),
  }
}

/** Every SDK tool step reaches this model boundary, including compaction. */
export async function hostedModel(
  workspaceId: string,
  modelId: string,
  provider?: Model,
  ownerId?: string,
  metadataOrBilling: AiMetadata | HostedModelBilling = {},
  serviceTier?: ModelSpeedMode,
  effort?: ModelRoutingEffort,
  pro?: true,
): Promise<Model> {
  if (pro && (effort || serviceTier)) throw new Error('model_pro_unavailable')
  const billingAdapter = 'usage' in metadataOrBilling ? metadataOrBilling as HostedModelBilling : undefined
  const metadata: AiMetadata = billingAdapter ? {} : metadataOrBilling as AiMetadata
  const hostedUsage = billingAdapter?.usage ?? defaultHostedUsage
  const billing = hostedBillingScope.getStore()
  const scope = { workspaceId, ownerId: ownerId ?? (billing?.workspaceId === workspaceId ? billing.ownerId : undefined) }
  const billingPrincipal = await withSharedCredits(workspaceId, async payer => {
    await (billingAdapter?.admit ?? canUseMikkaPaid)(payer)
    return { payer, organizationId: hostedBillingScope.getStore()?.billingOrganizationId ?? null }
  })
  if (provider) throw new ModelAdmissionError('modelRouteDenied')
  const options = { user: workspaceId, pro }
  const model = createLiteLLMModel(modelId, options)
  async function execute<T>(id: string, args: CallArgs, send: (selected: Model, prepared: CallArgs) => Promise<T>) {
    await admitHostedModel(scope, modelId, { signal: args.abortSignal, auditAllowed: false })
    // An input-size boundary, not a prepaid or estimated-cost balance check.
    const promptBytes = Buffer.byteLength(
      JSON.stringify({ prompt: args.prompt, tools: args.tools }),
    )
    if (promptBytes > 16 * 1024 * 1024)
      throw new PaidResourceError('usage_cost_unavailable')
    const search = nativeWebSearchBackendForTools(args.tools)
    // Named LiteLLM roles have their own receipts. Each catalogue spend needs a fresh, priced allocation.
    const allocated = modelId.includes('/')
    const offer = allocated ? await creditsModel(modelId) : undefined
    const unavailable = creditModeError(offer, serviceTier, pro)
    if (unavailable) throw new Error(unavailable)
    if (search) {
      if (!scope.ownerId || !offer || search !== await managedSearchBackend(modelId, offer)) throw new Error('model_native_web_search_unavailable')
      const [{ pool }, { admitWebRequest }] = await Promise.all([import('@/lib/db'), import('@/lib/search/rate-limit')])
      if (!await admitWebRequest(pool, scope.ownerId, args.abortSignal)) throw new Error('web_search_rate_limited')
    } else if (allocated && !offer) throw new PaidResourceError('usage_cost_unavailable')
    // Native search meters one inclusive receipt (docs/architecture/metronome-usage.md).
    const meter = search ? 'native_search' : pro ? 'pro' : serviceTier
    const reservation = await withSharedCredits(workspaceId, payer => hostedUsage.reserve(payer, offer ?? modelId, id, runtimeEnv(), undefined, false, meter), billingPrincipal)
    let requestStarted = false
    try {
      if (hostedUsage.metered !== false) await checkAbuseAlerts()
      await admitHostedModel(scope, modelId, { signal: args.abortSignal })
      const selected = createLiteLLMModel(modelId, { ...options, creditVendor: offer?.vendor, serviceTier,
        roleSelector: reservation?.roleSelector, callId: hostedCallId(id, await stepIdentity()) })
      // Callers cannot replace LiteLLM's routing, credentials or attribution.
      const prepared = {
        ...args, headers: undefined, reasoning: effort,
        // The managed Responses alias carries no SDK model metadata.
        providerOptions: effort && search === 'openai' ? { openai: { forceReasoning: true, reasoningSummary: null } } : undefined,
        maxOutputTokens: Math.min(args.maxOutputTokens ?? 4096, 4096),
        abortSignal: AbortSignal.any([
          AbortSignal.timeout(HOSTED_CALL_TIMEOUT_MS),
          ...(args.abortSignal ? [args.abortSignal] : []),
        ]),
      }
      if (prepared.abortSignal.aborted) throw new DOMException('Model request cancelled', 'AbortError')
      requestStarted = true
      return await send(selected, prepared)
    } catch (error) {
      if (error instanceof UnsentModelRoleError) requestStarted = false
      await hostedUsage.settle(id, requestStarted ? null : 0, 0, 0, requestStarted ? gatewayErrorGenerationId(error) : undefined)
      throw error
    }
  }
  const doGenerate: Model['doGenerate'] = async args => {
    const id = billing?.byokWebSearchId ?? randomUUID()
    const { result, settled } = await execute(id, args, async (selected, prepared) => {
      const result = await selected.doGenerate(prepared)
      return { result, settled: await settleReceipt(hostedUsage, id, result) }
    })
    if (!settled) throw new PaidResourceError('usage_cost_unavailable')
    if (hostedUsage.metered !== false) await checkAbuseAlerts()
    return result
  }
  const doStream: Model['doStream'] = async args => {
    const id = billing?.byokWebSearchId ?? randomUUID()
    return execute(id, args, async (selected, prepared) =>
      wrapHostedStream(hostedUsage, id, await selected.doStream(prepared)))
  }
  return observedModel(new Proxy(model, {
    get(target, key) {
      if (key === 'doGenerate') return doGenerate
      if (key === 'doStream') return doStream
      const value = Reflect.get(target, key, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  }), { ...metadata, effort, modelId, userId: scope.ownerId, route: 'litellm' })
}

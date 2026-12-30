import type { LanguageModel } from 'ai'
import type { ModelRoutingEffort, ModelSpeedMode } from '../model-routing'
import { WORKFLOW_SERIALIZE, WORKFLOW_DESERIALIZE } from '@workflow/serde'
import { isUsageTurnRef, type UsageTurnRef } from '../usage-turn-ref'
type Model = Extract<LanguageModel, { specificationVersion: 'v4' }>
/** Non-secret billing scope crosses durable steps; the provider never does. */
export class HostedWorkflowModel implements Model {
  readonly specificationVersion = 'v4' as const
  readonly provider = 'mikka.hosted'
  readonly supportedUrls = {}
  constructor(
    readonly ownerId: string,
    readonly botId: string | null,
    readonly modelId: string,
    /** The Bot chat turn this model serves (lib/usage-turn-ref.ts), recorded on each call's receipt. */
    readonly turnRef: UsageTurnRef | null = null,
    readonly serviceTier?: ModelSpeedMode,
    readonly effort?: ModelRoutingEffort,
    readonly pro?: true,
  ) {
    if (pro && (effort || serviceTier)) throw new Error('model_pro_unavailable')
  }
  static [WORKFLOW_SERIALIZE](value: HostedWorkflowModel) {
    return {
      ownerId: value.ownerId,
      botId: value.botId,
      modelId: value.modelId,
      turnRef: value.turnRef,
      ...(value.pro && { pro: true as const }),
      ...(value.effort && { effort: value.effort }),
      ...(value.serviceTier && { serviceTier: value.serviceTier }),
    }
  }
  static [WORKFLOW_DESERIALIZE](value: {
    ownerId: string
    botId: string | null
    modelId: string
    pro?: true
    serviceTier?: ModelSpeedMode
    effort?: ModelRoutingEffort
    turnRef?: string | null
  }) {
    return new HostedWorkflowModel(value.ownerId, value.botId, value.modelId, isUsageTurnRef(value.turnRef) ? value.turnRef : null, value.serviceTier, value.effort, value.pro)
  }
  async doGenerate(options: Parameters<Model['doGenerate']>[0]) {
    'use step'
    const { executionWorkspace } = await import('../execution-settings')
    const { hostedModel } = await import('./model')
    const { workflowFailureCall } = await import('../workflow-run-failure')
    const { stepIdentity } = await import('../model-call-timing')
    const { APP_BUILD } = await import('../app-build')
    const { hostedBillingScope } = await import('./context')
    const identity = await stepIdentity()
    const workspaceId = await executionWorkspace(this.ownerId, this.botId)
    return hostedBillingScope.run({ workspaceId, ownerId: this.ownerId, actorId: this.ownerId, ...(this.turnRef ? { turnRef: this.turnRef } : {}) }, () => workflowFailureCall(async () => (
      await hostedModel(
        workspaceId,
        this.modelId,
        undefined,
        this.ownerId,
        { operation: this.botId ? 'bot' : 'coordinator' }, this.serviceTier, this.effort, this.pro,
      )
    ).doGenerate(options), { runId: identity.workflowRunId, appVersion: APP_BUILD, credential: 'api_key', requestBodyValues: { prompt: options.prompt, tools: options.tools, providerOptions: options.providerOptions, headers: options.headers } }))
  }
  async doStream(options: Parameters<Model['doStream']>[0]) {
    'use step'
    const startedAt = Date.now()
    const { executionWorkspace } = await import('../execution-settings')
    const { hostedModel } = await import('./model')
    const { stepIdentity, timedModelStream } = await import('../model-call-timing')
    let requestedAt = Date.now()
    // An Anthropic model caches only at explicit breakpoints; other providers ignore the option (lib/prompt-cache.ts).
    const { withCacheBreakpoints } = await import('../prompt-cache')
    const { workflowFailureStream } = await import('../workflow-run-failure')
    const { APP_BUILD } = await import('../app-build')
    const { hostedBillingScope } = await import('./context')
    const identity = await stepIdentity()
    const workspaceId = await executionWorkspace(this.ownerId, this.botId)
    const result = await hostedBillingScope.run({ workspaceId, ownerId: this.ownerId, actorId: this.ownerId, ...(this.turnRef ? { turnRef: this.turnRef } : {}) }, () => workflowFailureStream(async () => {
      const model = await hostedModel(workspaceId, this.modelId, undefined, this.ownerId, { operation: this.botId ? 'bot' : 'coordinator' }, this.serviceTier, this.effort, this.pro)
      requestedAt = Date.now()
      return model.doStream({ ...options, prompt: withCacheBreakpoints(options.prompt, 'anthropic') })
    }, { runId: identity.workflowRunId, appVersion: APP_BUILD, credential: 'api_key', requestBodyValues: { prompt: options.prompt, tools: options.tools, providerOptions: options.providerOptions, headers: options.headers } }))
    return timedModelStream(result, { route: 'hosted', model: this.modelId, tools: options.tools?.length ?? 0, startedAt, requestedAt, ...identity })
  }
}

import { z } from 'zod'

/** Subscription IDs must be accepted by the CPA worker's modelIDPattern. */
export const subscriptionModelId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/)

export function throwIfModelCancelled(signal?: AbortSignal) {
  if (signal?.aborted) throw new DOMException('Model resolution cancelled', 'AbortError')
}

/** Pure non-secret model descriptors shared with durable serialization.
 * Provider resolution and credential access stay in subscription-model-snapshot. */
export const hostedSubscriptionSnapshotSchema = z.strictObject({
  coordinator: z.literal(true).optional(),
  type: z.literal('subscription'), bindingId: z.uuid(), ownerId: z.string().min(1),
  consumerId: z.uuid(), workspaceId: z.uuid(), connectionId: z.uuid(),
  connectionRevision: z.number().int().positive(), modelId: subscriptionModelId,
  route: z.enum(['codex_cpa', 'claude_cpa', 'openai_siwc']),
  afterPoints: z.literal(true).optional(),
})
export type HostedSubscriptionSnapshot = z.infer<typeof hostedSubscriptionSnapshotSchema>
/**
 * A bot chat frozen on a model an API key or custom provider serves (C22).
 * `ownerId` is the bot's owner; the key may be a teammate's shared one. No key material.
 */
export const hostedApiKeySnapshotSchema = z.strictObject({
  coordinator: z.literal(true).optional(),
  type: z.literal('api_key'), keyId: z.uuid(), ownerId: z.string().min(1),
  consumerId: z.uuid().optional(), workspaceId: z.uuid(), modelId: z.string().min(1).max(128),
  /** 订阅额度用完后，自动改用 API Key: the subscription this turn would have used, out of quota, and the person's own key it runs on instead. */
  afterQuota: z.strictObject({
    subscription: z.enum(['claude', 'codex']), plan: z.string().max(60).nullable(),
    keyProvider: z.string().min(1).max(20), keyName: z.string().max(60).nullable(),
  }).optional(),
  /** 点数不足时改用: Mikka 默认 had no points here, so this turn runs on the next model in 优先使用的模型. Also on a subscription snapshot. */
  afterPoints: z.literal(true).optional(),
})
export type HostedApiKeySnapshot = z.infer<typeof hostedApiKeySnapshotSchema>
export const hostedModelSelectionSchema = z.discriminatedUnion('type', [hostedSubscriptionSnapshotSchema, hostedApiKeySnapshotSchema])
export type HostedModelSelection = z.infer<typeof hostedModelSelectionSchema>
export interface HostedRuntimeSnapshot {
  harness: string
  model: string | null
  modelSelection?: HostedModelSelection
  /** Provider-native search proved for this admitted endpoint and model. */
  nativeWebSearchBackend?: import('./model-gateway/provider-config').NativeWebSearchBackend
  /** The Bot's saved reasoning effort for this turn (bot_model_choices.effort); absent is the model's default. */
  effort?: import('./model-routing').ModelRoutingEffort
  /** OpenAI Responses reasoning mode, frozen after validating the chosen route. */
  pro?: true
  /** OpenAI Trusted Access for Cyber (Daybreak) program frozen after validating the chosen route (#3315). */
  cyberAccessProgram?: import('./model-capabilities').CyberAccessProgram
  /** The owner's saved serving speed tier (model_order_settings.defaultServiceTier); absent preserves legacy behavior. */
  serviceTier?: import('./model-routing').ModelServiceTier
}
/** The bot scope a frozen selection belongs to. */
export const selectionScope = (selection: HostedModelSelection): HostedModelScope => ({
  ownerId: selection.ownerId,
  botId: selection.coordinator ? null : selection.consumerId ?? null,
  workspaceId: selection.workspaceId,
})
export interface HostedModelScope { ownerId: string; botId: string | null; workspaceId: string | null }
export function matchesSelectionScope(scope: HostedModelScope, selection: HostedModelSelection) {
  const expected = selectionScope(selection)
  return expected.ownerId === scope.ownerId && expected.botId === scope.botId && expected.workspaceId === scope.workspaceId
}

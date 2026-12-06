/**
 * Canonical fail-closed capability matrix across all 5 Mikka subscription paths
 * (`codex_cli`, `claude_code_cli`, `codex_cpa`, `claude_cpa`, `openai_siwc`)
 * (Mikka #4074, #2506, #3484).
 *
 * Invariants:
 * 1. Preserves all 5 Mikka subscription routes per Alex's 2026-12-06 directive.
 * 2. Zero hardcoded model IDs (Five-Tier Truth): all model-specific capabilities
 *    (efforts, speed tiers, web search, pro mode, cyber access) come strictly from
 *    the connection's revision-matched catalog snapshot.
 * 3. Fail-closed: when catalog metadata is absent, loading, revision-mismatched,
 *    or does not contain the requested model, every model-dependent capability
 *    evaluates to false / empty.
 */

export const SUBSCRIPTION_CAPABILITY_ROUTES = [
  'codex_cli',
  'claude_code_cli',
  'codex_cpa',
  'claude_cpa',
  'openai_siwc',
] as const
export type SubscriptionCapabilityRoute = (typeof SUBSCRIPTION_CAPABILITY_ROUTES)[number]

export type SubscriptionCapabilityFlag =
  | 'native_cli_tools'
  | 'hosted_streaming'
  | 'native_web_search'
  | 'reasoning_effort'
  | 'fast_service_tier'
  | 'pro_reasoning'
  | 'cyber_access_program'

export type CatalogVerificationStatus =
  | 'verified'
  | 'missing'
  | 'stale_revision'
  | 'model_not_in_catalog'

export interface RouteCapabilityEnvelope {
  readonly route: SubscriptionCapabilityRoute
  readonly provider: 'openai' | 'anthropic'
  readonly execution: 'native' | 'model'
  readonly isolation: 'verified_runtime' | 'credential_broker'
  readonly supportsNativeCliTools: boolean
  readonly supportsHostedStreaming: boolean
  readonly allowsWebSearchCapability: boolean
  readonly allowsReasoningEffort: boolean
  readonly allowsFastServiceTier: boolean
  readonly allowsProReasoning: boolean
  readonly allowsCyberAccessProgram: boolean
}

export interface CatalogModelCapabilityEntry {
  readonly modelId: string
  readonly efforts?: readonly string[]
  readonly speedModes?: readonly string[]
  readonly webSearch?: boolean
  readonly pro?: boolean
  readonly cyberTiers?: readonly string[]
}

export interface SubscriptionCatalogSnapshot {
  readonly revision: number
  readonly models: readonly CatalogModelCapabilityEntry[]
}

export interface SubscriptionCapabilityInput {
  readonly route: SubscriptionCapabilityRoute
  readonly modelId: string | null | undefined
  readonly connectionRevision: number
  readonly catalog?: SubscriptionCatalogSnapshot | null
}

export interface ResolvedSubscriptionCapabilities {
  readonly route: SubscriptionCapabilityRoute
  readonly provider: 'openai' | 'anthropic'
  readonly execution: 'native' | 'model'
  readonly isolation: 'verified_runtime' | 'credential_broker'
  readonly catalogStatus: CatalogVerificationStatus
  readonly supportsNativeCliTools: boolean
  readonly supportsHostedStreaming: boolean
  readonly supportsNativeWebSearch: boolean
  readonly supportsReasoningEffort: boolean
  readonly supportedEfforts: readonly string[]
  readonly supportsFastServiceTier: boolean
  readonly supportedSpeedModes: readonly string[]
  readonly supportsProReasoning: boolean
  readonly supportsCyberAccessProgram: boolean
  readonly supportedCyberTiers: readonly string[]
}

function defineEnvelope(
  route: SubscriptionCapabilityRoute,
  provider: 'openai' | 'anthropic',
  execution: 'native' | 'model',
  allowsCyberAccessProgram: boolean,
): RouteCapabilityEnvelope {
  const isNative = execution === 'native'
  return Object.freeze({
    route,
    provider,
    execution,
    isolation: isNative ? 'verified_runtime' : 'credential_broker',
    supportsNativeCliTools: isNative,
    supportsHostedStreaming: !isNative,
    allowsWebSearchCapability: !isNative,
    allowsReasoningEffort: true,
    allowsFastServiceTier: true,
    allowsProReasoning: provider === 'openai',
    allowsCyberAccessProgram,
  })
}

export const SUBSCRIPTION_ROUTE_CAPABILITY_MATRIX: Readonly<
  Record<SubscriptionCapabilityRoute, RouteCapabilityEnvelope>
> = Object.freeze({
  codex_cli: defineEnvelope('codex_cli', 'openai', 'native', true),
  claude_code_cli: defineEnvelope('claude_code_cli', 'anthropic', 'native', false),
  codex_cpa: defineEnvelope('codex_cpa', 'openai', 'model', true),
  claude_cpa: defineEnvelope('claude_cpa', 'anthropic', 'model', false),
  openai_siwc: defineEnvelope('openai_siwc', 'openai', 'model', false),
})

function failClosedResult(
  envelope: RouteCapabilityEnvelope,
  catalogStatus: Exclude<CatalogVerificationStatus, 'verified'>,
): ResolvedSubscriptionCapabilities {
  return {
    route: envelope.route,
    provider: envelope.provider,
    execution: envelope.execution,
    isolation: envelope.isolation,
    catalogStatus,
    supportsNativeCliTools: envelope.supportsNativeCliTools,
    supportsHostedStreaming: envelope.supportsHostedStreaming,
    supportsNativeWebSearch: false,
    supportsReasoningEffort: false,
    supportedEfforts: [],
    supportsFastServiceTier: false,
    supportedSpeedModes: [],
    supportsProReasoning: false,
    supportsCyberAccessProgram: false,
    supportedCyberTiers: [],
  }
}

/**
 * Resolves effective capabilities for a `(route, modelId, connectionRevision, catalog)`
 * tuple. Always fails closed on missing, stale, or unmatched catalog metadata.
 */
export function resolveSubscriptionCapabilities(
  input: SubscriptionCapabilityInput,
): ResolvedSubscriptionCapabilities {
  const envelope = SUBSCRIPTION_ROUTE_CAPABILITY_MATRIX[input.route]
  if (!input.catalog) {
    return failClosedResult(envelope, 'missing')
  }
  if (input.catalog.revision !== input.connectionRevision) {
    return failClosedResult(envelope, 'stale_revision')
  }
  const normalizedModel = input.modelId?.trim() ?? ''
  if (!normalizedModel) {
    return failClosedResult(envelope, 'model_not_in_catalog')
  }
  const entry = input.catalog.models.find((item) => item.modelId === normalizedModel)
  if (!entry) {
    return failClosedResult(envelope, 'model_not_in_catalog')
  }

  const efforts = envelope.allowsReasoningEffort && entry.efforts ? [...entry.efforts] : []
  const speedModes = envelope.allowsFastServiceTier && entry.speedModes ? [...entry.speedModes] : []
  const cyberTiers =
    envelope.allowsCyberAccessProgram && entry.cyberTiers ? [...entry.cyberTiers] : []

  return {
    route: envelope.route,
    provider: envelope.provider,
    execution: envelope.execution,
    isolation: envelope.isolation,
    catalogStatus: 'verified',
    supportsNativeCliTools: envelope.supportsNativeCliTools,
    supportsHostedStreaming: envelope.supportsHostedStreaming,
    supportsNativeWebSearch: envelope.allowsWebSearchCapability && entry.webSearch === true,
    supportsReasoningEffort: efforts.length > 0,
    supportedEfforts: efforts,
    supportsFastServiceTier: speedModes.some((mode) => mode === 'fast' || mode === 'ultrafast'),
    supportedSpeedModes: speedModes,
    supportsProReasoning: envelope.allowsProReasoning && entry.pro === true,
    supportsCyberAccessProgram: cyberTiers.length > 0,
    supportedCyberTiers: cyberTiers,
  }
}

/** Fail-closed capability predicate over a resolved capability snapshot. */
export function isSubscriptionCapabilityEnabled(
  resolved: ResolvedSubscriptionCapabilities,
  capability: SubscriptionCapabilityFlag,
): boolean {
  switch (capability) {
    case 'native_cli_tools':
      return resolved.supportsNativeCliTools
    case 'hosted_streaming':
      return resolved.supportsHostedStreaming
    case 'native_web_search':
      return resolved.supportsNativeWebSearch
    case 'reasoning_effort':
      return resolved.supportsReasoningEffort
    case 'fast_service_tier':
      return resolved.supportsFastServiceTier
    case 'pro_reasoning':
      return resolved.supportsProReasoning
    case 'cyber_access_program':
      return resolved.supportsCyberAccessProgram
  }
}

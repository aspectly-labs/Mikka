import { z } from 'zod'
import { daybreakTierFromProgram, type CyberAccessProgram } from './model-capabilities'
import type { HostedModelSelection } from './hosted-model-selection'
import type { ModelServiceTier } from './model-routing'
import type { NativeWebSearchBackend } from './model-gateway/provider-config'

/** Internal Coordinator / Bot request policy, independent of the frozen model and effort. */
export const subscriptionModelRequestPolicySchema = z.strictObject({
  codexServiceTier: z.enum(['priority', 'ultrafast']).optional(),
  claudeSpeed: z.literal('fast').optional(),
  apiKeyPro: z.literal(true).optional(),
  apiKeyServiceTier: z.enum(['fast', 'ultrafast']).optional(),
  /** Daybreak frozen with the turn, checked against the route then (`access_programs.cyber`). */
  codexCyberAccessProgram: z.enum(['daybreak_blue', 'daybreak_red']).optional(),
  apiKeyCyberAccessProgram: z.enum(['daybreak_blue', 'daybreak_red']).optional(),
})
export type SubscriptionModelRequestPolicy = z.infer<typeof subscriptionModelRequestPolicySchema>

/** Freeze only the selected route's settings. Its current credential must still authorize them. */
export function modelRequestPolicy(selection: HostedModelSelection, tier: ModelServiceTier | undefined, program?: CyberAccessProgram, pro?: true) {
  const policy: SubscriptionModelRequestPolicy = {}
  if (selection.type === 'api_key') {
    if (pro) policy.apiKeyPro = true
    else if (tier === 'fast' || tier === 'ultrafast') policy.apiKeyServiceTier = tier
    if (program) policy.apiKeyCyberAccessProgram = program
  } else if (selection.route === 'codex_cpa') {
    if (tier === 'fast' || tier === undefined) policy.codexServiceTier = 'priority'
    if (tier === 'ultrafast') policy.codexServiceTier = tier
    if (program) policy.codexCyberAccessProgram = program
  } else if (selection.route === 'claude_cpa' && tier === 'fast') {
    policy.claudeSpeed = tier
  }
  return Object.keys(policy).length ? policy : undefined
}

export interface SubscriptionCatalogueModel {
  id: string
  name?: string
  prioritySupported?: boolean
  ultrafastSupported?: boolean
  fastSupported?: boolean
  webSearchSupported?: boolean
  /** Reasoning levels the account's catalogue lists for the model (packages/subscription-worker/models.go). */
  efforts?: string[]
  /** The provider's default level, one of `efforts`. */
  defaultEffort?: string
  /** Daybreak tiers (`blue`, `red`) the account's catalogue offers the model (`available_access_programs`). */
  daybreak?: ('blue' | 'red')[]
}
export interface SubscriptionModelCatalogue {
  revision: number | string
  models: string[]
  priorityVersion?: 1
  prioritySupport?: Record<string, boolean>
  ultrafastSupport?: Record<string, boolean>
  fastSupport?: Record<string, boolean>
  webSearchSupport?: Record<string, boolean>
  webSearchVersion?: 1
  /** Model → the reasoning levels its catalogue lists; `defaultEffort` model → the provider's default level. */
  effortSupport?: Record<string, string[]>
  defaultEffort?: Record<string, string>
  /** Model → the Daybreak tiers the seat's catalogue offers it: the subscription's Daybreak access (lib/model-capabilities-server.ts). */
  daybreakSupport?: Record<string, ('blue' | 'red')[]>
}
export type CodexPrioritySupport = 'supported' | 'unsupported' | 'unknown'

export interface SubscriptionPrioritySupport {
  codexPrioritySupport?: CodexPrioritySupport
  codexUltrafastSupport?: CodexPrioritySupport
  claudeFastSupport?: CodexPrioritySupport
  codexDaybreakTiers?: ('blue' | 'red')[]
}

export function approvedSubscriptionPolicyFields(
  policy: SubscriptionModelRequestPolicy | undefined,
  protocol: NativeWebSearchBackend,
  authorized: SubscriptionPrioritySupport,
): Record<string, unknown> {
  if (protocol === 'anthropic') {
    return policy?.claudeSpeed === 'fast' && authorized.claudeFastSupport === 'supported'
      ? { speed: 'fast' }
      : {}
  }
  const tier = policy?.codexServiceTier
  const daybreak = policy?.codexCyberAccessProgram
  const cyberTier = daybreakTierFromProgram(daybreak)
  const fields: Record<string, unknown> = {}
  if (tier === 'ultrafast' && authorized.codexUltrafastSupport === 'supported') {
    fields.service_tier = tier
  } else if (tier === 'priority' && authorized.codexPrioritySupport === 'supported') {
    fields.service_tier = tier
  }
  if (daybreak && cyberTier && authorized.codexDaybreakTiers?.includes(cyberTier)) {
    fields.access_programs = { cyber: daybreak }
  }
  return fields
}

function readCatalogueFlag(
  catalogue: unknown,
  revision: number,
  modelId: string,
  field: 'prioritySupport' | 'ultrafastSupport' | 'fastSupport' | 'webSearchSupport',
  requirePriorityVersion: boolean,
): CodexPrioritySupport {
  if (!catalogue || typeof catalogue !== 'object' || Array.isArray(catalogue)) return 'unknown'
  const value = catalogue as Partial<SubscriptionModelCatalogue>
  if ((requirePriorityVersion && value.priorityVersion !== 1) || !Number.isSafeInteger(revision) || revision < 1
    || (typeof value.revision !== 'number' && typeof value.revision !== 'string') || Number(value.revision) !== revision
    || !Array.isArray(value.models) || !value.models.includes(modelId)) return 'unknown'
  const map = value[field]
  if (!map || typeof map !== 'object' || Array.isArray(map) || !Object.hasOwn(map, modelId)) return 'unknown'
  return map[modelId] === true ? 'supported' : map[modelId] === false ? 'unsupported' : 'unknown'
}

export function subscriptionWebSearchSupported(catalogue: unknown, revision: number, modelId: string): boolean {
  return readCatalogueFlag(catalogue, revision, modelId, 'webSearchSupport', false) === 'supported'
}

/** Only the current credential epoch's advertised capability can enable Fast.
 * This projection reuses the fresh access read; it never probes the provider. */
export function codexPrioritySupport(catalogue: unknown, revision: number, modelId: string): CodexPrioritySupport {
  return readCatalogueFlag(catalogue, revision, modelId, 'prioritySupport', true)
}

/** Only the current credential epoch's advertised capability can enable Codex Ultrafast. */
export function codexUltrafastSupport(catalogue: unknown, revision: number, modelId: string): CodexPrioritySupport {
  return readCatalogueFlag(catalogue, revision, modelId, 'ultrafastSupport', true)
}

/** Only the current credential epoch's advertised capability can enable Claude Fast mode. */
export function claudeFastSupport(catalogue: unknown, revision: number, modelId: string): CodexPrioritySupport {
  return readCatalogueFlag(catalogue, revision, modelId, 'fastSupport', false)
}

/** Only the current credential epoch's advertised `daybreakSupport` can enable Daybreak (`access_programs.cyber`). */
export function codexDaybreakSupport(catalogue: unknown, revision: number, modelId: string): ('blue' | 'red')[] {
  if (!catalogue || typeof catalogue !== 'object' || Array.isArray(catalogue)) return []
  const value = catalogue as Partial<SubscriptionModelCatalogue>
  if (!Number.isSafeInteger(revision) || revision < 1
    || (typeof value.revision !== 'number' && typeof value.revision !== 'string') || Number(value.revision) !== revision
    || !Array.isArray(value.models) || !value.models.includes(modelId)) return []
  const map = value.daybreakSupport
  if (!map || typeof map !== 'object' || Array.isArray(map) || !Object.hasOwn(map, modelId)) return []
  const tiers = map[modelId]
  if (!Array.isArray(tiers)) return []
  const valid = tiers.filter((tier): tier is 'blue' | 'red' => tier === 'blue' || tier === 'red')
  return [...new Set(valid)]
}

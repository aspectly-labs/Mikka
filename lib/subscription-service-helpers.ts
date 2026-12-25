import { modelGatewayProtocolBody } from '@mikka/protocol/model-gateway-protocol-fields'
import { SubscriptionRefusal, type SubscriptionRoute } from '@mikka/protocol/subscription'
import type { NativeWebSearchBackend } from './model-gateway/provider-config'
import { SUBSCRIPTION_CHAT_MAX_BYTES } from './subscription-chat-ticket'
import { WorkerRefusal } from './subscription-worker-client'
import { BACKEND_FAILURES, GENERATION_FAILURES, PRIVATE_FAILURES, generationFailureDetails } from './subscription-generation-diagnostics'
import { stepIdentity } from './model-call-timing'
import type { CodexPrioritySupport, SubscriptionCatalogueModel, SubscriptionModelRequestPolicy } from './subscription-service-tier'
import { daybreakTierFromProgram } from './model-capabilities'

// Matches modelRequestMaxBytes in the Go worker. The conversation's 100k
// compaction estimate excludes the system prompt and tool schemas.
export const MODEL_REQUEST_MAX_BYTES = SUBSCRIPTION_CHAT_MAX_BYTES
// Used only to preserve the public refusal of inputs still over budget.
export const LEGACY_HOST_CODE_UNIT_LIMIT = 262144
// Allowlisted upstream OpenAI ChatGPT/Codex quota tier strings (`plan_type`),
// distinct from Mikka workspace entitlement plans.
const UPSTREAM_CODEX_QUOTA_TIERS: ReadonlySet<string> = new Set(['plus', 'pro', 'free', 'team', 'business', 'enterprise', 'go'])
/** A provider's reasoning level name, as the worker passes it on (short lowercase word). */
const EFFORT_NAME = /^[a-z][a-z0-9_-]{0,15}$/

export function isUpstreamCodexQuotaTier(tier: unknown): tier is string {
  return typeof tier === 'string' && UPSTREAM_CODEX_QUOTA_TIERS.has(tier)
}

export function subscriptionWireError(error: unknown) {
  if (!error || typeof error !== 'object' || !('type' in error) || error.type !== 'mikka_subscription_failure'
    || !('code' in error) || typeof error.code !== 'string') return error
  if (GENERATION_FAILURES.has(error.code) || BACKEND_FAILURES.has(error.code) || PRIVATE_FAILURES.has(error.code))
    return new WorkerRefusal(error.code)
  return error
}

/** The SDK recognizes a requested cancellation by AbortError, not an error
 * part. Preserve that control flow through its HTTP wrapper; an ordinary
 * provider error, unrequested cancellation, or deadline is still a failure. */
export function requestedCancellation(error: unknown, ...signals: (AbortSignal | undefined)[]): Error | undefined {
  if (!signals.some(signal => signal?.aborted && !(signal.reason instanceof Error && signal.reason.name === 'TimeoutError'))) return
  let cause = error
  for (let depth = 0; depth < 4; depth++) {
    if ((cause instanceof WorkerRefusal && cause.code === 'subscription_cancelled') || (cause instanceof Error && cause.name === 'AbortError')) {
      return Object.assign(new Error('subscription_cancelled', { cause: error }), { name: 'AbortError' })
    }
    if (!(cause instanceof Error)) break
    cause = cause.cause
  }
}

export function resolveGenerationFailureCode(error: unknown): string {
  if ((error instanceof SubscriptionRefusal || error instanceof WorkerRefusal) && (GENERATION_FAILURES.has(error.code) || BACKEND_FAILURES.has(error.code) || PRIVATE_FAILURES.has(error.code))) return error.code
  return generationFailureDetails(error).errorClass
}

export async function writeSubscriptionLog(level: 'info' | 'warn', build: (identity: Awaited<ReturnType<typeof stepIdentity>>) => Record<string, unknown>) {
  try {
    const line = JSON.stringify({ level, ...build(await stepIdentity()) })
    if (level === 'info') console.info(line); else console.warn(line)
  } catch { /* boundary-fallback: stdout/console diagnostic logging failure must never alter authorization or model refusal */ }
}

const nullableIdentity = (identity: Awaited<ReturnType<typeof stepIdentity>>) =>
  ({ workflowRunId: identity.workflowRunId ?? null, stepId: identity.stepId ?? null, attempt: identity.attempt ?? null })

export const logGenerationFailure = (stage: 'start' | 'stream' | 'stream_part', error: unknown) =>
  writeSubscriptionLog('warn', identity => ({ msg: 'subscription_generation_failed', stage, code: resolveGenerationFailureCode(error), ...generationFailureDetails(error), ...nullableIdentity(identity) }))

export const logRequestFailure = (reason: 'body_invalid' | 'payload_too_large', bytes: number | null) =>
  writeSubscriptionLog('warn', identity => ({ msg: 'subscription_request_failure', phase: 'host_input', reason, bytes, limit: MODEL_REQUEST_MAX_BYTES, ...nullableIdentity(identity) }))

export async function applyChatPayloadPolicy(
  payload: Record<string, unknown>,
  route: SubscriptionRoute,
  policy: SubscriptionModelRequestPolicy | undefined,
  authorized: {
    codexPrioritySupport?: CodexPrioritySupport
    codexUltrafastSupport?: CodexPrioritySupport
    claudeFastSupport?: CodexPrioritySupport
    codexDaybreakTiers?: ('blue' | 'red')[]
  },
): Promise<void> {
  const codexTierIntent = route === 'codex_cpa' ? policy?.codexServiceTier : undefined
  const codexCyberIntent = route === 'codex_cpa' ? policy?.codexCyberAccessProgram : undefined
  const claudeFastIntent = route === 'claude_cpa' && policy?.claudeSpeed === 'fast'
  // Provider options are not an opt-in to a paid service tier or access program. Only
  // the internal server policy and this fresh epoch's catalogue can request them.
  delete payload.access_programs
  if (route === 'codex_cpa') {
    delete payload.service_tier
    if (codexTierIntent === 'ultrafast' && authorized.codexUltrafastSupport === 'supported') payload.service_tier = 'ultrafast'
    else if (codexTierIntent === 'priority' && authorized.codexPrioritySupport === 'supported') payload.service_tier = 'priority'
    if (codexTierIntent) {
      const capability = codexTierIntent === 'ultrafast' ? (authorized.codexUltrafastSupport ?? 'unknown') : (authorized.codexPrioritySupport ?? 'unknown')
      await writeSubscriptionLog('info', identity => ({ msg: 'subscription_service_tier_policy', intent: codexTierIntent, capability, requested: payload.service_tier === 'priority' || payload.service_tier === 'ultrafast' ? payload.service_tier : 'omitted', ...identity }))
    }
    const cyberTier = daybreakTierFromProgram(codexCyberIntent)
    if (codexCyberIntent && cyberTier && authorized.codexDaybreakTiers?.includes(cyberTier)) {
      payload.access_programs = { cyber: codexCyberIntent }
    }
  } else if (route === 'claude_cpa') {
    delete payload.speed
    if (claudeFastIntent && authorized.claudeFastSupport === 'supported') payload.speed = 'fast'
  }
}

export function buildNativeSearchBrokerRequest(
  protocol: NativeWebSearchBackend,
  modelId: string,
  payload: Record<string, unknown>,
  rawHeaders: HeadersInit | undefined,
  policy: SubscriptionModelRequestPolicy | undefined,
  authorized: {
    codexPrioritySupport?: CodexPrioritySupport
    codexUltrafastSupport?: CodexPrioritySupport
    claudeFastSupport?: CodexPrioritySupport
    codexDaybreakTiers?: ('blue' | 'red')[]
  },
) {
  const headers = new Headers(rawHeaders)
  const body: Record<string, unknown> = { ...modelGatewayProtocolBody(protocol, payload), model: modelId }
  delete body.metadata
  delete body.service_tier
  const codexTier = policy?.codexServiceTier
  const daybreak = policy?.codexCyberAccessProgram
  const tier = daybreakTierFromProgram(daybreak)
  const approvedFields = protocol === 'openai' ? {
    store: false,
    ...(codexTier === 'ultrafast' && authorized.codexUltrafastSupport === 'supported' ? { service_tier: codexTier }
      : codexTier === 'priority' && authorized.codexPrioritySupport === 'supported' ? { service_tier: codexTier } : {}),
    ...(tier && authorized.codexDaybreakTiers?.includes(tier) ? { access_programs: { cyber: daybreak } } : {}),
  } : policy?.claudeSpeed === 'fast' && authorized.claudeFastSupport === 'supported' ? { speed: 'fast' } : {}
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
  return request
}

export function parseSubscriptionCatalogueModels(
  provider: 'codex' | 'claude',
  result: unknown,
): (SubscriptionCatalogueModel & { name: string })[] {
  if (!Array.isArray(result) || result.length > 500) throw new SubscriptionRefusal('backend_unavailable', { detail: 'catalogue_response_invalid' })
  const options = new Map<string, SubscriptionCatalogueModel & { name: string }>()
  for (const item of result) {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(item.id) || typeof item.name !== 'string' || !item.name.trim() || item.name.length > 200 || Array.from(item.name as string).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) throw new SubscriptionRefusal('backend_unavailable', { detail: 'catalogue_entry_invalid' })
    if ([item.prioritySupported, item.ultrafastSupported, item.fastSupported].some(flag => flag !== undefined && typeof flag !== 'boolean')) throw new SubscriptionRefusal('backend_unavailable', { detail: 'catalogue_priority_flag_invalid' })
    if (item.webSearchSupported !== undefined && typeof item.webSearchSupported !== 'boolean') throw new SubscriptionRefusal('backend_unavailable', { detail: 'catalogue_web_search_flag_invalid' })
    if (item.efforts !== undefined && (!Array.isArray(item.efforts) || item.efforts.length > 12 || item.efforts.some((level: unknown) => typeof level !== 'string' || !EFFORT_NAME.test(level)))) throw new SubscriptionRefusal('backend_unavailable', { detail: 'catalogue_effort_invalid' })
    if (item.defaultEffort !== undefined && (typeof item.defaultEffort !== 'string' || !item.efforts?.includes(item.defaultEffort))) throw new SubscriptionRefusal('backend_unavailable', { detail: 'catalogue_effort_invalid' })
    if (item.daybreak !== undefined && (!Array.isArray(item.daybreak) || item.daybreak.length > 2 || item.daybreak.some((tier: unknown) => tier !== 'blue' && tier !== 'red'))) throw new SubscriptionRefusal('backend_unavailable', { detail: 'catalogue_daybreak_invalid' })
    if (!options.has(item.id)) options.set(item.id, {
      id: item.id, name: item.name,
      ...(provider === 'codex' && typeof item.prioritySupported === 'boolean' ? { prioritySupported: item.prioritySupported } : {}),
      ...(provider === 'codex' && typeof item.ultrafastSupported === 'boolean' ? { ultrafastSupported: item.ultrafastSupported } : {}),
      ...(provider === 'claude' && typeof item.fastSupported === 'boolean' ? { fastSupported: item.fastSupported } : {}),
      ...(typeof item.webSearchSupported === 'boolean' ? { webSearchSupported: item.webSearchSupported } : {}),
      ...(Array.isArray(item.efforts) ? { efforts: [...new Set(item.efforts as string[])] } : {}),
      ...(typeof item.defaultEffort === 'string' ? { defaultEffort: item.defaultEffort } : {}),
      ...(provider === 'codex' && Array.isArray(item.daybreak) && item.daybreak.length ? { daybreak: [...new Set(item.daybreak as ('blue' | 'red')[])] } : {}),
    })
  }
  return [...options.values()]
}

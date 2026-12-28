import { modelGatewayProtocolBody } from '@mikka/protocol/model-gateway-protocol-fields'
/* The run's frozen model and server-owned credential reach only LiteLLM. */
import { parseCustomHeaders } from '../model-api-key-providers'
import { managedLiteLlmModel } from './config'
import type { GatewayProtocol } from './usage'
import type { CatalogModel } from '../model-catalog'
import type { ModelSpeedMode } from '../model-routing'

export type GatewayOperation = 'messages' | 'count_tokens' | 'responses'

export interface GatewayUpstream {
  url: string
  masterKey: string
  /** Opened server-side for this request; never accepted from the CLI. */
  credential?: { key: string; provider: 'anthropic' | 'openai' | 'gemini'; apiBase: string; chatCompletionsOnly?: boolean; customHeaders?: Record<string, string> }
}

export interface UpstreamRequest { url: string; headers: Record<string, string>; body: Record<string, unknown> }

/** Client headers that carry protocol meaning. Authentication never passes through. */
const FORWARDED = ['anthropic-version', 'anthropic-beta', 'accept', 'openai-beta']

const FAST_MODE_BETA = 'fast-mode-2026-02-01'

function wireTier(vendor: string | undefined, tier?: ModelSpeedMode) {
  if (vendor === 'openai') return tier === 'fast' ? 'priority' : tier
  if (vendor === 'anthropic' && tier === 'fast') return tier
}

/** Never reserve a frozen paid mode the current offer or its transport cannot serve. */
export function creditModeError(offer: CatalogModel | undefined, tier?: ModelSpeedMode, pro?: boolean) {
  if (pro && !offer?.pro) return 'model_pro_unavailable'
  if (tier && (!offer?.speedModes?.includes(tier) || !wireTier(offer.vendor, tier))) return 'model_service_tier_unavailable'
}

/** CLI and SDK callers cannot grant a paid tier. Encode only the verified turn setting. */
export function applyServiceTier(body: Record<string, unknown>, headers: Headers, vendor: string | undefined, tier?: ModelSpeedMode) {
  delete body.service_tier
  delete body.speed
  const beta = (headers.get('anthropic-beta') ?? '').split(',').map(part => part.trim()).filter(part => part && part !== FAST_MODE_BETA)
  const speed = wireTier(vendor, tier)
  if (speed === 'fast') {
    body.speed = speed
    beta.push(FAST_MODE_BETA)
  } else if (speed) body.service_tier = speed
  if (beta.length) headers.set('anthropic-beta', beta.join(','))
  else headers.delete('anthropic-beta')
}

export function upstreamRequest(input: {
  protocol: GatewayProtocol
  operation: GatewayOperation
  /** The run's frozen model replaces whatever model the CLI asked for. */
  model: string
  body: Record<string, unknown>
  clientHeaders: Headers
  upstream: GatewayUpstream
  creditVendor?: string
  pro?: boolean
  serviceTier?: ModelSpeedMode
  /** Server-verified Daybreak program (`access_programs.cyber`) frozen on the run, if any. */
  cyberAccessProgram?: 'daybreak_blue' | 'daybreak_red'
}): UpstreamRequest {
  if ((input.protocol === 'anthropic') !== (input.operation !== 'responses')) throw new Error('model_gateway_operation_mismatch')
  const headers = new Headers({ 'content-type': 'application/json', 'x-litellm-api-key': `Bearer ${input.upstream.masterKey}` })
  for (const name of FORWARDED) {
    const value = input.clientHeaders.get(name)
    if (value) headers.set(name, value)
  }
  if (input.protocol === 'anthropic' && !headers.has('anthropic-version')) headers.set('anthropic-version', '2023-06-01')
  const body = modelGatewayProtocolBody(input.protocol, input.body)
  const credential = input.upstream.credential
  applyServiceTier(body, headers, credential?.provider ?? input.creditVendor, input.pro || input.operation === 'count_tokens' ? undefined : input.serviceTier)
  if (input.pro) body.reasoning = { mode: 'pro' }
  if (input.cyberAccessProgram && input.operation === 'responses' && credential?.provider === 'openai' && !credential.chatCompletionsOnly) {
    body.access_programs = { cyber: input.cyberAccessProgram }
  }
  body.model = managedLiteLlmModel(input.model)
  if (credential) {
    const extraHeaders = credential.customHeaders ? parseCustomHeaders(credential.customHeaders) : undefined
    Object.assign(body, {
      model: `${credential.provider}/${credential.chatCompletionsOnly ? 'chat_completions/' : ''}${input.model}`,
      custom_llm_provider: credential.provider,
      api_key: credential.key,
      api_base: credential.apiBase.replace(/\/+$/, ''),
      ...(extraHeaders ? { extra_headers: extraHeaders } : {}),
      disable_fallbacks: true,
      num_retries: 0,
    })
  }
  const path = input.protocol === 'anthropic'
    ? input.operation === 'count_tokens' ? '/v1/messages/count_tokens' : '/v1/messages'
    : '/v1/responses'
  return { url: input.upstream.url.replace(/\/+$/, '') + path, headers: Object.fromEntries(headers), body }
}

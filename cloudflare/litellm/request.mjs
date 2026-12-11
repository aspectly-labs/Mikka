import { modelGatewayProtocolBody } from '@mikka/protocol/model-gateway-protocol-fields'
import { isLiteLlmRoute } from '@mikka/protocol/model-gateway-routes'

export function converterRequest(request) {
  const url = new URL(request.url)
  if (!isLiteLlmRoute(request.method, url.pathname, url.search)) return null
  return new Request('http://litellm' + url.pathname + url.search, request)
}

// The serving and rollback API send raw BYOK model names with bearer auth.
// Prepared APIs send explicit route names under x-litellm-api-key.
export async function converterCompatibilityRequest(request) {
  const path = new URL(request.url).pathname
  if (request.method !== 'POST' || !['/v1/messages', '/v1/messages/count_tokens', '/v1/responses'].includes(path)
    || !request.headers.has('authorization') || request.headers.has('x-litellm-api-key')) return request
  const payload = await request.clone().json().catch(() => null)
  if (typeof payload?.model !== 'string' || !payload.model || typeof payload.api_key !== 'string' || !payload.api_key
    || typeof payload.api_base !== 'string' || !payload.api_base) return request
  const headers = new Headers(request.headers)
  headers.delete('content-length')
  const body = {
    ...modelGatewayProtocolBody(path === '/v1/responses' ? 'openai' : 'anthropic', payload),
    model: 'openai/chat_completions/' + payload.model,
    api_key: payload.api_key,
    api_base: payload.api_base,
    custom_llm_provider: 'openai',
    disable_fallbacks: true,
    num_retries: 0,
  }
  return new Request(request.url, { method: request.method, headers, signal: request.signal, body: JSON.stringify(body) })
}

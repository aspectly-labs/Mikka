import { decodeHostedCallId } from './hosted-call-id.mjs'
import { gatewayGenerationIdFromSearch } from './model-gateway-generation-id.mjs'

const postPaths = new Set([
  '/v1/chat/completions', '/v1/decisions', '/v1/audio/transcriptions',
  '/v1/messages', '/v1/messages/count_tokens', '/v1/responses',
  '/v1/mikka/subscription/chat',
  '/v1/mikka/subscription/claude/messages', '/v1/mikka/subscription/claude/count_tokens',
  '/v1/mikka/subscription/codex/responses',
  '/v1/mikka/managed-search/haiku/stream/language-model',
  '/v1/mikka/managed-search/haiku/generate/language-model',
])

// Public LiteLLM wire-route classification shared by the LiteLLM converter
// and the private API ingress. Query strings are part of the contract: ordinary
// POST/catalog routes reject them, while generation receipts require a valid id.
export function isLiteLlmRoute(method, path, search = '') {
  if (method === 'GET' && path === '/v1/mikka/gateway-generation') return !!gatewayGenerationIdFromSearch(search)
  return !search && (method === 'POST' && postPaths.has(path) || method === 'GET' && path === '/v1/mikka/catalog')
}

const no = status => new Response(null, { status, headers: { 'cache-control': 'no-store' } })

export function liteLlmRequest(request, binding) {
  const url = new URL(request.url)
  if (url.origin !== 'https://litellm.internal' || url.username || url.password || url.hash
      || !isLiteLlmRoute(request.method, url.pathname, url.search)) return no(404)
  if (!binding) return no(503)
  const callId = request.headers.get('x-litellm-call-id')
  if (callId !== null && !decodeHostedCallId(callId)) return no(400)
  const headers = new Headers()
  for (const name of ['accept', 'content-type', 'authorization', 'x-litellm-api-key', 'x-litellm-call-id', 'anthropic-version', 'anthropic-beta', 'openai-beta', 'x-litellm-num-retries']) {
    if (request.headers.has(name)) headers.set(name, request.headers.get(name))
  }
  if (url.pathname.startsWith('/v1/mikka/managed-search/')) {
    const model = request.headers.get('x-pass-ai-language-model-id')
    if (model) headers.set('x-pass-ai-language-model-id', model)
  }
  if (url.pathname.startsWith('/v1/mikka/subscription/claude/') || url.pathname === '/v1/mikka/subscription/codex/responses') {
    for (const name of ['user-agent', 'originator', 'chatgpt-account-id']) {
      if (request.headers.has(name)) headers.set(name, request.headers.get(name))
    }
  }
  return binding.fetch(new Request(request, { headers, redirect: 'manual' }))
}

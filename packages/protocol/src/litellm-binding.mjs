import { isLiteLlmRoute } from './model-gateway-routes.mjs'
import { decodeHostedCallId } from './hosted-call-id.mjs'

const no = status => new Response(null, { status, headers: { 'cache-control': 'no-store' } })

/** The API and Eve outbound bindings share the same private wire contract. */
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
  if (url.pathname.startsWith('/v1/mikka/subscription/claude/') || url.pathname === '/v1/mikka/subscription/codex/responses') {
    for (const name of ['user-agent', 'originator', 'chatgpt-account-id']) {
      if (request.headers.has(name)) headers.set(name, request.headers.get(name))
    }
  }
  return binding.fetch(new Request(request, { headers, redirect: 'manual' }))
}

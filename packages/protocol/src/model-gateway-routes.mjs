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

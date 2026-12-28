import assert from 'node:assert/strict'
import { test } from 'vitest'
import { isLiteLlmRoute } from './model-gateway-routes.mjs'

test('public LiteLLM POST and catalog routes require exact paths and no query string', () => {
  for (const path of [
    '/v1/chat/completions', '/v1/decisions', '/v1/audio/transcriptions',
    '/v1/messages', '/v1/messages/count_tokens', '/v1/responses',
    '/v1/mikka/subscription/chat',
    '/v1/mikka/subscription/claude/messages', '/v1/mikka/subscription/claude/count_tokens',
    '/v1/mikka/subscription/codex/responses',
    '/v1/mikka/managed-search/haiku/stream/language-model',
    '/v1/mikka/managed-search/haiku/generate/language-model',
  ]) assert.equal(isLiteLlmRoute('POST', path), true, path)
  assert.equal(isLiteLlmRoute('GET', '/v1/mikka/catalog'), true)
  assert.equal(isLiteLlmRoute('GET', '/v1/model/info'), false)
  assert.equal(isLiteLlmRoute('POST', '/v1/chat/completions', '?x=1'), false)
  assert.equal(isLiteLlmRoute('GET', '/v1/mikka/catalog', '?x=1'), false)
  assert.equal(isLiteLlmRoute('GET', '/v1/chat/completions'), false)
  assert.equal(isLiteLlmRoute('POST', '/v1/chat/completions/'), false)
})

test('gateway-generation GET requires a valid generation id query', () => {
  const id = 'gen_0' + 'A'.repeat(25)
  assert.equal(isLiteLlmRoute('GET', '/v1/mikka/gateway-generation', `?id=${id}`), true)
  assert.equal(isLiteLlmRoute('GET', '/v1/mikka/gateway-generation'), false)
  assert.equal(isLiteLlmRoute('GET', '/v1/mikka/gateway-generation', '?id=bad'), false)
  assert.equal(isLiteLlmRoute('GET', '/v1/mikka/gateway-generation', `?other=${id}`), false)
  assert.equal(isLiteLlmRoute('POST', '/v1/mikka/gateway-generation', `?id=${id}`), false)
})

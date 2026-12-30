import assert from 'node:assert/strict'
import test from 'node:test'
import { type ApiKeyPreset, gatewayKeyHarnesses, liteLlmByokRoute } from './model-api-key-providers'

const preset = (provider: ApiKeyPreset) => ({ provider, protocol: 'anthropic' as const, baseUrl: null, responsesApi: true })

test('LiteLLM BYOK follows the Agent, not the stored protocol column', () => {
  assert.deepEqual(liteLlmByokRoute(preset('deepseek'), 'claude_code'), {
    provider: 'anthropic', apiBase: 'https://api.deepseek.com/anthropic', chatCompletionsOnly: false,
  })
  assert.deepEqual(liteLlmByokRoute({ ...preset('deepseek'), protocol: 'openai' }, 'claude_code'), {
    provider: 'anthropic', apiBase: 'https://api.deepseek.com/anthropic', chatCompletionsOnly: false,
  })
  assert.deepEqual(liteLlmByokRoute(preset('deepseek'), 'codex'), {
    provider: 'openai', apiBase: 'https://api.deepseek.com/v1', chatCompletionsOnly: true,
  })
  assert.deepEqual(liteLlmByokRoute(preset('kimi'), 'claude_code'), {
    provider: 'anthropic', apiBase: 'https://api.moonshot.cn/anthropic', chatCompletionsOnly: false,
  })
  assert.deepEqual(liteLlmByokRoute(preset('kimi'), 'codex'), {
    provider: 'openai', apiBase: 'https://api.moonshot.cn/v1', chatCompletionsOnly: true,
  })
  assert.equal(liteLlmByokRoute(preset('anthropic'), 'codex'), null)
  assert.deepEqual(liteLlmByokRoute(preset('openai'), 'codex'), {
    provider: 'openai', apiBase: 'https://api.openai.com/v1', chatCompletionsOnly: false,
  })
  assert.deepEqual(liteLlmByokRoute(preset('openai'), 'claude_code'), {
    provider: 'openai', apiBase: 'https://api.openai.com/v1', chatCompletionsOnly: false,
  })
  assert.deepEqual(liteLlmByokRoute(preset('anthropic'), 'claude_code'), {
    provider: 'anthropic', apiBase: 'https://api.anthropic.com', chatCompletionsOnly: false,
  })
  const gateway = { provider: 'custom' as const, protocol: 'openai' as const, baseUrl: 'https://gateway.example.com/v1', responsesApi: true }
  assert.deepEqual(liteLlmByokRoute(gateway, 'codex'), {
    provider: 'openai', apiBase: 'https://gateway.example.com/v1', chatCompletionsOnly: true,
  })
  assert.deepEqual(liteLlmByokRoute(gateway, 'claude_code'), {
    provider: 'openai', apiBase: 'https://gateway.example.com/v1', chatCompletionsOnly: true,
  })
})

test('a Chat Completions key without Responses can serve Claude Code through conversion only', () => {
  const chatOnly = { provider: 'custom' as const, protocol: 'openai' as const, baseUrl: 'https://chat.example.com/v1', responsesApi: false }
  assert.equal(liteLlmByokRoute(chatOnly, 'codex'), null)
  assert.deepEqual(liteLlmByokRoute(chatOnly, 'claude_code'), {
    provider: 'openai', apiBase: chatOnly.baseUrl, chatCompletionsOnly: true,
  })
  assert.deepEqual(liteLlmByokRoute({ ...chatOnly, protocol: 'anthropic' }, 'claude_code'), {
    provider: 'anthropic', apiBase: chatOnly.baseUrl, chatCompletionsOnly: false,
  })
})

test('through LiteLLM, any OpenAI-compatible key serves both Claude Code and Codex; Anthropic-protocol keys serve Claude Code', () => {
  assert.deepEqual(gatewayKeyHarnesses(preset('anthropic')), ['claude_code'])
  assert.deepEqual(gatewayKeyHarnesses(preset('openai')), ['claude_code', 'codex'])
  assert.deepEqual(gatewayKeyHarnesses(preset('deepseek')), ['claude_code', 'codex'])
  assert.deepEqual(gatewayKeyHarnesses(preset('kimi')), ['claude_code', 'codex'])
  assert.deepEqual(gatewayKeyHarnesses({ provider: 'custom', protocol: 'openai', baseUrl: 'https://openrouter.ai/api/v1', responsesApi: true }), ['claude_code', 'codex'])
  assert.deepEqual(gatewayKeyHarnesses({ provider: 'custom', protocol: 'openai', baseUrl: 'https://openrouter.ai/api/v1', responsesApi: false }), ['claude_code'])
  assert.deepEqual(gatewayKeyHarnesses({ provider: 'custom', protocol: 'anthropic', baseUrl: 'https://anthropic-proxy.example.com', responsesApi: false }), ['claude_code'])
})

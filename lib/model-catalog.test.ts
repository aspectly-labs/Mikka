import assert from 'node:assert/strict'
import { test } from 'node:test'
import { catalogIdFor, gatewayEntryFor, parseGatewayModel } from './model-catalog'
import { modelVendor } from './model-display-name'
import { creditsOptionId, parseCreditsOption } from './bot-model-menu-view'

test('a Gateway entry becomes a catalogue model with prices per million tokens; non-chat models are left out', () => {
  assert.deepEqual(parseGatewayModel({
    id: 'deepseek/deepseek-v4-pro', owned_by: 'deepseek', name: 'DeepSeek V4 Pro', type: 'language', context_window: 1_000_000, max_tokens: 64_000,
    tags: ['reasoning', 'tool-use'], reasoning_options: [{ type: 'effort', values: ['low', 'high'] }],
    pricing: { input: '0.00000044', output: '0.00000087', input_cache_read: '0.000000036', input_cache_write: '0.0000004' },
  }), {
    id: 'deepseek/deepseek-v4-pro', vendor: 'deepseek', name: 'DeepSeek V4 Pro', contextWindow: 1_000_000, maxTokens: 64_000,
    pricing: { input: 0.44, output: 0.87, cacheRead: 0.036, cacheWrite: 0.4 }, tags: ['reasoning', 'tool-use'], reasoning: ['low', 'high'],
  })
  assert.equal(parseGatewayModel({ id: 'openai/gpt-image-2', type: 'image', tags: ['tool-use'] }), null)
  assert.equal(parseGatewayModel({ id: 'meta/llama-3.1-8b', type: 'language', tags: [] }), null, 'no tool use')
  assert.equal(parseGatewayModel({ id: 'anthropic/claude-opus-5-batch', type: 'language', tags: ['tool-use'] }), null, 'batch-only ids')
  assert.equal(parseGatewayModel({ id: 'Not A Catalogue Id', type: 'language', tags: ['tool-use'] }), null)
  const unpriced = parseGatewayModel({ id: 'zai/glm-5.3', type: 'language', tags: ['tool-use'] })
  assert.equal(unpriced?.pricing, null)
  assert.equal(parseGatewayModel({ id: 'acme/empty', type: 'language', tags: ['tool-use'], pricing: { input: ' ', output: 0 } })?.pricing, null)
  assert.equal(unpriced?.name, 'glm-5.3')
})

test('a model\'s vendor comes from its id, so DeepSeek is DeepSeek on any source', () => {
  assert.equal(modelVendor('deepseek/deepseek-v4-pro'), 'deepseek')
  assert.equal(modelVendor('deepseek-v4-pro'), 'deepseek')
  assert.equal(modelVendor('moonshotai/kimi-k3'), 'moonshot')
  assert.equal(modelVendor('zai/glm-5.3'), 'zhipu')
  assert.equal(modelVendor('spacexai/grok-4.7'), 'xai')
  assert.equal(modelVendor('minimax/minimax-m3'), 'minimax')
  assert.equal(modelVendor('acme/some-model'), 'other')
})

test('display grouping can normalize model names', () => {
  assert.equal(catalogIdFor('claude-opus-5-5'), 'anthropic/claude-opus-5.5')
  assert.equal(catalogIdFor('claude-haiku-5-5-20261015'), 'anthropic/claude-haiku-5.5')
  assert.equal(catalogIdFor('claude-opus-5'), 'anthropic/claude-opus-5')
  assert.equal(catalogIdFor('gpt-6-luna'), 'openai/gpt-6-luna')
  assert.equal(catalogIdFor('deepseek-v4-pro'), 'deepseek/deepseek-v4-pro')
  assert.equal(catalogIdFor('kimi-k3'), 'moonshotai/kimi-k3')
  assert.equal(catalogIdFor('anthropic/claude-sonnet-5.5'), 'anthropic/claude-sonnet-5.5')
  assert.equal(catalogIdFor('my-private-model'), null)
})

test('Gateway prices, effort and speed require an exact model ID from the route’s vendor', () => {
  for (const [provider, native, seat] of [['deepseek', 'deepseek-v4-pro', 'deepseek'], ['openai', 'gpt-future', 'codex']]) {
    const id = `${provider}/${native}`
    const entry = parseGatewayModel({ id, type: 'language', tags: ['tool-use'], owned_by: provider,
      pricing: { input: '0.000001', output: '0.000002' }, reasoning_options: [{ values: ['high'] }], service_tiers: ['priority'] })
    assert.ok(entry)
    const catalog = new Map([[id, entry]])
    const exact = gatewayEntryFor(catalog, native, provider)
    assert.deepEqual([exact?.pricing, exact?.reasoning, exact?.speedModes], [{ input: 1, output: 2 }, ['high'], ['fast']])
    assert.equal(gatewayEntryFor(catalog, id, seat), entry)
    assert.equal(gatewayEntryFor(catalog, id, 'custom'), entry)
    assert.equal(gatewayEntryFor(catalog, native, 'custom'), undefined)
    assert.equal(gatewayEntryFor(catalog, id, 'anthropic'), undefined)
    for (const variant of [`${native}-20261015`, `${native}-2026-10-15`, native.toUpperCase(), `proxy/${id}`]) {
      assert.equal(gatewayEntryFor(catalog, variant, provider), undefined, variant)
    }
    catalog.set(id, { ...entry, vendor: 'anthropic' })
    assert.equal(gatewayEntryFor(catalog, native, provider), undefined)
    assert.equal(gatewayEntryFor(catalog, id, 'anthropic'), undefined)
  }
})

test('a Mikka 额度 menu id carries exactly one catalogue id', () => {
  assert.equal(creditsOptionId('anthropic/claude-opus-5.5'), 'credits:anthropic/claude-opus-5.5')
  assert.equal(parseCreditsOption('credits:anthropic/claude-opus-5.5'), 'anthropic/claude-opus-5.5')
  assert.equal(parseCreditsOption('credits:not a model'), null)
  assert.equal(parseCreditsOption('apikey:10000000-0000-4000-8000-000000000001:gpt'), null)
  assert.equal(parseCreditsOption('00000000-0000-0000-0000-000000000000'), null, 'the retired 「Mikka 默认」 id is no pick')
})

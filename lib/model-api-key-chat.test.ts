import assert from 'node:assert/strict'
import { mock, test } from 'node:test'

let allowed = true, opens = 0, calls = 0
let keyProvider: 'openai' | 'anthropic' | 'custom' = 'custom'
let protocol: 'anthropic' | 'openai' | 'gemini' = 'openai'
let advertisedModels = ['gpt-5.5'], responsesApi = true, searchModel = 'gpt-5.5'
let keySpeedModes: Record<string, readonly ('fast' | 'ultrafast')[]> | undefined
let keyDaybreak: import('./model-capabilities').DaybreakAccess | undefined
let rateAllowed = true, pro = false
const rateUsers: string[] = []
const credentials: Array<{ pro?: boolean; serviceTier?: string; cyberAccessProgram?: string }> = []
mock.module(new URL('./db/index.ts', import.meta.url).href, { namedExports: { pool: {} } })
mock.module(new URL('./model-api-keys.ts', import.meta.url).href, { namedExports: {
  usableApiKeys: async () => [{ provider: keyProvider, responsesApi, models: advertisedModels, modelInfo: { [searchModel]: { webSearch: true } } }],
  openApiKeyForChat: async () => {
    opens++
    if (!allowed) throw Error('apiKeyNotFound')
    return {
      apiKey: 'synthetic-key',
      baseUrl: keyProvider === 'openai' ? 'https://api.openai.com/v1' : 'https://provider.fixture.invalid/v1',
      provider: keyProvider, protocol, responsesApi, modelInfo: { [searchModel]: { pro } },
      ...(keySpeedModes ? { modelSpeedModes: keySpeedModes } : {}),
      ...(keyDaybreak ? { daybreak: keyDaybreak } : {}),
    }
  },
} })
mock.module(new URL('./model-gateway/litellm-client.ts', import.meta.url).href, { namedExports: {
  createLiteLLMModel: (modelId: string, options: typeof credentials[number]) => {
    credentials.push(options)
    return { specificationVersion: 'v4', provider: 'litellm', modelId, supportedUrls: {},
      doGenerate: async () => { calls++; return { content: [] } } }
  },
} })
mock.module(new URL('./search/rate-limit.ts', import.meta.url).href, { namedExports: {
  admitWebRequest: async (_pool: unknown, userId: string) => { rateUsers.push(userId); return rateAllowed },
} })
mock.module(new URL('./tracing/ai.ts', import.meta.url).href, { namedExports: { observedModel: (model: unknown) => model } })

test('API key chat routes through LiteLLM and reopens authorization at every call', async () => {
  const { resolveApiKeyChatModel } = await import('./model-api-key-chat')
  const model = await resolveApiKeyChatModel({ type: 'api_key', ownerId: 'owner', workspaceId: 'workspace',
    keyId: 'key', modelId: 'chosen-model', coordinator: true } as never)
  assert.equal(typeof model, 'object')
  if (typeof model !== 'object' || model.specificationVersion !== 'v4') throw Error('Expected a model')
  await model.doGenerate({ prompt: [] })
  assert.equal(opens, 2)
  assert.equal(calls, 1)
  assert.deepEqual(credentials[1], { user: 'workspace', credential: {
    apiKey: 'synthetic-key', baseUrl: 'https://provider.fixture.invalid/v1', provider: 'openai', modelId: 'chosen-model',
  } })
  allowed = false
  await assert.rejects(async () => model.doGenerate({ prompt: [] }), /apiKeyNotFound/)
  assert.equal(calls, 1, 'revoked access cannot dispatch another model request')

  // Verified server-advertised speedModes are forwarded on API-key chats; unadvertised models remain unchanged.
  allowed = true
  keySpeedModes = { 'chosen-model': ['fast', 'ultrafast'] }
  const ultraModel = await resolveApiKeyChatModel({ type: 'api_key', ownerId: 'owner', workspaceId: 'workspace',
    keyId: 'key', modelId: 'chosen-model', coordinator: true } as never, 'ultrafast')
  if (typeof ultraModel !== 'object' || ultraModel.specificationVersion !== 'v4') throw Error('Expected a model')
  await ultraModel.doGenerate({ prompt: [] })
  assert.equal(credentials.at(-1)?.serviceTier, 'ultrafast')
  keyProvider = 'anthropic'
  protocol = 'anthropic'
  await ultraModel.doGenerate({ prompt: [] })
  assert.equal(credentials.at(-1)?.serviceTier, undefined, 'Anthropic has no ultrafast wire tier')
  keyProvider = 'custom'
  protocol = 'gemini'
  const stale = await resolveApiKeyChatModel({ type: 'api_key', ownerId: 'owner', workspaceId: 'workspace', keyId: 'key', modelId: 'chosen-model' }, 'fast')
  await stale.doGenerate({ prompt: [] })
  assert.equal(credentials.at(-1)?.serviceTier, undefined, 'Gemini ignores stale speed metadata')
  protocol = 'openai'
  keySpeedModes = { 'chosen-model': [] }
  await ultraModel.doGenerate({ prompt: [] })
  assert.equal(credentials.at(-1)?.serviceTier, undefined)

  // OpenAI BYOK Daybreak re-verifies provider and live Daybreak entitlement on every call.
  keyProvider = 'custom'
  keyDaybreak = { checkedAt: '2026-11-26T00:00:00.000Z', granted: ['chosen-model'], tiers: ['red'], grants: [{ tier: 'red', granted: ['chosen-model'] }] }
  await assert.rejects(async () => resolveApiKeyChatModel({ type: 'api_key', ownerId: 'owner', workspaceId: 'workspace',
    keyId: 'key', modelId: 'chosen-model', coordinator: true } as never, undefined, false, 'daybreak_red'), /model_daybreak_unavailable/)
  keyProvider = 'openai'
  const daybreakModel = await resolveApiKeyChatModel({ type: 'api_key', ownerId: 'owner', workspaceId: 'workspace',
    keyId: 'key', modelId: 'chosen-model', coordinator: true } as never, undefined, false, 'daybreak_red')
  if (typeof daybreakModel !== 'object' || daybreakModel.specificationVersion !== 'v4') throw Error('Expected a model')
  await daybreakModel.doGenerate({ prompt: [] })
  assert.equal(credentials.at(-1)?.cyberAccessProgram, 'daybreak_red')
  keyDaybreak = { checkedAt: '2026-11-26T00:00:00.000Z', granted: [] }
  await assert.rejects(async () => daybreakModel.doGenerate({ prompt: [] }), /model_daybreak_unavailable/)
})

test('reopening the exact key enforces capability and Responses protocol changes', async () => {
  const { resolveApiKeyChatModel } = await import('./model-api-key-chat')
  const selection = { type: 'api_key', ownerId: 'owner', workspaceId: 'workspace', keyId: 'key', modelId: searchModel } as const
  keyProvider = 'openai'
  keySpeedModes = undefined
  const model = await resolveApiKeyChatModel(selection, 'fast')
  await model.doGenerate({ prompt: [] })
  assert.equal(credentials.at(-1)?.serviceTier, undefined)
  pro = true
  const upgraded = await resolveApiKeyChatModel(selection, undefined, true)
  await upgraded.doGenerate({ prompt: [] })
  assert.equal(credentials.at(-1)?.pro, true)
  responsesApi = false
  await assert.rejects(async () => upgraded.doGenerate({ prompt: [] }), /model_pro_unavailable/)
  responsesApi = true
  pro = false
  await assert.rejects(async () => upgraded.doGenerate({ prompt: [] }), /model_pro_unavailable/)
})

test('native search follows the actual key, endpoint protocol and advertised model capability', async () => {
  const { apiKeyNativeSearchBackend } = await import('./model-api-key-chat')
  const selection = { type: 'api_key', ownerId: 'owner', workspaceId: 'workspace', keyId: 'key', modelId: 'gpt-5.5' } as const
  keyProvider = 'openai'
  assert.equal(await apiKeyNativeSearchBackend(selection), 'openai')
  responsesApi = false
  assert.equal(await apiKeyNativeSearchBackend(selection), undefined)
  responsesApi = true
  advertisedModels = []
  assert.equal(await apiKeyNativeSearchBackend(selection), undefined)
  advertisedModels = ['gpt-5.5']
  searchModel = ''
  assert.equal(await apiKeyNativeSearchBackend(selection), undefined)
  searchModel = 'gpt-5.5'
  keyProvider = 'custom'
  assert.equal(await apiKeyNativeSearchBackend(selection), undefined)
  keyProvider = 'anthropic'
  responsesApi = false
  advertisedModels = ['claude-haiku-5.5', 'claude-haiku-5-5', 'gpt-5.5']
  searchModel = 'claude-haiku-5.5'
  assert.equal(await apiKeyNativeSearchBackend(selection), undefined)
  assert.equal(await apiKeyNativeSearchBackend({ ...selection, modelId: 'claude-haiku-5.5' }), 'anthropic')
  assert.equal(await apiKeyNativeSearchBackend({ ...selection, modelId: 'claude-haiku-5-5' }), undefined)
})

test('native search refreshes capability and shares the web limit before provider work', async () => {
  const { resolveApiKeyChatModel } = await import('./model-api-key-chat')
  const selection = { type: 'api_key', ownerId: 'owner', workspaceId: 'workspace', keyId: 'key', modelId: 'gpt-5.5' } as const
  keyProvider = 'openai'
  responsesApi = true
  searchModel = 'gpt-5.5'
  const model = await resolveApiKeyChatModel(selection)
  if (typeof model !== 'object' || model.specificationVersion !== 'v4') throw Error('Expected a model')
  const before = calls
  const args = { prompt: [], tools: [{ type: 'provider' as const, id: 'openai.web_search' as const, name: 'web_search', args: {} }] }
  rateAllowed = false
  await assert.rejects(async () => model.doGenerate(args), /web_search_rate_limited/)
  assert.equal(calls, before)
  rateAllowed = true
  responsesApi = false
  await assert.rejects(async () => model.doGenerate(args), /model_native_web_search_unavailable/)
  assert.equal(calls, before)
  responsesApi = true
  await model.doGenerate(args)
  assert.equal(calls, before + 1)
  assert.deepEqual(rateUsers, ['owner', 'owner'])
})

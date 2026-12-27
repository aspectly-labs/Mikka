import assert from 'node:assert/strict'
import { after, before, beforeEach, mock, test } from 'node:test'
import type { Pool } from 'pg'
import type { BotSubscriptionChoice } from './bot-model-choice'
import type { UsableApiKey } from './model-api-keys'
import { creditsOptionId } from './bot-model-menu-view'
import { SELF_HOSTED_DEFAULT_CATALOG_ID } from './model-gateway/config'

/** A Mikka 额度 pick (decision 2026-11-15-1900). */
const CREDITS_MODEL = 'deepseek/deepseek-v4-pro'
const CREDITS = creditsOptionId(CREDITS_MODEL)
const offer = { id: CREDITS_MODEL, pricing: { input: 1, output: 2 } }
const local = { ...offer, id: SELF_HOSTED_DEFAULT_CATALOG_ID, name: 'Administrator model' }
let offers: { id: string; pricing: typeof offer.pricing | null }[] = [offer, local]
mock.module(new URL('./model-catalog-server.ts', import.meta.url).href, { namedExports: {
  modelCatalog: async () => offers,
} })

type Fallback = { kind: 'api_key'; keyId: string; model: string } | { kind: 'subscription'; bindingId: string; model: string } | null
let fallback: Fallback = null
let fallbackReads = 0
mock.module(new URL('./model-api-keys.ts', import.meta.url).href, { namedExports: {
  botApiKeyChoice: async () => assert.fail('these choices already carry the saved preference'),
  usableApiKeys: async () => assert.fail('these choices already carry the authorized key list'),
} })
mock.module(new URL('./points-fallback.ts', import.meta.url).href, { namedExports: {
  hostedPointsRefusal: async () => null,
  pointsFallback: async () => { fallbackReads++; return fallback },
} })
let resolveBotModelChoice: typeof import('./bot-model-choice')['resolveBotModelChoice']
const previousEdition = process.env.MIKKA_EDITION
before(async () => {
  process.env.MIKKA_EDITION = 'cloud'
  ;({ resolveBotModelChoice } = await import('./bot-model-choice'))
})
after(() => {
  if (previousEdition === undefined) delete process.env.MIKKA_EDITION
  else process.env.MIKKA_EDITION = previousEdition
})
beforeEach(() => { fallback = null; fallbackReads = 0; offers = [offer, local]; process.env.MIKKA_EDITION = 'cloud' })

const binding: BotSubscriptionChoice = {
  bindingId: '10000000-0000-4000-8000-000000000001',
  connectionId: '10000000-0000-4000-8000-000000000002',
  ownerId: 'alice', modelId: 'claude-haiku-5-5', provider: 'claude',
}
const key: UsableApiKey = {
  id: '10000000-0000-4000-8000-000000000003', ownerId: 'alice', mine: true, workspace: false,
  provider: 'openai', name: null, baseUrl: null, protocol: 'openai',
  last4: 'test', models: ['gpt-6-luna'], modelsError: null, responsesApi: true,
}

function fixture(ownerId = 'alice', flags: (boolean | Error)[] = [true]) {
  const scope = { ownerId, workspaceId: '10000000-0000-4000-8000-000000000004' }
  const calls: string[] = []
  const state = { own: [] as BotSubscriptionChoice[], selected: undefined as BotSubscriptionChoice | undefined,
    shared: undefined as BotSubscriptionChoice | undefined, pooled: [] as BotSubscriptionChoice[] }
  const query = { query: async (sql: string, values: unknown[]) => {
    // Exercise the real hostedModelEnabled SQL, not a mocked policy result.
    assert.match(sql, /SELECT COALESCE.*hostedModelEnabled.*FROM "user" u WHERE id=\$1/)
    assert.deepEqual(values, [ownerId])
    calls.push('hosted')
    const flag = flags.length > 1 ? flags.shift()! : flags[0]!
    if (flag instanceof Error) throw flag
    return { rows: [{ enabled: flag }] }
  } }
  const settings = {
    chatModels: async () => { calls.push('models'); return state.own },
    chatBinding: async (actual: typeof scope, id: string) => {
      assert.deepEqual(actual, scope); calls.push('binding')
      return state.selected?.bindingId === id ? state.selected : undefined
    },
    sharedChatBinding: async (actual: typeof scope, _botId: string, id: string) => {
      assert.deepEqual(actual, scope); calls.push('shared')
      return state.shared?.bindingId === id ? state.shared : undefined
    },
    pooledBindings: async () => { calls.push('pooled'); return state.pooled },
  }
  return { scope, query, settings, calls, state }
}
const choose = (f: ReturnType<typeof fixture>, preference: Parameters<typeof resolveBotModelChoice>[4] = {}, keys: UsableApiKey[] = []) =>
  resolveBotModelChoice(f.query as never, f.settings, f.scope, '10000000-0000-4000-8000-000000000005', preference, { keys })

test('hosted settings list the models offered by the configured LiteLLM source', async () => {
  const { readEnabledModels } = await import('./enabled-models')
  const query = { query: async (sql: string) => ({ rows: sql.includes('FROM "user"') ? [{ enabled: true }] : [] }) } as unknown as Pool
  const scope = { ownerId: 'fixture-owner', workspaceId: '10000000-0000-4000-8000-000000000001' }
  const ids = async () => (await readEnabledModels(query, scope)).sources.find(source => source.id === 'hosted')!.models.map(model => model.id)
  assert.deepEqual(await ids(), [offer.id])
  process.env.MIKKA_EDITION = 'community'
  assert.deepEqual(await ids(), [local.id])
  offers = [offer, { ...local, pricing: null }]
  assert.deepEqual(await ids(), [])
  offers = []
  assert.deepEqual(await ids(), [])
})

for (const source of ['selected', 'default'] as const) test(`a valid ${source} subscription does not query unrelated hosted policy`, async () => {
  const f = fixture('alice', [new Error('the unrelated hosted read must not run')])
  if (source === 'selected') f.state.selected = binding
  else f.state.own = [binding]
  const explicit = source === 'selected'
  const result = await choose(f, explicit ? { selected: binding.bindingId } : {})
  assert.deepEqual(result, { kind: 'subscription', binding, chosen: explicit })
  assert.equal(f.calls.filter(call => call === 'hosted').length, 0)
})

test('a valid explicit API key does not query hosted policy', async () => {
  const f = fixture('alice', [new Error('the unrelated hosted read must not run')])
  assert.deepEqual(await choose(f, { key: { keyId: key.id, model: 'gpt-6-luna' } }, [key]),
    { kind: 'apiKey', key, model: 'gpt-6-luna', chosen: true })
  assert.deepEqual(f.calls, [])
})

test('explicit hosted choice reads once before subscriptions and each new choice reads fresh policy', async () => {
  const f = fixture('alice', [true, false])
  f.state.own = [binding]
  assert.deepEqual(await choose(f, { selected: CREDITS }), { kind: 'hosted', model: offer, chosen: true })
  assert.deepEqual(f.calls, ['hosted'])
  // A disabled paid choice cannot silently use another account.
  assert.deepEqual(await choose(f, { selected: CREDITS }), { kind: 'none', chosen: true })
  assert.deepEqual(f.calls, ['hosted', 'hosted'])
})

for (const kind of ['subscription', 'api_key'] as const) test(`no choice takes the ${kind} 优先使用的模型 names, without reading hosted policy`, async () => {
  const f = fixture('alice', [new Error('no Mikka 额度 is involved')])
  if (kind === 'subscription') {
    fallback = { kind, bindingId: binding.bindingId, model: binding.modelId }
    f.state.selected = binding
  } else fallback = { kind, keyId: key.id, model: 'gpt-6-luna' }
  assert.deepEqual(await choose(f, {}, [key]), kind === 'subscription'
    ? { kind: 'subscription', binding, chosen: false, fallback: 'preference' }
    : { kind: 'apiKey', key, model: 'gpt-6-luna', chosen: false, fallback: 'preference' })
  assert.equal(f.calls.filter(call => call === 'hosted').length, 0)
  assert.equal(fallbackReads, 1)
})

test('neither edition invents a default and a saved alias needs a current self-hosted offer', async () => {
  const pick = { selected: creditsOptionId(local.id) }
  assert.deepEqual(await choose(fixture(), pick), { kind: 'none', chosen: true })
  for (const edition of ['cloud', 'community']) {
    process.env.MIKKA_EDITION = edition
    assert.deepEqual(await choose(fixture('alice', [new Error('no hosted read')])), { kind: 'none', chosen: false })
  }
  assert.deepEqual(await choose(fixture(), pick), { kind: 'hosted', model: local, chosen: true })
  offers = []
  assert.deepEqual(await choose(fixture(), pick), { kind: 'none', chosen: true })
})

test('actual hosted policy failure on a Mikka 额度 pick propagates and the next invocation can recover', async () => {
  const failure = new Error('synthetic hosted policy read failure')
  const f = fixture('alice', [failure, true])
  await assert.rejects(choose(f, { selected: CREDITS }), error => error === failure)
  assert.equal(fallbackReads, 0)
  assert.deepEqual(await choose(f, { selected: CREDITS }), { kind: 'hosted', model: offer, chosen: true })
  assert.equal(f.calls.filter(call => call === 'hosted').length, 2)
})

test('concurrent owners do not share hosted policy and community servers still respect a disabled source', async () => {
  const alice = fixture('alice', [true]), bob = fixture('bob', [false])
  const [onAlice, onBob] = await Promise.all([choose(alice, { selected: CREDITS }), choose(bob, { selected: CREDITS })])
  assert.equal(onAlice.kind, 'hosted')
  assert.equal(onBob.kind, 'none')
  assert.equal(alice.calls.filter(call => call === 'hosted').length, 1)
  assert.equal(bob.calls.filter(call => call === 'hosted').length, 1)
  process.env.MIKKA_EDITION = 'community'
  assert.equal((await choose(fixture('alice', [false]), { selected: creditsOptionId(local.id) })).kind, 'none')
})

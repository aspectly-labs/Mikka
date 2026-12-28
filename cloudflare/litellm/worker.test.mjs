import assert from 'node:assert/strict'
import test from 'node:test'
import { converter, LiteLlm, masterKey, sharedContext } from './testing.mjs'

const deployments = name => JSON.stringify([{ model_name: name, litellm_params: { model: 'openai/fixture' } }])

async function reload(ctx, models, abort = new AbortController().signal) {
  const worker = new LiteLlm(ctx, { LITELLM_MASTER_KEY: masterKey, MIKKA_LITELLM_MODELS: models })
  await ctx.initialized
  // The SDK bypasses the start hook for healthy instances across Worker reloads.
  if (!ctx.container.running || !ctx.container.ready) await worker.startAndWaitForPorts(4000, { abort })
  return ctx.container.env
}

test('the shared LiteLLM instance stays warm only for the same model configuration', async () => {
  const ctx = sharedContext()
  const original = await reload(ctx, deployments('first'))
  assert.equal(await reload(ctx, deployments('first')), original)
  assert.equal((await reload(ctx, deployments('second'))).MIKKA_LITELLM_MODELS, deployments('second'))
  assert.equal(ctx.storage.kv.size, 1)
  assert.match(ctx.storage.kv.values().next().value, /^[0-9a-f]{64}$/)
  assert.equal((await reload(ctx, deployments('first'))).MIKKA_LITELLM_MODELS, deployments('first'))
  const removed = await reload(ctx, undefined)
  assert.equal(removed.MIKKA_LITELLM_MODELS, undefined)
  assert.equal(await reload(ctx, undefined), removed)
})

test('credential changes replace a warm converter without changing the public model revision', async () => {
  const ctx = sharedContext()
  ctx.fetch = () => Response.json({ data })
  const credentials = { AI_GATEWAY_API_KEY: 'first', LITELLM_MASTER_KEY: masterKey }
  const read = async () => {
    const worker = await converter(ctx, [title], credentials)
    const response = await worker.fetch(new Request('http://litellm/v1/mikka/catalog', {
      headers: { authorization: 'Bearer ' + credentials.LITELLM_MASTER_KEY },
    }))
    assert.equal(response.status, 200)
    assert.equal(ctx.container.env.AI_GATEWAY_API_KEY, credentials.AI_GATEWAY_API_KEY)
    assert.ok(ctx.container.env.LITELLM_MASTER_KEY === credentials.LITELLM_MASTER_KEY)
    const { revision } = await response.json()
    return revision
  }
  const revision = await read()
  credentials.AI_GATEWAY_API_KEY = 'second'
  assert.equal(await read(), revision)
  credentials.LITELLM_MASTER_KEY += '-new'
  assert.equal(await read(), revision)
})

test('a BYOK-only converter also rejects invalid or reserved deployments', async () => {
  for (const raw of ['["invalid"]', deployments('openai/one'), deployments('*')])
    await assert.rejects(reload(sharedContext(), raw), { message: 'LITELLM_CONFIGURATION_INVALID' })
})

test('an already-running LiteLLM instance without a recorded catalogue must restart', async () => {
  const ctx = sharedContext()
  ctx.container = { running: true, ready: true, env: { MIKKA_LITELLM_MODELS: deployments('old') } }
  assert.equal((await reload(ctx, undefined)).MIKKA_LITELLM_MODELS, undefined)
})

test('a failed replacement cannot be reused on rollback, even after the previous instance slept', async () => {
  for (const running of [true, false]) {
    const ctx = sharedContext()
    await reload(ctx, deployments('original'))
    ctx.container.running = running
    await assert.rejects(reload(ctx, deployments('replacement'), AbortSignal.abort()), { name: 'AbortError' })
    assert.equal(ctx.storage.kv.size, 0)
    assert.equal((await reload(ctx, deployments('original'))).MIKKA_LITELLM_MODELS, deployments('original'))
  }
})

test('a cold LiteLLM port can open after the default deadline without losing request cancellation', async () => {
  const container = new LiteLlm(sharedContext(), { LITELLM_MASTER_KEY: masterKey })
  assert.equal(container.envVars.MIKKA_LITELLM_MODELS, undefined)
  const abort = new AbortController()
  await container.startAndWaitForPorts(4000, { abort: abort.signal })
  abort.abort()
  await assert.rejects(container.startAndWaitForPorts(4000, { abort: abort.signal }), { name: 'AbortError' })
})

test('LiteLLM intercepts the internal callback before the container starts', async () => {
  const calls = []
  const outbound = {}
  const ctx = sharedContext()
  ctx.exports = { SubscriptionChatOutbound: outbound }
  ctx.container.interceptOutboundHttps = (...args) => calls.push(args)
  const container = new LiteLlm(ctx, { LITELLM_MASTER_KEY: masterKey,
    MIKKA_LITELLM_MODELS: '[]', SUBSCRIPTION_API: {}, MIKKA_SUBSCRIPTION_CPA_CHAT_URL: 'https://outside.example.invalid' })
  assert.equal(container.envVars.MIKKA_LITELLM_MODELS, '[]')
  assert.equal(container.envVars.MIKKA_SUBSCRIPTION_CPA_CHAT_URL, 'https://subscription-chat.internal/mikka/api/internal/subscription/chat')
  assert.equal(container.envVars.MIKKA_LITELLM_PRIVATE_CA_FILE, '/etc/cloudflare/certs/cloudflare-containers-ca.crt')
  await container.startAndWaitForPorts(4000, { abort: new AbortController().signal })
  assert.deepEqual(calls, [['subscription-chat.internal', outbound]])
})

const api_key = 'os.environ/AI_GATEWAY_API_KEY'
const title = { model_name: 'mikka-title', litellm_params: { model: 'vercel_ai_gateway/fixture/one', api_key, reasoning_effort: 'none' } }
const decision = { model_name: 'mikka-decision', litellm_params: { model: 'openai/fixture/judge-decisions', api_key,
  api_base: 'os.environ/VERCEL_AI_GATEWAY_API_BASE' }, model_info: { mode: 'decisions', base_model: 'judge' } }
const data = ['fixture/one', 'fixture/judge'].map(id => ({ id, pricing: { input: 1, output: 2 } }))
const authorization = 'Bearer ' + masterKey

async function catalog(rows, auth = authorization, status = 200, offers = data) {
  const ctx = sharedContext()
  ctx.fetch = () => Response.json({ data: offers, revision: 'untrusted', roles: { 'mikka-planning': 'fixture/one' } }, { status })
  const worker = await converter(ctx, rows)
  return worker.fetch(new Request('http://litellm/v1/mikka/catalog', { headers: { authorization: auth } }))
}

test('only the master can read verified Gateway assignments from the serving container', async () => {
  const rows = [title, decision, { ...title, model_name: 'mikka-default' }, { ...title, model_name: 'mikka-planning' }]
  const response = await catalog(rows)
  const result = await response.json()
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.match(result.revision, /^[0-9a-f]{64}$/)
  assert.deepEqual(result, { data, revision: result.revision, roles: {
    'mikka-title': 'fixture/one', 'mikka-decision': 'fixture/judge', 'mikka-default': 'fixture/one', 'mikka-planning': 'fixture/one',
  } })
  assert.equal((await catalog(rows, 'Bearer untrusted')).status, 403)
  assert.equal((await catalog(rows, authorization, 502)).status, 502)
})

test('additional named deployments do not mask an unrelated Gateway role', async () => {
  const other = { model_name: 'secondary', litellm_params: { model: 'openai/fixture-aux', api_key: 'os.environ/NEON_AI_GATEWAY_TOKEN' } }
  assert.deepEqual((await (await catalog([title, other])).json()).roles, { 'mikka-title': 'fixture/one' })
  for (const raw of ['[', null, ...['*', 'mikka-credits/fixture/one', 'mikka-native-responses/openai/one', 'openai/one', 'anthropic/one'].map(model_name => [title, { ...other, model_name }])])
    await assert.rejects(catalog(raw), { message: 'LITELLM_CONFIGURATION_INVALID' })
})

test('ambiguous and non-Gateway roles have no Gateway quote', async () => {
  for (const rows of [[], [title, title], [{ ...title, model_name: 'arbitrary' }],
    [{ ...title, litellm_params: { ...title.litellm_params, custom_llm_provider: 'elsewhere' } }],
    [{ ...title, litellm_params: { ...title.litellm_params, api_base: 'https://elsewhere.invalid' } }],
    [{ ...title, litellm_params: { ...title.litellm_params, api_key: 'os.environ/NEON_AI_GATEWAY_TOKEN' } }],
    [{ ...title, litellm_params: { ...title.litellm_params, model: 'openai/fixture/one' } }],
    [{ ...decision, model_info: { mode: 'chat', base_model: 'judge' } }],
    [{ ...decision, model_info: { mode: 'decisions', base_model: 'other/judge' } }],
    [{ ...decision, litellm_params: { ...decision.litellm_params, api_base: 'os.environ/NEON_AI_GATEWAY_CHAT_URL' } }]]) {
    const response = await (await catalog(rows)).json()
    assert.deepEqual(response.roles, {})
  }
  for (const offers of [[], [{ id: 'fixture/one' }], [...data, { id: 'fixture/one' }]]) {
    assert.deepEqual((await (await catalog([title], authorization, 200, offers)).json()).roles, {})
  }
})

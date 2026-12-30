import assert from 'node:assert/strict'
import test from 'node:test'
import { FAKE_MODEL_KEY } from '../../tests/fakes/litellm.mjs'
import { LOCAL_LITELLM_KEY, LOCAL_LITELLM_URL } from './services.mjs'
import { devLocalDatabaseEnv } from './guard.mjs'
import { devLocalTarget, installDevLocalTransport } from './transport.mjs'

const db = 'postgres://dev:pw@127.0.0.1:5432/mikka_dev_e2e'
const base = { MIKKA_LOCAL_TEST_ACCOUNTS: '1', E2E_DATABASE_URL: db }
const local = { ...base, MIKKA_DATABASE_URL: db, DATABASE_URL: db }

test('dev:local holds only in local test-account mode, off any deployment or production build', () => {
  for (const patch of [
    { MIKKA_LOCAL_TEST_ACCOUNTS: undefined }, { E2E_DATABASE_URL: undefined },
    { DATABASE_URL: 'postgres://dev:pw@db.example.com:5432/mikka_dev_e2e' },
    { MIKKA_DATABASE_URL: 'postgres://dev:pw@127.0.0.1:5432/orvilo_mvp' },
    { VERCEL: '1' }, { VERCEL_ENV: 'preview' }, { NODE_ENV: 'production' },
  ]) assert.throws(() => devLocalDatabaseEnv({ ...local, ...patch }), /dev:local needs/)
})

test('dev:local fills missing app URLs from E2E_DATABASE_URL and keeps explicit credentials', () => {
  const defaults = { DATABASE_URL: db, MIKKA_DATABASE_URL: db }
  const app = 'postgresql://app:pw@127.0.0.1:5432/mikka_dev_e2e'
  assert.deepEqual(devLocalDatabaseEnv(base), defaults)
  for (const key of ['DATABASE_URL', 'MIKKA_DATABASE_URL']) {
    assert.deepEqual(devLocalDatabaseEnv({ ...base, [key]: app }), { ...defaults, [key]: app })
    assert.deepEqual(devLocalDatabaseEnv({ ...local, [key]: '' }), defaults)
  }
  assert.deepEqual(devLocalDatabaseEnv({ ...local, MIKKA_DATABASE_URL: app }), { DATABASE_URL: db, MIKKA_DATABASE_URL: app })
})

test('dev:local rejects conflicting disposable databases without reporting URLs', () => {
  for (const key of ['DATABASE_URL', 'MIKKA_DATABASE_URL', 'ORVILO_DATABASE_URL']) {
    assert.throws(() => devLocalDatabaseEnv({ ...local, [key]: 'postgres://dev:pw@127.0.0.1:5432/other_e2e' }),
      { message: 'FIXTURE_DATABASES_MUST_MATCH' })
  }
})

test('only GitHub and the explicitly synthetic LiteLLM and Resend go to the local fake', () => {
  assert.equal(devLocalTarget('https://api.github.com/repos/mikka-e2e/core-loop/installation?x=1', local), 'http://127.0.0.1:3191/github/repos/mikka-e2e/core-loop/installation?x=1')
  for (const path of ['/v1/decisions', '/v1/chat/completions']) {
    const url = LOCAL_LITELLM_URL + path
    assert.equal(devLocalTarget(url, { ...local, MIKKA_LITELLM_URL: LOCAL_LITELLM_URL, MIKKA_LITELLM_MASTER_KEY: LOCAL_LITELLM_KEY }), url)
    assert.equal(devLocalTarget(url, { ...local, MIKKA_LITELLM_URL: LOCAL_LITELLM_URL, MIKKA_LITELLM_MASTER_KEY: 'real-key' }), null)
  }
  assert.equal(devLocalTarget('https://api.resend.com/emails', { ...local, RESEND_API_KEY: 'mikka-local-outbox' }), 'http://127.0.0.1:3191/resend/emails')
  assert.equal(devLocalTarget('https://api.resend.com/emails', { ...local, RESEND_API_KEY: 're_real' }), null)
  assert.equal(devLocalTarget('https://api.resend.com/domains', { ...local, RESEND_API_KEY: 'mikka-local-outbox' }), null)
  assert.equal(devLocalTarget('https://api.deepseek.com/v1/chat/completions', local), null)
  assert.equal(devLocalTarget('https://github.com/login/oauth/authorize', local), null)
})

test('the transport refuses to install outside dev:local and rewrites only matched requests', async () => {
  assert.throws(() => installDevLocalTransport({ ...local, VERCEL_ENV: 'production' }, async () => new Response()), /dev:local needs/)
  const seen = []
  const restore = installDevLocalTransport(local, async request => { seen.push(request.url); return new Response('ok') })
  try {
    await fetch('https://api.github.com/user/4242')
    await fetch('https://api.deepseek.com/v1/models', { headers: { authorization: `Bearer ${FAKE_MODEL_KEY}` } })
  } finally { restore() }
  assert.deepEqual(seen, ['http://127.0.0.1:3191/github/user/4242', 'http://127.0.0.1:3191/litellm/v1/models'])
})

test('local acceptance rejects live inference even with inherited credentials and the retired live flag', async () => {
  const env = { ...local, MIKKA_LOCAL_LIVE_MODELS: '1', MIKKA_LITELLM_URL: 'https://manual.invalid', MIKKA_LITELLM_MASTER_KEY: 'fixture' }
  const seen = []
  const restore = installDevLocalTransport(env, async request => { seen.push(request.url); return new Response('ok') })
  try {
    for (const url of [
      'https://api.deepseek.com/v1/chat/completions',
      'https://api.deepseek.com/anthropic/v1/messages',
      'https://ai-gateway.vercel.sh/v1/responses',
      env.MIKKA_LITELLM_URL + '/v1/chat/completions',
    ]) await assert.rejects(fetch(url, { method: 'POST', body: '{}' }), /unstubbed external request/)
    await assert.rejects(fetch('https://api.deepseek.com/v1/models', { headers: { authorization: 'Bearer inherited' } }), /Synthetic/)
    assert.deepEqual(seen, [])
  } finally { restore() }
})

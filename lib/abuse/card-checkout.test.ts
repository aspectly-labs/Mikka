import assert from 'node:assert/strict'
import { before, beforeEach, mock, test } from 'node:test'
import { BASE_PATH } from '../base-path'

const workspaceId = '11111111-1111-4111-8111-111111111111'
// The person's own workspace: verification is theirs, whichever workspace they start it from (C19).
const teamId = '22222222-2222-4222-8222-222222222222'
const env = { MIKKA_EDITION: 'cloud', STRIPE_SECRET_KEY: 'sk_test_fixture', STRIPE_WEBHOOK_SECRET: 'whsec_fixture', BETTER_AUTH_URL: 'https://app.example' }
let member = true
let maySpend = true
let customerId: string | undefined
let providerStatus = 200
let sessionUrl = 'https://checkout.stripe.com/c/pay/fixture'
const authorizations: unknown[][] = []
const queries: Array<{ sql: string; values: string[] }> = []
const requests: Array<{ url: string; body: URLSearchParams; idempotencyKey: string | undefined }> = []
class WorkspaceError extends Error { constructor(readonly code: string) { super(code) } }

mock.module(new URL('../db/index.ts', import.meta.url).href, { namedExports: { pool: {
  query: async (sql: string, values: string[]) => {
    if (sql.includes('FROM "user"')) return { rows: values[0] === 'stranger' ? [] : [{ id: values[0], email: `${values[0]}@example.com`, name: values[0] }] }
    queries.push({ sql, values })
    if (sql.includes('INSERT INTO workspace_billing')) customerId ??= values[1]
    return { rows: customerId ? [{ id: customerId }] : [] }
  },
} } })
const unattachedWorkspace = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }) }
mock.module(new URL('../workspace-db.ts', import.meta.url).href, { namedExports: { workspaceDb: {
  transaction: async (fn: (tx: unknown) => Promise<void>) => fn(unattachedWorkspace),
} } })
mock.module(new URL('../personal-workspace.ts', import.meta.url).href, { namedExports: { ensurePersonalWorkspace: async () => workspaceId } })
mock.module(new URL('../workspace-access.ts', import.meta.url).href, { namedExports: {
  WorkspaceError,
  requireWorkspace: async (...args: unknown[]) => {
    authorizations.push(args.slice(1))
    if (!member || (args[3] === true && !maySpend)) throw new WorkspaceError('workspaceAccessDenied')
  },
} })
let createCardSetup: typeof import('./card-checkout')['createCardSetup']
let pointsPurchaseUrl: typeof import('../billing/points-purchase')['pointsPurchaseUrl']
before(async () => {
  ({ createCardSetup } = await import('./card-checkout'));
  ({ pointsPurchaseUrl } = await import('../billing/points-purchase'))
})
beforeEach(() => {
  member = true
  maySpend = true
  customerId = 'cus_existing'
  providerStatus = 200
  sessionUrl = 'https://checkout.stripe.com/c/pay/fixture'
  authorizations.length = 0
  queries.length = 0
  requests.length = 0
})
const fake = (async (url: string, init?: RequestInit) => {
  requests.push({ url, body: new URLSearchParams(String(init?.body)), idempotencyKey: (init?.headers as Record<string, string> | undefined)?.['idempotency-key'] })
  return Response.json(url.endsWith('/customers') ? { id: 'cus_new' } : { id: `cs_fixture_${requests.length}`, url: sessionUrl }, { status: providerStatus })
}) as typeof fetch

test('any member, from a team, gets hosted setup Checkout for their own personal workspace; no charge or Payment Element data', async () => {
  assert.deepEqual(await createCardSetup('actor', teamId, fake, 'zh-CN', env), { url: sessionUrl })
  // Membership of the workspace it starts from, not its admin role.
  assert.deepEqual(authorizations, [[teamId, 'actor']])
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, 'https://api.stripe.com/v1/checkout/sessions')
  const body = requests[0].body
  assert.equal(body.get('mode'), 'setup')
  assert.equal(body.get('currency'), 'usd')
  assert.equal(body.get('customer'), 'cus_existing')
  assert.equal(body.get('client_reference_id'), workspaceId)
  assert.equal(body.get('allowed_payment_method_types[0]'), 'card')
  assert.equal(body.has('allowed_payment_method_types[1]'), false)
  assert.equal(body.get('metadata[workspaceId]'), workspaceId)
  assert.equal(body.get('setup_intent_data[metadata][workspaceId]'), workspaceId)
  for (const key of ['amount', 'line_items', 'payment_method_types[0]', 'client_secret', 'customer_email', 'email']) assert.equal(body.has(key), false)
  const success = body.get('success_url')!
  assert.ok(success.endsWith('&session_id={CHECKOUT_SESSION_ID}'))
  const back = new URL(success)
  assert.equal(back.origin, env.BETTER_AUTH_URL)
  assert.equal(back.pathname, `${BASE_PATH}/settings`)
  assert.equal(back.searchParams.get('section'), 'billing')
  assert.equal(back.searchParams.get('workspace'), workspaceId)
  assert.equal(back.searchParams.get('verify'), 'success')
  const cancel = new URL(body.get('cancel_url')!)
  assert.equal(cancel.searchParams.get('verify'), 'cancelled')
  assert.equal(cancel.searchParams.has('session_id'), false)
  assert.deepEqual(queries.at(-1)?.values, ['cs_fixture_1', workspaceId, 'cus_existing'])
})

test('someone outside the workspace cannot create a Stripe customer or a verification session', async () => {
  member = false
  await assert.rejects(createCardSetup('outsider', teamId, fake, 'en', env), /workspaceAccessDenied/)
  assert.equal(requests.length, 0)
  assert.equal(queries.length, 0)
})

test('a missing Stripe key, fulfillment secret or configured origin makes verification unavailable', async () => {
  for (const config of [{}, { ...env, STRIPE_SECRET_KEY: undefined }, { ...env, STRIPE_WEBHOOK_SECRET: undefined }, { ...env, BETTER_AUTH_URL: undefined }]) {
    await assert.rejects(createCardSetup('actor', workspaceId, fake, 'en', config), /billingNotConfigured/)
  }
  assert.equal(requests.length, 0)
  assert.equal(queries.length, 0)
})

test('customer creation is shared with points purchases and each verification session gets its own local binding', async () => {
  customerId = undefined
  await createCardSetup('actor', workspaceId, fake, 'en', env)
  await createCardSetup('actor', workspaceId, fake, 'en', env)
  assert.equal(requests.filter(request => request.url.endsWith('/customers')).length, 1)
  assert.equal(requests[0].idempotencyKey, `points-customer:${workspaceId}`)
  assert.equal(requests[0].body.has('email'), false)
  assert.equal(requests[1].body.get('customer'), 'cus_new')
  assert.equal(requests[2].body.get('customer'), 'cus_new')
  assert.deepEqual(queries.filter(query => query.sql.includes('INSERT INTO hosted_setup_intents')).map(query => query.values), [
    ['cs_fixture_2', workspaceId, 'cus_new'], ['cs_fixture_3', workspaceId, 'cus_new'],
  ])
})

test('English Preview returns to the same configured deployment and billing section', async () => {
  await createCardSetup('actor', workspaceId, fake, 'en', { ...env, BETTER_AUTH_URL: undefined, VERCEL_ENV: 'preview', VERCEL_URL: 'preview.example' })
  const back = new URL(requests[0].body.get('success_url')!)
  assert.equal(back.origin, 'https://preview.example')
  assert.equal(back.pathname, `${BASE_PATH}/settings`)
})

test('provider failure or a non-Stripe Checkout URL cannot return a redirect or create a session binding', async () => {
  providerStatus = 500
  await assert.rejects(createCardSetup('actor', workspaceId, fake, 'en', env), /billingProviderFailed/)
  providerStatus = 200
  for (const url of ['https://attacker.example/checkout', 'http://checkout.stripe.com/checkout']) {
    sessionUrl = url
    await assert.rejects(createCardSetup('actor', workspaceId, fake, 'en', env), /billingProviderFailed/)
  }
  assert.equal(queries.some(query => query.sql.includes('INSERT INTO hosted_setup_intents')), false)
})

test('fresh card setup and payment Checkout complete concurrently with one canonical Stripe Customer', { timeout: 4000 }, async () => {
  customerId = undefined
  const bothCustomerRequests = Promise.withResolvers<void>()
  const posts: { key: string; body: string }[] = []
  const customers = new Map<string, { id: string; body: string }>()
  const sessions = new Map<string, URLSearchParams>()
  const provider: typeof fetch = async (target, init) => {
    const url = new URL(String(target))
    assert.equal(url.origin, 'https://api.stripe.com')
    assert.equal(init?.method, 'POST')
    const body = String(init?.body)
    if (url.pathname === '/v1/customers') {
      const key = new Headers(init?.headers).get('idempotency-key')
      assert.ok(key)
      posts.push({ key, body })
      // The first provider creation has completed, but both callers must get
      // past their cold local lookup before either can persist the response.
      const existing = customers.get(key) ?? { id: 'cus_concurrent_fixture', body }
      customers.set(key, existing)
      if (posts.length === 2) bothCustomerRequests.resolve()
      await bothCustomerRequests.promise
      if (existing.body !== body) return Response.json({ error: { type: 'idempotency_error' } }, { status: 400 })
      return Response.json({ id: existing.id })
    }
    assert.equal(url.pathname, '/v1/checkout/sessions')
    const form = new URLSearchParams(body), mode = form.get('mode')
    assert.ok(mode === 'setup' || mode === 'payment')
    assert.ok(!sessions.has(mode))
    sessions.set(mode, form)
    return Response.json({ id: `cs_race_${mode}`, url: `https://checkout.stripe.com/c/pay/race_${mode}` })
  }
  const result = await Promise.allSettled([
    createCardSetup('actor', teamId, provider, 'en', env),
    pointsPurchaseUrl('actor', workspaceId, 10, 'en', provider, env),
  ])
  assert.equal(posts.length, 2)
  assert.deepEqual(posts[0], posts[1], 'both callers must replay identical Stripe Customer parameters')
  assert.equal(posts[0]?.key, `points-customer:${workspaceId}`)
  assert.deepEqual([...new URLSearchParams(posts[0]?.body)], [['metadata[workspaceId]', workspaceId]])
  assert.equal(customers.size, 1)
  assert.equal(customerId, 'cus_concurrent_fixture')
  assert.deepEqual(result, [
    { status: 'fulfilled', value: { url: 'https://checkout.stripe.com/c/pay/race_setup' } },
    { status: 'fulfilled', value: { url: 'https://checkout.stripe.com/c/pay/race_payment' } },
  ])
  for (const mode of ['setup', 'payment']) {
    assert.equal(sessions.get(mode)?.get('customer'), customerId)
    assert.equal(sessions.get(mode)?.get('client_reference_id'), workspaceId)
  }
  assert.deepEqual(queries.filter(query => query.sql.includes('INSERT INTO workspace_billing')).map(query => query.values), [
    [workspaceId, customerId], [workspaceId, customerId],
  ])
  assert.deepEqual(queries.filter(query => query.sql.includes('INSERT INTO hosted_setup_intents')).map(query => query.values), [
    ['cs_race_setup', workspaceId, customerId],
  ])
})

test('personal card setup does not grant the caller permission to initiate payments', async () => {
  maySpend = false
  await assert.rejects(pointsPurchaseUrl('actor', workspaceId, 10, 'en', fake, env), /workspaceAccessDenied/)
  assert.equal(requests.length, 0)
  assert.equal(queries.length, 0)
  assert.deepEqual(await createCardSetup('actor', teamId, fake, 'en', env), { url: sessionUrl })
  assert.deepEqual(authorizations, [[workspaceId, 'actor', true, undefined], [teamId, 'actor']])
  assert.equal(requests[0]?.body.get('mode'), 'setup')
  assert.equal(requests[0]?.body.get('client_reference_id'), workspaceId)
})

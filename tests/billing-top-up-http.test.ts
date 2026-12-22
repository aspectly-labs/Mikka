import assert from 'node:assert/strict'
import { before, mock, test } from 'node:test'
import { routes } from '@/apps/api/generated/routes'
import { createApiHandler } from '@/apps/api/src/application'
import { withBasePath } from '@/lib/base-path'
import { DEFAULT_CREDIT_CONVERSION, fetchBillingCatalog } from '@/lib/billing/catalog-client'
import { BillingManagementError } from '@/lib/billing/management-client'
import { stripeConfig } from '@/lib/billing/stripe'
import { projectStripeTopUpCatalog, resolveStripeTopUpPrice, resolveStripeTopUpPrices } from '@/lib/billing/top-up-catalog'
import { createBillingTopUpCheckoutAttempt, startBillingTopUpCheckout } from '@/lib/billing/top-up-checkout-client'
import { enterprisePrincipal, type EnterprisePrincipal } from '@/lib/enterprise/principal'
import { WorkspaceError } from '@/lib/workspace-error'

const origin = 'https://mikka.example'
const workspaceId = '11111111-1111-4111-8111-111111111111'
const foreignWorkspaceId = '22222222-2222-4222-8222-222222222222'
const buyer = { id: 'billing-buyer', name: 'Buyer', email: 'buyer@example.invalid' }
const otherAdmin = { id: 'other-billing-admin', name: 'Second admin', email: 'second@example.invalid' }
const priceId = 'price_public_buyer_fixture'
const checkoutUrl = 'https://checkout.stripe.com/c/pay/fixture'
const productId = 'prod_public_buyer_fixture'
const config = stripeConfig({
  MIKKA_EDITION: 'cloud', STRIPE_SECRET_KEY: 'sk_test_buyer_fixture',
  STRIPE_WEBHOOK_SECRET: 'whsec_buyer_fixture', STRIPE_POINTS_PRODUCT_ID: productId,
})
const templates = ['/api/billing/catalog', '/api/workspaces/[workspaceId]/billing/top-up']
const capableRoutes = routes.filter(route => templates.includes(route.template))
const app = createApiHandler(capableRoutes)

let listedPriceId = priceId
let currentRole: 'admin' | 'member' = 'admin'
let pendingOnce = false
let configuredBuyer = true
let freshBuyer = buyer
let starterCalls = 0
let stripeReads = 0
const freshReads: Array<boolean | undefined> = []
const accepted: unknown[] = []
const lookedUp: unknown[] = []
const downstream = () => ({ starterCalls, stripeReads, lookups: lookedUp.length })

const stripeFixture: typeof fetch = async (input, init) => {
  stripeReads++
  assert.equal(new URL(String(input)).pathname, '/v1/prices')
  assert.equal(init?.method ?? 'GET', 'GET')
  return Response.json({ object: 'list', has_more: false, data: [{
    id: listedPriceId, object: 'price', active: true, livemode: false, type: 'one_time', recurring: null,
    currency: 'usd', billing_scheme: 'per_unit', unit_amount: 735, unit_amount_decimal: '735',
    custom_unit_amount: null, tax_behavior: 'unspecified', currency_options: null, tiers_mode: null, transform_quantity: null,
    product: { id: productId, object: 'product', active: true, livemode: false, tax_code: 'txcd_10105002' },
  }] })
}

before(async () => {
  assert.ok(config)
  assert.equal(capableRoutes.length, 2)
  mock.module('@/lib/api-auth', { namedExports: {
    apiWorkspaceAllowed: () => true,
    auth: { api: { getSession: async ({ query }: { query?: { disableCookieCache?: boolean } }) => {
      freshReads.push(query?.disableCookieCache)
      const user = query?.disableCookieCache ? freshBuyer : buyer
      const id = `session-${user.id}`
      const authenticated = Object.defineProperty({ ...user }, enterprisePrincipal, { value: { kind: 'session', sessionId: id } })
      return configuredBuyer ? { user: authenticated, session: { id } } : null
    } } },
  } })
  mock.module('@/lib/workspace-access', { namedExports: {
    WorkspaceError,
    loadWorkspaceContext: async (requested: string, user = buyer) => {
      if (requested !== workspaceId) throw new WorkspaceError('workspaceAccessDenied')
      const workspace = { id: workspaceId, kind: 'team', name: 'Workspace' }
      return { workspace, choices: [workspace], role: currentRole, currentUserId: user.id,
        currentUser: { email: user.email, name: user.name, image: null } }
    },
  } })
  mock.module('@/lib/billing/catalog', { namedExports: {
    resolveBillingCatalog: async (options: { includeTopUpPrices?: boolean }) => {
      const { topUpPrices, topUpAmountsUsd } = projectStripeTopUpCatalog(await resolveStripeTopUpPrices(config, stripeFixture))
      return {
        currency: 'usd', configured: true, plans: [], machineSkus: [], activeOffer: null,
        creditConversion: { ...DEFAULT_CREDIT_CONVERSION, topUpAmountsUsd },
        ...(options.includeTopUpPrices ? { topUpPrices } : {}), fetchedAt: '2026-12-22T12:00:00.000Z',
      }
    },
  } })
  mock.module('@/lib/billing/native-points-checkout', { namedExports: {
    startNativePointsCheckout: async (actor: string, scope: string, selection: { requestId: string; priceId: string },
      options: { resolvePrice: typeof resolveStripeTopUpPrice }) => {
      starterCalls++
      assert.equal(options.resolvePrice, resolveStripeTopUpPrice)
      const verified = await options.resolvePrice(config, selection.priceId, stripeFixture)
      if (!verified) throw new WorkspaceError('billingPolicyChanged')
      accepted.push({ actor, scope, selection, verified })
      if (pendingOnce) {
        pendingOnce = false
        throw new WorkspaceError('billingCheckoutPending', { cause: new Error('private_fixture_detail') })
      }
      return { url: checkoutUrl }
    },
    readNativePointsCheckoutStatus: async (actor: string, scope: string, lookup: { requestId: string; expectedActorId: string },
      options: { principal: EnterprisePrincipal }) => {
      assert.deepEqual(options.principal, { kind: 'session', sessionId: `session-${actor}` })
      lookedUp.push({ actor, scope, lookup })
      return actor === buyer.id && lookup.requestId === selection.requestId
        ? { state: 'open', url: checkoutUrl }
        : { state: 'not_found' }
    },
  } })
  assert.equal(typeof (await capableRoutes.find(route => route.methods.includes('POST'))?.load())?.POST, 'function')
})

function dispatch(path: string, init?: RequestInit) {
  return app.fetch(new Request(new URL(withBasePath(path, '/mikka'), origin), init))
}

const fromBrowser: typeof fetch = async (input, init) => {
  const headers = new Headers(init?.headers)
  headers.set('origin', origin)
  headers.set('cookie', 'billing-buyer=fixture')
  if (init?.method === 'POST') {
    assert.equal(init.credentials, 'same-origin')
    assert.equal(init.cache, 'no-store')
    assert.equal(init.redirect, 'error')
    assert.equal(headers.has('x-mikka-expected-owner'), false, 'buy consent travels in JSON, not an optional proxy header')
  }
  return dispatch(String(input), { ...init, headers })
}

const routePath = (scope = workspaceId) => `/api/workspaces/${scope}/billing/top-up`
const selection = { requestId: '33333333-3333-4333-8333-333333333333', priceId }
const buyRequest = { ...selection, expectedActorId: buyer.id }
const absentRequestId = '44444444-4444-4444-8444-444444444444'
const validHeaders = { origin, cookie: 'billing-buyer=fixture', 'content-type': 'application/json' }
const post = (payload: unknown, headers: HeadersInit = validHeaders, scope = workspaceId) =>
  dispatch(routePath(scope), { method: 'POST', headers, body: JSON.stringify(payload) })
const statusPath = (requestId: string) => `${routePath()}?requestId=${encodeURIComponent(requestId)}`
const status = (requestId: string) => dispatch(statusPath(requestId), { method: 'GET', headers: validHeaders })

test('authenticated buyer selects the exact advertised Price and retries the same purchase after a pending response', async () => {
  accepted.length = 0
  freshReads.length = 0
  const catalog = await fetchBillingCatalog(workspaceId, fromBrowser)
  const [offer] = catalog.topUpPrices ?? []
  assert.deepEqual(offer, { priceId, amountCents: 735, currency: 'usd' })
  assert.deepEqual(catalog.creditConversion.topUpAmountsUsd, [7.35])
  const attempt = createBillingTopUpCheckoutAttempt(workspaceId, offer)
  assert.ok(Object.isFrozen(attempt))
  pendingOnce = true
  await assert.rejects(startBillingTopUpCheckout(attempt, buyer.id, fromBrowser),
    (error: unknown) => error instanceof BillingManagementError && error.code === 'billingCheckoutPending' && error.status === 409)
  assert.equal(accepted.length, 1, 'unknown result never automatically submits again')
  assert.deepEqual(await startBillingTopUpCheckout(attempt, buyer.id, fromBrowser), { url: checkoutUrl })
  const expected = { actor: buyer.id, scope: workspaceId,
    selection: { requestId: attempt.requestId, priceId }, verified: { ...offer, productId, livemode: false } }
  assert.deepEqual(accepted, [expected, expected])
  assert.deepEqual(freshReads, [undefined, true, true], 'browse may read cached auth; money actions always recheck')
  assert.notEqual(createBillingTopUpCheckoutAttempt(workspaceId, offer).requestId, attempt.requestId)
})

test('a lost response retains the attempt for explicit retry; a new offer never substitutes for a stale Price', async () => {
  const [offer] = (await fetchBillingCatalog(workspaceId, fromBrowser)).topUpPrices ?? []
  const attempt = createBillingTopUpCheckoutAttempt(workspaceId, offer)
  let attempts = 0
  const dropped: typeof fetch = async () => { attempts++; throw new TypeError('fixture transport lost') }
  await assert.rejects(startBillingTopUpCheckout(attempt, buyer.id, dropped),
    (error: unknown) => error instanceof BillingManagementError && error.code === 'billingCheckoutPending' && error.status === 0)
  assert.equal(attempts, 1)
  const before = accepted.length
  listedPriceId = 'price_same_cents_not_selected'
  try {
    await assert.rejects(startBillingTopUpCheckout(attempt, buyer.id, fromBrowser),
      (error: unknown) => error instanceof BillingManagementError && error.code === 'billingPolicyChanged' && error.status === 409)
    assert.equal(accepted.length, before)
  } finally {
    listedPriceId = priceId
  }
})

test('POST refuses wrong origins, missing/revoked human auth, PATs, foreign workspaces and non-admins before starting Checkout', async () => {
  const before = accepted.length
  const crossOrigin = await post(buyRequest, { ...validHeaders, origin: 'https://other.example' })
  assert.equal(crossOrigin.status, 403)
  assert.equal((await post(buyRequest, { cookie: 'billing-buyer=fixture', 'content-type': 'application/json' })).status, 403)
  assert.equal((await post(buyRequest, { origin, 'content-type': 'application/json' })).status, 401)
  assert.equal((await post(buyRequest, { ...validHeaders, authorization: 'Bearer mkp_fixture' })).status, 403)
  assert.equal((await post(buyRequest, validHeaders, foreignWorkspaceId)).status, 403)
  configuredBuyer = false
  try { assert.equal((await post(buyRequest)).status, 401) }
  finally { configuredBuyer = true }
  currentRole = 'member'
  try { assert.equal((await post(buyRequest)).status, 403) }
  finally { currentRole = 'admin' }
  assert.equal(accepted.length, before)
})

test('POST rejects an amount, extra price authority, malformed identifiers, and non-JSON without calling Checkout', async () => {
  const before = accepted.length
  for (const payload of [{ amount: 7.35 }, { ...buyRequest, amount: 7.35 }, { ...buyRequest, customerId: 'cus_fixture' },
    { ...buyRequest, requestId: 'not-an-attempt' }, { ...buyRequest, priceId: 'invalid' }]) {
    const response = await post(payload)
    assert.equal(response.status, 400)
    assert.equal(response.headers.get('cache-control'), 'private, no-store')
    assert.deepEqual(await response.json(), { error: 'validationGeneric' })
  }
  assert.equal((await post(buyRequest, { ...validHeaders, 'content-type': 'text/plain' })).status, 400)
  assert.equal((await dispatch(routePath(), { method: 'PUT', headers: validHeaders })).status, 405)
  assert.equal(accepted.length, before)
})

test('a failed or untrusted response cannot start a new attempt or open an unverified payment URL', async () => {
  const attempt = createBillingTopUpCheckoutAttempt(workspaceId, { priceId, amountCents: 735, currency: 'usd' })
  const sent: unknown[] = []
  for (const response of [Response.json({ error: 'generic' }, { status: 500 }),
    Response.json({ url: 'not a URL' }), Response.json({ url: 'https://other.example/not-checkout' })]) {
    await assert.rejects(startBillingTopUpCheckout(attempt, buyer.id, async (_input, init) => {
      sent.push(JSON.parse(String(init?.body)))
      return response
    }), (error: unknown) => error instanceof BillingManagementError && error.code === 'billingCheckoutPending')
  }
  assert.deepEqual(sent, Array(3).fill({ requestId: attempt.requestId, priceId, expectedActorId: buyer.id }))
})

test('admission: an attempt for the cached buyer cannot start Checkout under a freshly signed-in second admin', async () => {
  const before = downstream()
  const reads = freshReads.length
  freshBuyer = otherAdmin
  try {
    const response = await post(buyRequest)
    assert.equal(response.status, 403)
    assert.equal(response.headers.get('cache-control'), 'private, no-store')
    assert.deepEqual(await response.json(), { error: 'workspaceAccessDenied' })
    assert.deepEqual(freshReads.slice(reads), [true], 'the current buyer is resolved from the fresh session')
    assert.deepEqual(downstream(), before, 'no starter or Stripe request is allowed with crossed buyer identity')
  } finally {
    freshBuyer = buyer
  }
})

test('admission: a missing or malformed JSON buyer is refused, even if a header claims the buyer', async () => {
  const before = downstream()
  for (const payload of [selection, { ...buyRequest, expectedActorId: '' }, { ...buyRequest, expectedActorId: 42 }]) {
    const response = await post(payload, { ...validHeaders, 'x-mikka-expected-owner': buyer.id })
    assert.equal(response.status, 400)
    assert.equal(response.headers.get('cache-control'), 'private, no-store')
    assert.deepEqual(await response.json(), { error: 'validationGeneric' })
  }
  assert.deepEqual(downstream(), before)
})

test('status ingress: lookup is GET only, accepts one requestId, and cannot start Checkout or read the sale catalog', async () => {
  const before = downstream()
  const reads = freshReads.length
  const response = await status(selection.requestId)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  assert.deepEqual(await response.json(), { state: 'open', url: checkoutUrl })

  const { readBillingTopUpCheckoutStatus } = await import('@/lib/billing/top-up-checkout-client')
  const attempt = { workspaceId, ...selection }
  const verified = await readBillingTopUpCheckoutStatus(attempt, (input, init) => {
    const url = new URL(String(input), origin)
    assert.equal(url.pathname, withBasePath(routePath()))
    assert.deepEqual([...url.searchParams], [['requestId', selection.requestId]])
    assert.equal(init?.method, 'GET')
    assert.equal(init?.body, undefined)
    assert.equal(new Headers(init?.headers).has('x-mikka-expected-owner'), false)
    return fromBrowser(input, init)
  })
  assert.deepEqual(verified, { state: 'open', url: checkoutUrl })

  for (const path of [routePath(), statusPath('not-an-id'), `${statusPath(selection.requestId)}&requestId=${absentRequestId}`,
    `${statusPath(selection.requestId)}&priceId=${priceId}`, `${statusPath(selection.requestId)}&expectedActorId=${buyer.id}`]) {
    const invalid = await dispatch(path, { method: 'GET', headers: validHeaders })
    assert.equal(invalid.status, 400)
    assert.deepEqual(await invalid.json(), { error: 'validationGeneric' })
  }
  assert.equal((await dispatch(statusPath(selection.requestId), { method: 'PUT', headers: validHeaders })).status, 405)
  assert.equal((await dispatch(statusPath(selection.requestId), { method: 'POST', headers: validHeaders })).status, 400)
  assert.deepEqual(freshReads.slice(reads, reads + 2), [true, true])
  assert.deepEqual(lookedUp.slice(before.lookups), Array(2).fill({
    actor: buyer.id, scope: workspaceId, lookup: { requestId: selection.requestId, expectedActorId: buyer.id },
  }))
  assert.deepEqual(downstream(), { ...before, lookups: before.lookups + 2 })
})

test('status ingress: another valid admin cannot distinguish a different buyer receipt from a missing one', async () => {
  const before = downstream()
  const reads = freshReads.length
  freshBuyer = otherAdmin
  try {
    const results = []
    for (const requestId of [selection.requestId, absentRequestId]) {
      const response = await status(requestId)
      results.push({ status: response.status, cache: response.headers.get('cache-control'), body: await response.json() })
    }
    assert.deepEqual(results, Array(2).fill({ status: 200, cache: 'private, no-store', body: { state: 'not_found' } }))
    assert.deepEqual(freshReads.slice(reads), [true, true])
    assert.deepEqual(lookedUp.slice(before.lookups), [selection.requestId, absentRequestId].map(requestId => ({
      actor: otherAdmin.id, scope: workspaceId, lookup: { requestId, expectedActorId: otherAdmin.id },
    })))
    assert.deepEqual(downstream(), { ...before, lookups: before.lookups + 2 })
  } finally {
    freshBuyer = buyer
  }
})

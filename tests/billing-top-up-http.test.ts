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
import { WorkspaceError } from '@/lib/workspace-error'

const origin = 'https://mikka.example'
const workspaceId = '11111111-1111-4111-8111-111111111111'
const foreignWorkspaceId = '22222222-2222-4222-8222-222222222222'
const buyer = { id: 'billing-buyer', name: 'Buyer', email: 'buyer@example.invalid' }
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
const freshReads: Array<boolean | undefined> = []
const accepted: unknown[] = []

const stripeFixture: typeof fetch = async (input, init) => {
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
      return configuredBuyer ? { user: buyer, session: { id: 'session-buyer' } } : null
    } } },
  } })
  mock.module('@/lib/workspace-access', { namedExports: {
    WorkspaceError,
    loadWorkspaceContext: async (requested: string) => {
      if (requested !== workspaceId) throw new WorkspaceError('workspaceAccessDenied')
      const workspace = { id: workspaceId, kind: 'team', name: 'Workspace' }
      return { workspace, choices: [workspace], role: currentRole, currentUserId: buyer.id,
        currentUser: { email: buyer.email, name: buyer.name, image: null } }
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
  }
  return dispatch(String(input), { ...init, headers })
}

const routePath = (scope = workspaceId) => `/api/workspaces/${scope}/billing/top-up`
const selection = { requestId: '33333333-3333-4333-8333-333333333333', priceId }
const validHeaders = { origin, cookie: 'billing-buyer=fixture', 'content-type': 'application/json' }
const post = (payload: unknown, headers: HeadersInit = validHeaders, scope = workspaceId) =>
  dispatch(routePath(scope), { method: 'POST', headers, body: JSON.stringify(payload) })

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
  await assert.rejects(startBillingTopUpCheckout(attempt, fromBrowser),
    (error: unknown) => error instanceof BillingManagementError && error.code === 'billingCheckoutPending' && error.status === 409)
  assert.equal(accepted.length, 1, 'unknown result never automatically submits again')
  assert.deepEqual(await startBillingTopUpCheckout(attempt, fromBrowser), { url: checkoutUrl })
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
  await assert.rejects(startBillingTopUpCheckout(attempt, dropped),
    (error: unknown) => error instanceof BillingManagementError && error.code === 'billingCheckoutPending' && error.status === 0)
  assert.equal(attempts, 1)
  const before = accepted.length
  listedPriceId = 'price_same_cents_not_selected'
  try {
    await assert.rejects(startBillingTopUpCheckout(attempt, fromBrowser),
      (error: unknown) => error instanceof BillingManagementError && error.code === 'billingPolicyChanged' && error.status === 409)
    assert.equal(accepted.length, before)
  } finally {
    listedPriceId = priceId
  }
})

test('POST refuses wrong origins, missing/revoked human auth, PATs, foreign workspaces and non-admins before starting Checkout', async () => {
  const before = accepted.length
  const crossOrigin = await post(selection, { ...validHeaders, origin: 'https://other.example' })
  assert.equal(crossOrigin.status, 403)
  assert.equal((await post(selection, { cookie: 'billing-buyer=fixture', 'content-type': 'application/json' })).status, 403)
  assert.equal((await post(selection, { origin, 'content-type': 'application/json' })).status, 401)
  assert.equal((await post(selection, { ...validHeaders, authorization: 'Bearer mkp_fixture' })).status, 403)
  assert.equal((await post(selection, validHeaders, foreignWorkspaceId)).status, 403)
  configuredBuyer = false
  try { assert.equal((await post(selection)).status, 401) }
  finally { configuredBuyer = true }
  currentRole = 'member'
  try { assert.equal((await post(selection)).status, 403) }
  finally { currentRole = 'admin' }
  assert.equal(accepted.length, before)
})

test('POST rejects an amount, extra price authority, malformed identifiers, and non-JSON without calling Checkout', async () => {
  const before = accepted.length
  for (const payload of [{ amount: 7.35 }, { ...selection, amount: 7.35 }, { ...selection, customerId: 'cus_fixture' },
    { ...selection, requestId: 'not-an-attempt' }, { ...selection, priceId: 'invalid' }]) {
    const response = await post(payload)
    assert.equal(response.status, 400)
    assert.equal(response.headers.get('cache-control'), 'private, no-store')
    assert.deepEqual(await response.json(), { error: 'validationGeneric' })
  }
  assert.equal((await post(selection, { ...validHeaders, 'content-type': 'text/plain' })).status, 400)
  assert.equal((await dispatch(routePath(), { headers: validHeaders })).status, 405)
  assert.equal(accepted.length, before)
})

test('a failed or untrusted response cannot start a new attempt or open an unverified payment URL', async () => {
  const attempt = createBillingTopUpCheckoutAttempt(workspaceId, { priceId, amountCents: 735, currency: 'usd' })
  const sent: unknown[] = []
  for (const response of [Response.json({ error: 'generic' }, { status: 500 }),
    Response.json({ url: 'not a URL' }), Response.json({ url: 'https://other.example/not-checkout' })]) {
    await assert.rejects(startBillingTopUpCheckout(attempt, async (_input, init) => {
      sent.push(JSON.parse(String(init?.body)))
      return response
    }), (error: unknown) => error instanceof BillingManagementError && error.code === 'billingCheckoutPending')
  }
  assert.deepEqual(sent, Array(3).fill({ requestId: attempt.requestId, priceId }))
})

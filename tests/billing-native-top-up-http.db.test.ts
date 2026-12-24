import assert from 'node:assert/strict'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { basePath } from '@mikka/protocol/app-paths'
import { Pool } from 'pg'
import { disposableDatabase } from './helpers/e2e-target.mjs'
import { dbUrl, seedUser, seedWorkspace } from './support/workspace-admin-db'

if (dbUrl && !disposableDatabase()) throw new Error('Native top-up HTTP requires an isolated fixture database')

const amountCents = 829, taxCents = 66, totalCents = 895
const stripeId = (prefix: string) => `${prefix}_${randomUUID().replaceAll('-', '')}`

async function reachBoundary(operation: Promise<unknown>, after: Promise<void>, failure: string) {
  await Promise.race([after, operation.then(() => assert.fail(failure)),
    delay(5_000, undefined, { ref: false }).then(() => assert.fail(failure))])
}

test('a new buyer’s displayed Stripe Price becomes one credit grant across signed concurrent deliveries', {
  skip: !dbUrl, timeout: 60_000,
}, async t => {
  const origin = 'https://native-topup.example.invalid'
  const webhookSecret = stripeId('whsec'), productId = stripeId('prod'), priceId = stripeId('price')
  const fixtureEnv = {
    MIKKA_EDITION: 'cloud', MIKKA_BASE_PATH: basePath, BETTER_AUTH_URL: origin, BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
    STRIPE_SECRET_KEY: 'sk_test_native_topup_http_fixture', STRIPE_WEBHOOK_SECRET: webhookSecret,
    STRIPE_POINTS_PRODUCT_ID: productId,
  }
  const previous = Object.entries(fixtureEnv).map(([key, value]) => {
    const original = process.env[key]
    process.env[key] = value
    return [key, original] as const
  })
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  const observer = new Pool({ connectionString: dbUrl, max: 1 })
  t.after(() => observer.end())
  const buyer = await seedUser(observer, 'native-topup-buyer')
  const otherBuyer = await seedUser(observer, 'native-topup-peer-admin')
  const { id: workspaceId } = await seedWorkspace(observer, buyer, [
    { userId: buyer, role: 'admin' }, { userId: otherBuyer, role: 'admin' },
  ])
  const customerId = stripeId('cus'), sessionId = stripeId('cs_test'), paymentId = stripeId('pi')
  const accountId = stripeId('acct'), completedId = stripeId('evt'), asyncId = stripeId('evt')
  const hostedUrl = `https://checkout.stripe.com/c/pay/${sessionId}`
  const receiptUrl = 'https://pay.stripe.com/receipts/native_topup_fixture'
  const payments = ['checkout.session.completed', 'checkout.session.async_payment_succeeded'] as const
  const price = {
    id: priceId, object: 'price', active: true, livemode: false, type: 'one_time', recurring: null,
    billing_scheme: 'per_unit', currency: 'usd', unit_amount: amountCents, unit_amount_decimal: '829',
    custom_unit_amount: null, tax_behavior: 'exclusive', currency_options: null, tiers_mode: null, transform_quantity: null,
  }
  const checkoutPost = Promise.withResolvers<void>(), returnCheckout = Promise.withResolvers<void>()
  const firstPaidRead = Promise.withResolvers<void>(), returnPaid = Promise.withResolvers<void>()
  let creates = 0, providerReads = 0, paidReads = 0, paid = false, holdFirstPaid = false
  type FixtureSession = { created: number; expires_at: number; metadata: Record<string, string> }
  let session: FixtureSession | undefined
  let expiryFixture: { requestId: string; sessionId: string; expired: boolean; session?: FixtureSession } | undefined
  type PaidRecoveryFixture = { requestId: string; sessionId: string; paymentId: string; session?: FixtureSession; creates: number; reads: number }
  let paidRecovery: PaidRecoveryFixture | undefined

  // No network fallback: the real Stripe adapter talks only to this synthetic
  // provider. All generated HTTP handlers and both production DB pools are real.
  t.mock.method(globalThis, 'fetch', (async (input, init) => {
    const url = new URL(String(input)), method = init?.method ?? 'GET'
    assert.equal(url.origin, 'https://api.stripe.com')
    providerReads++
    if (method === 'GET' && url.pathname === '/v1/prices') {
      return Response.json({ object: 'list', has_more: false, data: [{
        ...price, product: { id: productId, object: 'product', active: true, livemode: false, tax_code: 'txcd_10105002' },
      }] })
    }
    if (method === 'GET' && url.pathname === '/v1/account') return Response.json({ id: accountId })
    if (method === 'POST' && url.pathname === '/v1/customers') return Response.json({ id: customerId })
    if (method === 'GET' && url.pathname === `/v1/customers/${customerId}`) return Response.json({ id: customerId, livemode: false })
    if (method === 'POST' && url.pathname === '/v1/checkout/sessions') {
      const form = new URLSearchParams(String(init?.body))
      assert.equal(form.get('line_items[0][price]'), priceId)
      assert.equal(form.get('line_items[0][quantity]'), '1')
      assert.equal(form.has('line_items[0][price_data][unit_amount]'), false)
      const metadata = Object.fromEntries([...form].flatMap(([key, value]) => {
        const name = /^metadata\[([^\]]+)\]$/.exec(key)?.[1]
        return name ? [[name, value] as const] : []
      }))
      const created = { metadata, created: Math.floor(Date.now() / 1000), expires_at: Number(form.get('expires_at')) }
      if (paidRecovery && paidRecovery.requestId === metadata.checkoutRequestId) {
        assert.equal(++paidRecovery.creates, 1, 'explicit recovery must not create a replacement Checkout')
        paidRecovery.session = created
        throw new DOMException('The provider accepted Checkout but its response was lost', 'TimeoutError')
      }
      if (expiryFixture && expiryFixture.requestId === metadata.checkoutRequestId) {
        assert.equal(expiryFixture.session, undefined)
        expiryFixture.session = created
        return Response.json({ id: expiryFixture.sessionId })
      }
      assert.equal(++creates, 1, 'a retry must not create a second Checkout')
      session = created
      checkoutPost.resolve()
      await returnCheckout.promise
      throw new DOMException('The provider accepted Checkout but its response was lost', 'TimeoutError')
    }
    assert.equal(method, 'GET')
    assert.ok(session)
    const line = { object: 'item', quantity: 1, currency: 'usd', amount_subtotal: amountCents,
      amount_total: paid ? totalCents : amountCents, amount_tax: paid ? taxCents : 0,
      amount_discount: 0, price: { ...price, product: productId } }
    const lineItems = { object: 'list', has_more: false, data: [line] }
    if (url.pathname === '/v1/checkout/sessions') return Response.json({ object: 'list', has_more: false, data: [
      { id: sessionId, metadata: session.metadata },
      ...(paidRecovery?.session ? [{ id: paidRecovery.sessionId, metadata: paidRecovery.session.metadata }] : []),
    ] })
    if (paidRecovery?.session) {
      const fundedLines = { ...lineItems, data: [{ ...line, amount_total: totalCents, amount_tax: taxCents }] }
      const sessionPath = `/v1/checkout/sessions/${paidRecovery.sessionId}`
      if (url.pathname === `${sessionPath}/line_items`) return Response.json(fundedLines)
      if (url.pathname === sessionPath) {
        paidRecovery.reads++
        return Response.json({ ...paidRecovery.session, id: paidRecovery.sessionId, object: 'checkout.session',
          mode: 'payment', livemode: false, customer: customerId, client_reference_id: workspaceId, currency: 'usd',
          status: 'complete', payment_status: 'paid', url: null, amount_subtotal: amountCents,
          amount_total: totalCents, payment_intent: paidRecovery.paymentId,
          total_details: { amount_tax: taxCents, amount_discount: 0, amount_shipping: 0 },
          ...(url.searchParams.getAll('expand[]').includes('line_items') ? { line_items: fundedLines } : {}) })
      }
    }
    if (expiryFixture?.session && url.pathname === `/v1/checkout/sessions/${expiryFixture.sessionId}/line_items`) {
      return Response.json({ ...lineItems, data: [{ ...line, amount_total: amountCents, amount_tax: 0 }] })
    }
    if (expiryFixture?.session && url.pathname === `/v1/checkout/sessions/${expiryFixture.sessionId}`) {
      return Response.json({ ...expiryFixture.session, id: expiryFixture.sessionId, object: 'checkout.session',
        mode: 'payment', livemode: false, customer: customerId, client_reference_id: workspaceId, currency: 'usd',
        amount_subtotal: amountCents, status: expiryFixture.expired ? 'expired' : 'open',
        payment_status: 'unpaid', url: expiryFixture.expired ? null : `https://checkout.stripe.com/c/pay/${expiryFixture.sessionId}` })
    }
    if (url.pathname === `/v1/checkout/sessions/${sessionId}/line_items`) return Response.json(lineItems)
    if (url.pathname === `/v1/checkout/sessions/${sessionId}`) {
      if (paid && holdFirstPaid && ++paidReads === 1) { firstPaidRead.resolve(); await returnPaid.promise }
      return Response.json({ ...session, id: sessionId, object: 'checkout.session', mode: 'payment', livemode: false,
        customer: customerId, client_reference_id: workspaceId, currency: 'usd', amount_subtotal: amountCents,
        status: paid ? 'complete' : 'open', payment_status: paid ? 'paid' : 'unpaid', url: paid ? null : hostedUrl,
        amount_total: paid ? totalCents : amountCents, payment_intent: paid ? paymentId : null, line_items: lineItems,
        total_details: { amount_tax: paid ? taxCents : 0, amount_discount: 0, amount_shipping: 0 } })
    }
    const payableIds = paidRecovery ? [paymentId, paidRecovery.paymentId] : [paymentId]
    assert.ok(payableIds.some(id => url.pathname === `/v1/payment_intents/${id}`), 'no other provider endpoint may be called')
    return Response.json({ latest_charge: { receipt_url: receiptUrl, balance_transaction: { fee: 61, currency: 'usd' } } })
  }) satisfies typeof fetch)

  const { pool } = await import('../lib/db')
  t.after(() => pool.end())
  const appConnections = new Set<number>()
  pool.on('connect', client => {
    // Use the database’s own identity, not SQL-string matching for a particular
    // locking implementation. This test file owns both application connections.
    void client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid').then(
      ({ rows: [row] }) => appConnections.add(row.pid), () => undefined)
  })
  const { workspacePool } = await import('../lib/workspace-db')
  t.after(() => workspacePool.end())
  const { auth } = await import('../lib/auth')
  const { routes } = await import('../apps/api/generated/routes')
  const { createApiHandler } = await import('../apps/api/src/application')
  const { withBasePath } = await import('../lib/base-path')
  const { fetchBillingCatalog } = await import('../lib/billing/catalog-client')
  const { createBillingTopUpCheckoutAttempt, readBillingTopUpCheckoutStatus, startBillingTopUpCheckout } =
    await import('../lib/billing/top-up-checkout-client')
  const { BillingManagementError } = await import('../lib/billing/management-client')
  const templates = new Set(['/api/auth/[...all]', '/api/billing/catalog', '/api/workspaces/[workspaceId]/billing/top-up', '/api/billing/stripe'])
  const mounted = routes.filter(route => templates.has(route.template))
  assert.equal(mounted.length, templates.size)
  const app = createApiHandler(mounted)
  const dispatch = async (path: string, init: RequestInit) => app.fetch(new Request(new URL(withBasePath(path), origin), init))
  const authContext = await auth.$context
  async function signIn(userId: string): Promise<typeof fetch> {
    const password = randomBytes(24).toString('base64url'), email = `${userId}@example.invalid`
    await authContext.internalAdapter.createAccount({ accountId: userId, providerId: 'credential', userId,
      password: await authContext.password.hash(password) })
    const signedIn = await dispatch('/api/auth/sign-in/email', { method: 'POST', headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }) })
    assert.equal(signedIn.status, 200, 'real sign-in must succeed before testing Checkout')
    const cookie = signedIn.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ')
    assert.ok(cookie.length, 'sign-in must return a browser session')
    return async (input, init) => {
      const headers = new Headers(init?.headers)
      headers.set('cookie', cookie)
      // Browser same-origin GET does not require an Origin header; the
      // Checkout POST still has the existing strict same-origin protection.
      if (init?.method === 'POST') headers.set('origin', origin)
      return dispatch(String(input), { ...init, headers })
    }
  }
  const browser = await signIn(buyer), peerBrowser = await signIn(otherBuyer)
  const signed = (type: typeof payments[number], id: string,
    target: { sessionId: string; session?: FixtureSession } = { sessionId, session }) => {
    assert.ok(target.session)
    const body = JSON.stringify({ id, type, livemode: false,
      data: { object: { object: 'checkout.session', id: target.sessionId, mode: 'payment', metadata: target.session.metadata } } })
    const time = Math.floor(Date.now() / 1000)
    const signature = createHmac('sha256', webhookSecret).update(`${time}.${body}`).digest('hex')
    return dispatch('/api/billing/stripe', { method: 'POST', headers: { 'stripe-signature': `t=${time},v1=${signature}` }, body })
  }
  const grants = async () => (await observer.query(`SELECT "externalId","stripePaymentIntentId",points,"amountCents",currency,
    "stripeFeeCents","receiptUrl",reason,bucket FROM workspace_credit_grants WHERE "workspaceId"=$1`, [workspaceId])).rows
  const eventCount = async (eventIds = [completedId, asyncId]) => (await observer.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM stripe_webhook_events WHERE id=ANY($1::text[])', [eventIds])).rows[0].n
  const receipts = async () => (await observer.query(`SELECT id,"actorId","customerId","priceId","sessionId","closedAt",params
    FROM billing_checkout_requests WHERE "workspaceId"=$1`, [workspaceId])).rows

  assert.deepEqual(await receipts(), [])
  assert.deepEqual(await grants(), [])
  const catalog = await fetchBillingCatalog(workspaceId, browser)
  assert.deepEqual(catalog.topUpPrices, [{ priceId, currency: 'usd', amountCents }])
  const offer = catalog.topUpPrices?.[0]
  assert.ok(offer)
  const attempt = createBillingTopUpCheckoutAttempt(workspaceId, offer)
  const { readNativePointsCheckoutStatus } = await import('../lib/billing/native-points-checkout')
  const statusFetch: typeof fetch = (input, init) => {
    assert.equal(init?.method ?? 'GET', 'GET', 'status must never POST, expire, or create in Stripe')
    return fetch(input, init)
  }
  const status = (requestId = attempt.requestId, caller = buyer, expectedActorId = buyer, clock?: () => number) =>
    readNativePointsCheckoutStatus(caller, workspaceId, { requestId, expectedActorId }, { fetchImpl: statusFetch, clock })
  const beforeMissing = providerReads
  assert.deepEqual(await readBillingTopUpCheckoutStatus(attempt, browser), { state: 'not_found' })
  await assert.rejects(startBillingTopUpCheckout(attempt, otherBuyer, browser), (error: unknown) =>
    error instanceof BillingManagementError && error.code === 'workspaceAccessDenied' && error.status === 403)
  assert.equal(providerReads, beforeMissing, 'missing intent and stale expected buyer must not contact Stripe')
  assert.deepEqual(await receipts(), [])
  assert.equal((await observer.query('SELECT 1 FROM workspace_billing WHERE "workspaceId"=$1', [workspaceId])).rowCount, 0)
  const checkout = startBillingTopUpCheckout(attempt, buyer, browser)
  try {
    await reachBoundary(checkout, checkoutPost.promise, 'Checkout did not reach Stripe')
    const [opened] = await receipts() // separate connection must see the committed intent before Stripe responds
    assert.ok(opened)
    assert.deepEqual([opened.id, opened.actorId, opened.customerId, opened.priceId, opened.sessionId],
      [attempt.requestId, buyer, customerId, priceId, null])
    const beforeOwner = providerReads
    assert.deepEqual(await status(attempt.requestId, buyer, otherBuyer), { state: 'not_found' }, 'reject stale expected actor')
    assert.equal(providerReads, beforeOwner)
    paid = true
    assert.equal((await signed(payments[0], completedId)).status, 500, 'unbound payment must be retried')
    assert.equal(await eventCount(), 0, 'early delivery must not consume the Stripe event')
    assert.deepEqual(await grants(), [])
  } finally { returnCheckout.resolve(); await Promise.allSettled([checkout]) }
  await assert.rejects(checkout, (error: unknown) =>
    error instanceof BillingManagementError && error.code === 'billingCheckoutPending')
  const unboundComplete = await receipts()
  assert.deepEqual(unboundComplete.map(row => [row.id, row.sessionId, row.closedAt]), [[attempt.requestId, null, null]])
  const beforeUnboundComplete = providerReads
  assert.deepEqual(await readBillingTopUpCheckoutStatus(attempt, browser),
    { state: 'unknown' }, 'canonical completed Checkout is unknown until the original attempt binds the Session')
  assert.ok(providerReads > beforeUnboundComplete)
  assert.deepEqual(await receipts(), unboundComplete, 'status never binds or closes the unbound intent')
  assert.equal(await eventCount(), 0)
  assert.deepEqual(await grants(), [])
  paid = false
  const beforeOwner = providerReads
  assert.deepEqual(await readBillingTopUpCheckoutStatus(attempt, peerBrowser),
    { state: 'not_found' }, 'other Workspace admin cannot resume this intent')
  assert.equal(providerReads, beforeOwner, 'workspace admin status is not receipt-actor authority')
  assert.deepEqual(await readBillingTopUpCheckoutStatus(attempt, browser),
    { state: 'unknown' }, 'discovering the remote Session does not publish an unbound URL')
  assert.ok(providerReads > beforeOwner, 'positive-only provider lookup used the already admitted request')
  assert.equal((await receipts())[0].sessionId, null, 'status must not bind the remote Session')
  assert.deepEqual(await startBillingTopUpCheckout(attempt, buyer, browser), { url: hostedUrl })
  assert.equal(creates, 1)
  const pending = await receipts()
  assert.deepEqual(pending.map(row => [row.id, row.sessionId, row.closedAt]), [[attempt.requestId, sessionId, null]])

  assert.deepEqual(await readBillingTopUpCheckoutStatus(attempt, browser), { state: 'open', url: hostedUrl })
  assert.deepEqual(await status(attempt.requestId, buyer, buyer, () => Date.now() + 3 * 60 * 60 * 1000),
    { state: 'unknown' }, 'local time is never proof of Stripe expiry')
  paid = true
  assert.deepEqual(await readBillingTopUpCheckoutStatus(attempt, browser),
    { state: 'processing' }, 'Stripe paid alone does not prove committed credit')
  assert.deepEqual(await grants(), [])
  holdFirstPaid = true
  const first = signed(payments[0], completedId)
  let concurrent: Promise<Response> | undefined
  try {
    await reachBoundary(first, firstPaidRead.promise, 'first paid event did not reach the real settlement writer')
    assert.deepEqual(await grants(), [], 'no grant before the authoritative paid receipt is read')
    concurrent = signed(payments[1], asyncId)
    const deadline = Date.now() + 4_000
    let overlapped = false
    while (Date.now() < deadline && !overlapped) {
      const { rows: [{ waiting }] } = await observer.query<{ waiting: boolean }>(
        'SELECT EXISTS (SELECT 1 FROM unnest($1::int[]) AS w(pid) WHERE pg_blocking_pids(w.pid) && $1::int[]) AS waiting',
        [[...appConnections]],
      )
      // Equally valid with pessimistic serialization or both verified workers
      // reaching Stripe: prove overlap without requiring a specified SQL lock.
      overlapped = waiting || paidReads > 1
      if (!overlapped) await delay(20)
    }
    assert.ok(overlapped, 'second signed delivery must overlap the first database transaction')
  } finally { returnPaid.resolve(); await Promise.allSettled([first, concurrent]) }
  assert.ok(concurrent)
  assert.deepEqual((await Promise.all([first, concurrent])).map(response => response.status), [200, 200])
  const reads = providerReads
  assert.equal((await signed(payments[0], completedId)).status, 200)
  assert.equal(providerReads, reads, 'same-event replay must not re-contact Stripe')
  assert.equal(await eventCount(), 2)
  assert.deepEqual(await grants(), [{ externalId: sessionId, stripePaymentIntentId: paymentId, points: 829, amountCents: 895,
    currency: 'usd', stripeFeeCents: 61, receiptUrl, reason: 'purchase', bucket: 'purchased' }])
  const settled = await receipts()
  assert.equal(settled.length, 1)
  assert.equal(settled[0].id, attempt.requestId)
  assert.equal(settled[0].sessionId, sessionId)
  assert.ok(settled[0].closedAt instanceof Date)
  assert.deepEqual(settled[0].params, pending[0].params, 'settlement must not rewrite the buyer’s agreed terms')
  const beforeSettledStatus = providerReads
  assert.deepEqual(await readBillingTopUpCheckoutStatus(attempt, browser), { state: 'credited' })
  assert.equal(providerReads, beforeSettledStatus, 'committed original credit does not depend on Stripe availability')
  assert.equal(creates, 1)

  const expiredAttempt = createBillingTopUpCheckoutAttempt(workspaceId, offer)
  expiryFixture = { requestId: expiredAttempt.requestId, sessionId: stripeId('cs_test'), expired: false }
  const extraUrl = `https://checkout.stripe.com/c/pay/${expiryFixture.sessionId}`
  assert.deepEqual(await startBillingTopUpCheckout(expiredAttempt, buyer, browser), { url: extraUrl })
  assert.deepEqual(await readBillingTopUpCheckoutStatus(expiredAttempt, browser), { state: 'open', url: extraUrl })
  expiryFixture.expired = true
  const beforeExpired = await receipts()
  assert.deepEqual(await readBillingTopUpCheckoutStatus(expiredAttempt, browser), { state: 'expired' })
  assert.deepEqual(await receipts(), beforeExpired, 'confirmed expiry is a read, not a Checkout mutation')
  assert.equal((await grants()).length, 1, 'expired second intent cannot credit or alter the settled purchase')

  await t.test('original Checkout remains paid across lost response, explicit bind, and exactly-once settlement', async () => {
    const original = createBillingTopUpCheckoutAttempt(workspaceId, offer)
    const recovery: PaidRecoveryFixture = { requestId: original.requestId, sessionId: stripeId('cs_test'),
      paymentId: stripeId('pi'), creates: 0, reads: 0 }
    paidRecovery = recovery
    const eventId = stripeId('evt')
    const deliver = () => signed(payments[0], eventId, recovery)
    const localOrder = async () => {
      const rows = (await receipts()).filter(row => row.id === original.requestId)
      assert.equal(rows.length, 1)
      return rows[0]
    }
    const pendingError = (error: unknown) => error instanceof BillingManagementError
      && error.code === 'billingCheckoutPending' && error.status === 409
    const previousGrants = await grants()
    await assert.rejects(startBillingTopUpCheckout(original, buyer, browser), pendingError)
    assert.ok(recovery.session)
    const unbound = await localOrder()
    assert.deepEqual([unbound.actorId, unbound.customerId, unbound.priceId, unbound.sessionId, unbound.closedAt],
      [buyer, customerId, priceId, null, null])
    assert.equal((await deliver()).status, 500, 'still-unbound payment must be retried')
    assert.equal(await eventCount([eventId]), 0)

    const beforeLookup = recovery.reads
    assert.deepEqual(await readBillingTopUpCheckoutStatus(original, browser), { state: 'unknown' })
    assert.ok(recovery.reads > beforeLookup, 'recovery found the same provider Session already complete and paid')
    assert.deepEqual(await localOrder(), unbound, 'read did not bind or close the original order')
    assert.deepEqual(await grants(), previousGrants)
    assert.equal(await eventCount([eventId]), 0)

    await assert.rejects(startBillingTopUpCheckout(original, buyer, browser), pendingError)
    const bound = await localOrder()
    assert.equal(recovery.creates, 1, 'retry does not POST another Stripe Checkout')
    assert.deepEqual(bound, { ...unbound, sessionId: recovery.sessionId }, 'retry binds only the original paid Session')
    const beforeProcessing = recovery.reads
    assert.deepEqual(await readBillingTopUpCheckoutStatus(original, browser), { state: 'processing' })
    assert.ok(recovery.reads > beforeProcessing)
    assert.deepEqual(await localOrder(), bound)
    assert.deepEqual(await grants(), previousGrants, 'neither the retry nor the read grants credit')

    assert.equal((await deliver()).status, 200, 'the same previously unconsumed event now settles this binding')
    const afterDelivery = providerReads
    assert.equal((await deliver()).status, 200)
    assert.equal(providerReads, afterDelivery, 'duplicate replay does not re-contact Stripe')
    assert.equal(await eventCount([eventId]), 1)
    const finalGrants = await grants()
    assert.equal(finalGrants.length, previousGrants.length + 1)
    assert.deepEqual(finalGrants.filter(row => row.externalId === recovery.sessionId), [{
      externalId: recovery.sessionId, stripePaymentIntentId: recovery.paymentId, points: amountCents, amountCents: totalCents,
      currency: 'usd', stripeFeeCents: 61, receiptUrl, reason: 'purchase', bucket: 'purchased',
    }])
    const closed = await localOrder()
    assert.ok(closed.closedAt instanceof Date)
    assert.deepEqual(closed, { ...bound, closedAt: closed.closedAt })
    assert.deepEqual(await readBillingTopUpCheckoutStatus(original, browser), { state: 'credited' })
    assert.equal(providerReads, afterDelivery, 'credited comes from the committed original record')
    assert.equal(recovery.creates, 1)
  })
})

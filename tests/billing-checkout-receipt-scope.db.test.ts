import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mock, test } from 'node:test'
import { getTableColumns } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'
import { billingCheckoutRequests, workspaceBilling } from '../lib/db/schema'
import { resourcePrice } from '../lib/billing/resource-plan'
import type { StripeConfig } from '../lib/billing/stripe'
import { dbUrl } from './support/workspace-admin-db'

test('open top-ups cannot become plan Checkout receipts or block a new plan offer', { skip: !dbUrl }, async t => {
  // Test one connection and both real readers without changing the application's
  // active unique index yet. Temporary shadows let both receipt types coexist.
  const pool = new Pool({ connectionString: dbUrl, max: 1 })
  const db = drizzle(pool)
  const dbMock = mock.module(new URL('../lib/db/index.ts', import.meta.url).href, { namedExports: { pool, db } })
  class WorkspaceError extends Error { constructor(readonly code: string) { super(code) } }
  const accessMock = mock.module(new URL('../lib/workspace-access.ts', import.meta.url).href, { namedExports: { WorkspaceError } })
  t.after(async () => { await pool.end(); dbMock.restore(); accessMock.restore() })

  const describe = (columns: { name: string; getSQLType(): string }[]) =>
    columns.map(column => `"${column.name}" ${column.getSQLType()}`).join(', ')
  await pool.query(`
    CREATE TEMP TABLE workspace_billing (
      ${describe(Object.values(getTableColumns(workspaceBilling)))}, PRIMARY KEY ("workspaceId")
    );
    CREATE TEMP TABLE billing_checkout_requests (
      ${describe(Object.values(getTableColumns(billingCheckoutRequests)))}, PRIMARY KEY (id)
    );
    CREATE TEMP TABLE workspace_credit_grants ("workspaceId" uuid, bucket text, reason text);
    CREATE TEMP TABLE hosted_verifications ("workspaceId" uuid, "customerId" text, fingerprint text);
    CREATE TEMP TABLE hosted_setup_intents ("workspaceId" uuid, "customerId" text);
    CREATE TEMP TABLE hosted_card_claims ("workspaceId" uuid, fingerprint text);
    CREATE TEMP TABLE hosted_usage ("unpaidMicroUsd" bigint, "reservedUnpaid" bigint, state text, "createdAt" timestamptz);
  `)
  const [{ checkWorkspaceOfferEligibility }, { resourcePlanCheckout }] = await Promise.all([
    import('../lib/billing/catalog-offer-eligibility'), import('../lib/billing/plan-checkout'),
  ])

  const ws = randomUUID(), customer = 'cus_reader_fixture', offer = 'fresh_offer_fixture'
  const priceId = 'price_reader_recurring'
  const price = resourcePrice({
    id: priceId, active: true, currency: 'usd', type: 'recurring', billing_scheme: 'per_unit', unit_amount: 2000,
    recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
    metadata: { mikka_billing_model: 'resource_v1', mikka_plan: 'pro', mikka_monthly_points: '2000' },
  }, priceId)
  const config: StripeConfig = { secretKey: 'stripe-fixture-not-a-real-credential', teamPriceId: null, webhookSecret: null }
  const ends = Math.floor(Date.now() / 1000) + 7200
  const put = async (sid: string, params: Record<string, unknown>) => {
    const id = randomUUID()
    await pool.query(`INSERT INTO billing_checkout_requests
      (id,"workspaceId","actorId","customerId","priceId",params,"sessionId","createdAt","expiresAt")
      VALUES ($1,$2,'fixture_actor',$3,$4,$5,$6,now(),$7)`,
    [id, ws, customer, params.mode === 'payment' ? 'price_reader_topup' : priceId, params, sid, new Date(ends * 1000)])
    return id
  }
  await pool.query('INSERT INTO workspace_billing ("workspaceId","stripeCustomerId","billingRevision") VALUES ($1,$2,0)', [ws, customer])
  const payment = await put('cs_reader_payment', { mode: 'payment', metadata: { purpose: 'points_purchase' } })

  const calls: string[] = []
  let requestId: string | undefined
  const fetchFixture: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    assert.equal(url.origin, 'https://api.stripe.com')
    assert.equal(init?.method ?? 'GET', 'GET', 'no Checkout POST is expected')
    calls.push(url.pathname)
    if (url.pathname === '/v1/subscriptions') return Response.json({ data: [], has_more: false })
    assert.equal(url.pathname, '/v1/checkout/sessions/cs_reader_plan')
    assert.ok(requestId)
    return Response.json({
      id: 'cs_reader_plan', mode: 'subscription', status: 'open', customer, subscription: null,
      client_reference_id: ws, expires_at: ends, metadata: { workspaceId: ws, billingModel: 'resource_v1', checkoutRequestId: requestId },
      url: 'https://checkout.stripe.com/c/pay/cs_reader_plan',
    })
  }
  const stop = new Error('fixture reached subscription admission, before a new provider Session')
  const checkout = () => resourcePlanCheckout('fixture_actor', ws, 'https://mikka.example/settings', price, config, fetchFixture, async () => { throw stop })
  const settings = { env: {}, skipOrgScopeCheck: true, matchingOfferId: offer }
  const eligible = async (expected: boolean) => {
    assert.equal(await checkWorkspaceOfferEligibility(ws, { ...settings, queryPool: pool }), expected, 'Catalog pool')
    assert.equal(await db.transaction(tx => checkWorkspaceOfferEligibility(ws, { ...settings, queryTx: tx })), expected, 'Checkout transaction')
  }

  await t.test('offer is still available through pool and transaction', async () => { await eligible(true) })
  await t.test('the top-up is not reused or read from Stripe when choosing a plan', async () => {
    await assert.rejects(checkout(), error => error === stop)
    assert.deepEqual(calls, [])
  })
  await t.test('normal plan resumes its exact Session and matching offer alongside a top-up', async () => {
    calls.length = 0
    requestId = await put('cs_reader_plan', { mode: 'subscription', metadata: { mikka_offer_id: offer } })
    assert.deepEqual(await checkout(), { url: 'https://checkout.stripe.com/c/pay/cs_reader_plan' })
    assert.deepEqual(calls, ['/v1/subscriptions', '/v1/checkout/sessions/cs_reader_plan'])
    await eligible(true)

    // Null-preserving SQL: an older request shape without a mode is not
    // treated as a top-up. No migration or older-subscription rollout is needed.
    await pool.query('UPDATE billing_checkout_requests SET params=\'{}\'::jsonb WHERE id=$1', [requestId])
    await eligible(false)
    calls.length = 0
    assert.deepEqual(await checkout(), { url: 'https://checkout.stripe.com/c/pay/cs_reader_plan' })
    assert.deepEqual(calls, ['/v1/subscriptions', '/v1/checkout/sessions/cs_reader_plan'])
  })
  await t.test('an active subscription still blocks a duplicate start, leaving the top-up unchanged', async () => {
    calls.length = 0
    await pool.query('UPDATE workspace_billing SET status=\'active\' WHERE "workspaceId"=$1', [ws])
    await assert.rejects(checkout(), (e: unknown) => e instanceof WorkspaceError && e.code === 'billingPlanInvalid')
    assert.deepEqual(calls, [])
    const { rows } = await pool.query('SELECT "sessionId","closedAt",params FROM billing_checkout_requests WHERE id=$1', [payment])
    assert.deepEqual(rows, [{ sessionId: 'cs_reader_payment', closedAt: null, params: { mode: 'payment', metadata: { purpose: 'points_purchase' } } }])
  })
})

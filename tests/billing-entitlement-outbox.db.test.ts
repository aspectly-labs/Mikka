// Real PostgreSQL and loopback Stripe HTTP; no live payment or customer data.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import test from 'node:test'
import { dbUrl, seedUser, seedWorkspace } from './support/workspace-admin-db'

test('Stripe entitlement delivery isolates a full failing foreign backlog', { skip: !dbUrl }, async t => {
  const { Pool } = await import('pg')
  const pool = new Pool({ connectionString: dbUrl, max: 3 })
  const { pool: appPool } = await import('../lib/db')
  const { workspacePool } = await import('../lib/workspace-db')
  const { applyStripeEvent } = await import('../lib/billing/service')
  const { drainBillingEntitlements } = await import('../lib/billing/entitlement-outbox')
  t.after(async () => { await Promise.all([pool.end(), appPool.end(), workspacePool.end()]) })
  const owner = await seedUser(pool, 'entitlement-fairness')
  const foreign = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }])
  const id = (prefix: string) => `${prefix}_${randomUUID().replaceAll('-', '')}`
  const price = { id: 'price_fairness', active: true, currency: 'usd', type: 'recurring', billing_scheme: 'per_unit', unit_amount: 2000,
    recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
    metadata: { mikka_billing_model: 'resource_v1', mikka_plan: 'pro', mikka_monthly_points: '1000' } }
  const responses = new Map<string, unknown>([['/v1/prices/price_fairness', price]])
  let providerRequests = 0
  const server = createServer((request, response) => {
    providerRequests++
    const value = responses.get(new URL(request.url!, 'http://127.0.0.1').pathname)
    response.writeHead(value && request.method === 'GET' ? 200 : 404, { 'content-type': 'application/json' })
    response.end(JSON.stringify(value ?? { error: 'unknown_synthetic_route' }))
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve() })
  })
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve())
    server.closeAllConnections()
  }))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const providerOrigin = `http://127.0.0.1:${address.port}`
  const fetchImpl: typeof fetch = (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    assert.equal(url.origin, 'https://api.stripe.com')
    return fetch(`${providerOrigin}${url.pathname}${url.search}`, init)
  }
  const options = { env: { MIKKA_EDITION: 'cloud', STRIPE_SECRET_KEY: 'sk_test_fairness', STRIPE_TEAM_RESOURCE_PRICE_ID: price.id }, fetchImpl }
  const blockWorkspace = async (workspaceId: string) => {
    const trigger = `synthetic_entitlement_${randomUUID().replaceAll('-', '')}`
    await pool.query(`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW."workspaceId"='${workspaceId}'::uuid THEN RAISE EXCEPTION 'synthetic_entitlement_outage'; END IF;
      RETURN NEW; END $$;
      CREATE TRIGGER ${trigger} BEFORE INSERT OR UPDATE ON mikka_workspace_entitlements FOR EACH ROW EXECUTE FUNCTION ${trigger}()`)
    return () => pool.query(`DROP TRIGGER IF EXISTS ${trigger} ON mikka_workspace_entitlements; DROP FUNCTION IF EXISTS ${trigger}()`)
  }
  const foreignPrefix = id('evtforeign')
  await pool.query(`INSERT INTO stripe_webhook_events (id,type)
    SELECT $1||g,'customer.subscription.updated' FROM generate_series(1,100) g`, [foreignPrefix])
  await pool.query(`INSERT INTO billing_entitlement_outbox ("eventId","workspaceId","subscriptionId",plan,"expiresAt",revision,"billingModel")
    SELECT $1||g,$2,$3,'pro',now()+interval '30 days',g,'resource_v1' FROM generate_series(1,100) g`, [foreignPrefix, foreign.id, id('sub')])
  const foreignPending = async () => (await pool.query('SELECT count(*)::int AS n FROM billing_entitlement_outbox WHERE "workspaceId"=$1 AND "deliveredAt" IS NULL', [foreign.id])).rows[0].n
  const releaseForeign = await blockWorkspace(foreign.id)
  const setupSubscription = async () => {
    const workspace = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }])
    // A legitimate later revision must not lose to another account's older receipts.
    await pool.query('INSERT INTO workspace_billing ("workspaceId","billingRevision") VALUES ($1,100)', [workspace.id])
    const subscriptionId = id('sub'), customer = id('cus'), invoiceId = id('in'), paymentId = id('pi')
    const start = Math.floor(Date.now() / 1000) - 86400, end = start + 30 * 86400
    const invoice = { id: invoiceId, customer, subscription: subscriptionId, payment_intent: paymentId, status: 'paid', amount_paid: 2000,
      currency: 'usd', billing_reason: 'subscription_cycle', lines: { has_more: false, data: [{ price: { id: price.id }, quantity: 1, proration: false, period: { start, end } }] } }
    const subscription = { id: subscriptionId, customer, status: 'active', metadata: { workspaceId: workspace.id, billingModel: 'resource_v1' },
      latest_invoice: invoice, items: { data: [{ quantity: 1, current_period_end: end, price: { id: price.id } }] } }
    responses.set(`/v1/subscriptions/${subscriptionId}`, subscription)
    responses.set(`/v1/payment_intents/${paymentId}`, { id: paymentId, amount_received: 2000, currency: 'usd', metadata: {} })
    const event = { id: id('evt'), type: 'customer.subscription.updated', data: { object: subscription } }
    return { workspace, event, subscriptionId, invoiceId }
  }
  const state = async (workspaceId: string, eventId: string) => {
    const entitlement = (await pool.query('SELECT "billingPlan","billingRevision"::int AS revision FROM mikka_workspace_entitlements WHERE "workspaceId"=$1', [workspaceId])).rows[0]
    const receipt = (await pool.query('SELECT "deliveredAt" FROM billing_entitlement_outbox WHERE "eventId"=$1', [eventId])).rows[0]
    const grants = (await pool.query('SELECT count(*)::int AS n,coalesce(sum(points),0)::int AS points FROM workspace_credit_grants WHERE "workspaceId"=$1', [workspaceId])).rows[0]
    const audits = (await pool.query(`SELECT count(*)::int AS n FROM (
      SELECT id FROM workspace_audit_outbox WHERE "workspaceId"=$1 AND payload->>'action'='workspace.entitlements_changed'
      UNION SELECT id FROM workspace_audit_events WHERE "workspaceId"=$1 AND action='workspace.entitlements_changed'
    ) receipts`, [workspaceId])).rows[0].n
    return { entitlement, delivered: Boolean(receipt?.deliveredAt), grants, audits }
  }
  try {
    await t.test('a current subscription crosses the foreign backlog and duplicate deliveries grant once', async () => {
      const own = await setupSubscription()
      const requestsBefore = providerRequests
      assert.equal(await applyStripeEvent(own.event, options), true)
      assert.ok(providerRequests > requestsBefore, 'canonical subscription and payment reads use the real HTTP fixture')
      assert.deepEqual(await state(own.workspace.id, own.event.id), { entitlement: { billingPlan: 'pro', revision: 101 }, delivered: true, grants: { n: 1, points: 1000 }, audits: 1 })
      assert.deepEqual(await Promise.all(Array.from({ length: 3 }, () => applyStripeEvent(own.event, options))), [false, false, false])
      assert.deepEqual(await state(own.workspace.id, own.event.id), { entitlement: { billingPlan: 'pro', revision: 101 }, delivered: true, grants: { n: 1, points: 1000 }, audits: 1 })
      assert.equal(await foreignPending(), 100)
    })

    await t.test('the own delivery failure stays durable and the same event repairs it after recovery', async () => {
      const own = await setupSubscription(), releaseOwn = await blockWorkspace(own.workspace.id)
      try {
        await assert.rejects(applyStripeEvent(own.event, options), (error: Error & { cause?: Error }) =>
          /synthetic_entitlement_outage/.test(`${error.message} ${error.cause?.message ?? ''}`))
        assert.deepEqual(await state(own.workspace.id, own.event.id), { entitlement: undefined, delivered: false, grants: { n: 1, points: 1000 }, audits: 0 })
        const locker = await pool.connect()
        try {
          await locker.query('BEGIN')
          await locker.query('SELECT id FROM mikka_workspaces WHERE id=$1 FOR UPDATE NOWAIT', [own.workspace.id])
          await locker.query('COMMIT')
        } finally { locker.release() }
      } finally { await releaseOwn() }
      assert.deepEqual(await Promise.all(Array.from({ length: 3 }, () => applyStripeEvent(own.event, options))), [false, false, false])
      assert.deepEqual(await state(own.workspace.id, own.event.id), { entitlement: { billingPlan: 'pro', revision: 101 }, delivered: true, grants: { n: 1, points: 1000 }, audits: 1 })
      assert.equal(await foreignPending(), 100)
    })

    await t.test('an older receipt cannot replace a newer entitlement when its event is prioritized', async () => {
      const own = await setupSubscription()
      await applyStripeEvent(own.event, options)
      const oldEvent = id('evtold'), newEvent = id('evtnew')
      await pool.query('INSERT INTO stripe_webhook_events (id,type) VALUES ($1,\'customer.subscription.updated\'),($2,\'customer.subscription.updated\')', [oldEvent, newEvent])
      await pool.query(`INSERT INTO billing_entitlement_outbox ("eventId","workspaceId","subscriptionId",plan,"expiresAt",revision,"billingModel")
        VALUES ($1,$3,$4,'free',NULL,102,'resource_v1'),($2,$3,$4,'pro',now()+interval '30 days',103,'resource_v1')`, [oldEvent, newEvent, own.workspace.id, own.subscriptionId])
      await drainBillingEntitlements([newEvent])
      await drainBillingEntitlements([oldEvent, oldEvent])
      assert.deepEqual((await state(own.workspace.id, newEvent)).entitlement, { billingPlan: 'pro', revision: 103 })
      assert.equal((await state(own.workspace.id, oldEvent)).delivered, true)
      assert.deepEqual((await state(own.workspace.id, own.event.id)).grants, { n: 1, points: 1000 })
      assert.equal(await foreignPending(), 100)
    })
  } finally { await releaseForeign() }

  await t.test('the existing bounded sweep recovers foreign receipts once their workspace is healthy', async () => {
    for (let attempt = 0; attempt < 3 && await foreignPending(); attempt++) {
      try { await (await import('../lib/due-timer')).dueJobs['billing-entitlements'].run() }
      catch (error) { assert.match(String(error), /billing_entitlement_delivery_backlog/) }
    }
    assert.equal(await foreignPending(), 0)
    assert.equal(await (await import('../lib/due-timer')).dueJobs['billing-entitlements'].next(), null, 'an acknowledged outbox lets the timer sleep')
    assert.deepEqual((await pool.query('SELECT "billingPlan","billingRevision"::int AS revision FROM mikka_workspace_entitlements WHERE "workspaceId"=$1', [foreign.id])).rows[0], { billingPlan: 'pro', revision: 100 })
  })

  await t.test('prioritizing the current event keeps the whole delivery batch bounded to 100', async () => {
    const own = await setupSubscription()
    const healthy = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }])
    const prefix = id('evtbounded')
    await pool.query(`INSERT INTO stripe_webhook_events (id,type)
      SELECT $1||g,'customer.subscription.updated' FROM generate_series(1,100) g`, [prefix])
    await pool.query(`INSERT INTO billing_entitlement_outbox ("eventId","workspaceId","subscriptionId",plan,"expiresAt",revision,"billingModel")
      SELECT $1||g,$2,$3,'pro',now()+interval '30 days',g,'resource_v1' FROM generate_series(1,100) g`, [prefix, healthy.id, id('sub')])
    assert.equal(await applyStripeEvent(own.event, options), true)
    assert.equal((await state(own.workspace.id, own.event.id)).delivered, true)
    const pending = async () => (await pool.query('SELECT count(*)::int n FROM billing_entitlement_outbox WHERE "workspaceId"=$1 AND "deliveredAt" IS NULL', [healthy.id])).rows[0].n
    assert.equal(await pending(), 1, 'one own receipt and only 99 foreign receipts fit in the same batch')
    await drainBillingEntitlements([own.event.id])
    assert.equal(await pending(), 0)
  })
})

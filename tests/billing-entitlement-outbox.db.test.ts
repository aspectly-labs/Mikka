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
  const seatItems = new Map<string, { id: string; quantity: number }>()
  const seatPosts: Array<{ key: string | null; quantity: number; proration: string | null }> = []
  let providerRequests = 0
  const server = createServer((request, response) => {
    providerRequests++
    const path = new URL(request.url!, 'http://127.0.0.1').pathname
    const item = seatItems.get(path)
    if (request.method === 'POST' && item) {
      const chunks: Buffer[] = []
      request.on('data', chunk => chunks.push(Buffer.from(chunk)))
      request.on('end', () => {
        const params = new URLSearchParams(Buffer.concat(chunks).toString())
        item.quantity = Number(params.get('quantity'))
        seatPosts.push({ key: request.headers['idempotency-key']?.toString() ?? null,
          quantity: item.quantity, proration: params.get('proration_behavior') })
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(item))
      })
      return
    }
    const value = responses.get(path)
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
      try { await drainBillingEntitlements() }
      catch (error) { assert.match(String(error), /billing_entitlement_delivery_backlog/) }
    }
    assert.equal(await foreignPending(), 0)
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

  const seatPrice = { ...price, id: 'price_receipt_seats', metadata: { ...price.metadata, mikka_seat_model: 'per_seat' } }
  responses.set('/v1/prices/' + seatPrice.id, seatPrice)
  const seatOptions = { env: { ...options.env, STRIPE_TEAM_RESOURCE_PRICE_ID: seatPrice.id }, fetchImpl }
  const setupSeatSubscription = async () => {
    const member = await seedUser(pool, 'receipt-member')
    const workspace = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }, { userId: member, role: 'member' }])
    const subscriptionId = id('sub'), item = { id: id('si'), quantity: 1, price: { id: seatPrice.id } }
    const subscription = { id: subscriptionId, customer: id('cus'), status: 'active',
      metadata: { workspaceId: workspace.id, billingModel: 'resource_v1' }, items: { data: [item] } }
    responses.set('/v1/subscriptions/' + subscriptionId, subscription)
    seatItems.set('/v1/subscription_items/' + item.id, item)
    await pool.query('INSERT INTO workspace_billing ("workspaceId","billingRevision") VALUES ($1,100)', [workspace.id])
    return { workspace, subscriptionId, item, event: { id: id('evt'), type: 'customer.subscription.updated', data: { object: subscription } } }
  }
  const seatIntents = async (workspaceId: string) => (await pool.query(`SELECT id,"userId",operation,
    "deliveredAt" IS NOT NULL AS lifecycle,"billingDeliveredAt" IS NOT NULL AS billing,"billingAccountWorkspaceId"
    FROM mikka_governance_member_outbox WHERE "workspaceId"=$1 ORDER BY "createdAt",id`, [workspaceId])).rows
  const { syncPerSeatSubscriptionQuantity } = await import('../lib/billing/seat-sync')
  const failsWith = (code: string) => (error: Error & { cause?: Error }) =>
    `${error.message} ${error.cause?.message ?? ''}`.includes(code)

  await t.test('validated per-seat receipt repairs provider drift once; duplicate, stale payload and own success append nothing', async () => {
    const own = await setupSeatSubscription(), postsBefore = seatPosts.length
    assert.equal(await applyStripeEvent(own.event, seatOptions), true)
    const intents = await seatIntents(own.workspace.id)
    assert.equal(intents.length, 1)
    assert.equal(intents[0].operation, 'seat_sync')
    assert.equal(intents[0].lifecycle, true)
    assert.equal(intents[0].billing, false)
    assert.equal(intents[0].billingAccountWorkspaceId, own.workspace.id)
    assert.notEqual(intents[0].userId, owner)
    assert.match(intents[0].userId, /^[a-f0-9-]{36}$/)
    assert.deepEqual((await pool.query('SELECT "seatObservation" FROM billing_entitlement_outbox WHERE "eventId"=$1', [own.event.id])).rows[0].seatObservation,
      { priceId: seatPrice.id, quantity: 1 })
    assert.deepEqual(await Promise.all(Array.from({ length: 3 }, () => applyStripeEvent(own.event, seatOptions))), [false, false, false])
    assert.equal((await seatIntents(own.workspace.id)).length, 1)
    assert.equal((await syncPerSeatSubscriptionQuantity(own.workspace.id, seatOptions)).synced, true)
    assert.equal(own.item.quantity, 2)
    assert.equal(seatPosts.length, postsBefore + 1)
    assert.equal(seatPosts.at(-1)!.proration, 'always_invoice')
    assert.match(seatPosts.at(-1)!.key!, /^member-seat:/)
    const successEvent = { ...own.event, id: id('evtsuccess') }
    await applyStripeEvent(successEvent, seatOptions)
    const stalePayload = { ...own.event, id: id('evtstale'), data: { object: { ...own.event.data.object,
      items: { data: [{ ...own.item, quantity: 99 }] } } } }
    await applyStripeEvent(stalePayload, seatOptions)
    await drainBillingEntitlements([own.event.id, successEvent.id, stalePayload.id])
    assert.equal((await seatIntents(own.workspace.id)).length, 1)
    assert.equal((await seatIntents(own.workspace.id))[0].billing, true)
    await syncPerSeatSubscriptionQuantity(own.workspace.id, seatOptions)
    assert.equal(seatPosts.length, postsBefore + 1, 'callback and stale event cannot produce another proration')
    assert.equal((await pool.query('SELECT seats FROM workspace_billing WHERE "workspaceId"=$1', [own.workspace.id])).rows[0].seats, 2)
  })

  await t.test('Workspace rollback preserves the original provider observation even if another sender changes APP seats', async () => {
    const own = await setupSeatSubscription(), release = await blockWorkspace(own.workspace.id)
    try {
      await assert.rejects(applyStripeEvent(own.event, seatOptions), failsWith('synthetic_entitlement_outage'))
      assert.equal((await seatIntents(own.workspace.id)).length, 0)
      assert.equal((await state(own.workspace.id, own.event.id)).delivered, false)
      // Model a different sender committing its earlier response after this
      // receipt's APP commit. The provider still reports one seat.
      await pool.query('UPDATE workspace_billing SET seats=2 WHERE "workspaceId"=$1', [own.workspace.id])
    } finally { await release() }
    assert.equal(await applyStripeEvent(own.event, seatOptions), false)
    assert.equal((await seatIntents(own.workspace.id)).length, 1)
    assert.equal(own.item.quantity, 1)
    await syncPerSeatSubscriptionQuantity(own.workspace.id, seatOptions)
    assert.equal(own.item.quantity, 2)
  })

  await t.test('lost APP acknowledgement retries the committed Workspace receipt without duplicating its seat intent', async () => {
    const own = await setupSeatSubscription(), trigger = 'seat_ack_' + randomUUID().replaceAll('-', '')
    await pool.query(`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW."eventId"='${own.event.id}' AND NEW."deliveredAt" IS NOT NULL THEN RAISE EXCEPTION 'synthetic_receipt_ack_outage'; END IF;
      RETURN NEW; END $$;
      CREATE TRIGGER ${trigger} BEFORE UPDATE ON billing_entitlement_outbox FOR EACH ROW EXECUTE FUNCTION ${trigger}()`)
    try {
      await assert.rejects(applyStripeEvent(own.event, seatOptions), failsWith('synthetic_receipt_ack_outage'))
      assert.equal((await seatIntents(own.workspace.id)).length, 1)
      assert.equal((await state(own.workspace.id, own.event.id)).delivered, false)
    } finally { await pool.query(`DROP TRIGGER ${trigger} ON billing_entitlement_outbox; DROP FUNCTION ${trigger}()`) }
    assert.deepEqual(await Promise.all(Array.from({ length: 3 }, () => applyStripeEvent(own.event, seatOptions))), [false, false, false])
    assert.equal((await seatIntents(own.workspace.id)).length, 1)
    assert.equal((await state(own.workspace.id, own.event.id)).delivered, true)
    await syncPerSeatSubscriptionQuantity(own.workspace.id, seatOptions)
  })

  await t.test('a newer APP revision owns recovery and stale Workspace revisions cannot append another intent', async () => {
    const own = await setupSeatSubscription(), newer = { ...own.event, id: id('evtnewer') }, release = await blockWorkspace(own.workspace.id)
    try {
      await assert.rejects(applyStripeEvent(own.event, seatOptions), failsWith('synthetic_entitlement_outage'))
      await assert.rejects(applyStripeEvent(newer, seatOptions), failsWith('synthetic_entitlement_outage'))
    } finally { await release() }
    await drainBillingEntitlements([own.event.id])
    assert.equal((await seatIntents(own.workspace.id)).length, 1, 'only current APP revision appends an intent')
    assert.equal((await state(own.workspace.id, newer.id)).entitlement.revision, 102)
    await pool.query('UPDATE mikka_workspace_entitlements SET "billingRevision"=1000 WHERE "workspaceId"=$1', [own.workspace.id])
    await applyStripeEvent({ ...own.event, id: id('evtlate') }, seatOptions)
    assert.equal((await seatIntents(own.workspace.id)).length, 1, 'a no-op Workspace projection cannot append an intent')
    await syncPerSeatSubscriptionQuantity(own.workspace.id, seatOptions)
  })

  await t.test('subscription, price, model and status replacements cannot reuse an older provider observation', async () => {
    for (const [column, value] of [['stripeSubscriptionId', id('subreplacement')], ['stripePriceId', id('pricereplacement')],
      ['billingModel', 'legacy_seat'], ['status', 'canceled']]) {
      const own = await setupSeatSubscription(), release = await blockWorkspace(own.workspace.id)
      try { await assert.rejects(applyStripeEvent(own.event, seatOptions), failsWith('synthetic_entitlement_outage')) }
      finally { await release() }
      await pool.query(`UPDATE workspace_billing SET "${column}"=$2 WHERE "workspaceId"=$1`, [own.workspace.id, value])
      await drainBillingEntitlements([own.event.id])
      assert.equal((await seatIntents(own.workspace.id)).length, 0, column)
      assert.equal((await state(own.workspace.id, own.event.id)).delivered, true)
    }
  })

  await t.test('per-workspace and deleted tenants never gain an executable seat repair', async () => {
    const regular = await setupSubscription(), regularMember = await seedUser(pool, 'flat-price-member')
    await pool.query(`INSERT INTO mikka_workspace_members ("workspaceId","userId",name,email,role,status)
      VALUES ($1,$2,$2,$3,'member','active')`, [regular.workspace.id, regularMember, regularMember + '@example.invalid'])
    await applyStripeEvent(regular.event, options)
    assert.equal((await seatIntents(regular.workspace.id)).length, 0)
    const inactive = await setupSeatSubscription()
    inactive.event.data.object.status = 'past_due'
    await applyStripeEvent(inactive.event, seatOptions)
    assert.equal((await seatIntents(inactive.workspace.id)).length, 0)
    assert.equal((await pool.query('SELECT "seatObservation" FROM billing_entitlement_outbox WHERE "eventId"=$1', [inactive.event.id])).rows[0].seatObservation, null)

    const own = await setupSeatSubscription(), release = await blockWorkspace(own.workspace.id)
    try { await assert.rejects(applyStripeEvent(own.event, seatOptions), failsWith('synthetic_entitlement_outage')) }
    finally { await release() }
    await pool.query('DELETE FROM mikka_workspace_members WHERE "workspaceId"=$1', [own.workspace.id])
    await pool.query('DELETE FROM mikka_workspaces WHERE id=$1', [own.workspace.id])
    await applyStripeEvent(own.event, seatOptions)
    assert.equal((await seatIntents(own.workspace.id)).length, 0)
    assert.equal((await pool.query('SELECT count(*)::int n FROM mikka_workspaces WHERE id=$1', [own.workspace.id])).rows[0].n, 0)
    assert.equal((await state(own.workspace.id, own.event.id)).delivered, true)
  })

  await t.test('receipt delivery and seat senders do not invert the two saturated database pools', { timeout: 45_000 }, async () => {
    const accounts = await Promise.all(Array.from({ length: 5 }, () => setupSeatSubscription()))
    const releases: Array<() => Promise<unknown>> = []
    for (const account of accounts) releases.push(await blockWorkspace(account.workspace.id))
    try {
      for (const account of accounts) await assert.rejects(applyStripeEvent(account.event, seatOptions), failsWith('synthetic_entitlement_outage'))
    } finally { for (const release of releases) await release() }
    const postsBefore = seatPosts.length
    const blocker = await pool.connect()
    const pid = (await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
    const work: Promise<unknown>[] = []
    let locked = false
    const waitFor = async (predicate: () => Promise<boolean>, label: string) => {
      const deadline = Date.now() + 5_000
      while (!await predicate()) {
        assert.ok(Date.now() < deadline, label)
        await new Promise(resolve => setTimeout(resolve, 10))
      }
    }
    try {
      await blocker.query('BEGIN'); locked = true
      await blocker.query('SELECT id FROM mikka_workspaces WHERE id=ANY($1::uuid[]) FOR UPDATE', [accounts.map(account => account.workspace.id)])
      for (const account of accounts) {
        const delivery = drainBillingEntitlements([account.event.id])
        void delivery.catch(() => {})
        work.push(delivery)
      }
      await waitFor(async () => Number((await pool.query('SELECT count(*) AS n FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])).rows[0].n) === 5,
        'five real receipt transactions must be waiting on their Workspace row locks')
      for (const account of accounts) {
        const sender = syncPerSeatSubscriptionQuantity(account.workspace.id, seatOptions)
        void sender.catch(() => {})
        work.push(sender)
      }
      await waitFor(async () => workspacePool.waitingCount >= 5
        && Number((await pool.query(`SELECT count(*) AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid=l.pid
          JOIN unnest($1::text[]) AS account(id)
            ON l.classid::bigint=((hashtextextended('billing-seat-sync:'||account.id,0)>>32)&4294967295)
            AND l.objid::bigint=(hashtextextended('billing-seat-sync:'||account.id,0)&4294967295)
          WHERE l.locktype='advisory' AND l.granted AND l.objsubid=1 AND a.datname=current_database()`,
        [accounts.map(account => account.workspace.id)])).rows[0].n) === 5,
        'five real APP sender locks must be waiting for the occupied Workspace pool')
      assert.equal(appPool.idleCount, appPool.totalCount, 'senders must leave shared APP connections available for delivery')
      assert.equal(appPool.waitingCount, 0)
      await blocker.query('ROLLBACK'); locked = false
      const results = await Promise.allSettled(work)
      assert.deepEqual(results.flatMap(result => result.status === 'rejected' ? [String(result.reason?.message)] : []), [],
        'releasing the row barrier must allow both owners to finish without a connection acquisition timeout')
      for (const account of accounts) {
        assert.equal((await state(account.workspace.id, account.event.id)).delivered, true)
        await syncPerSeatSubscriptionQuantity(account.workspace.id, seatOptions)
        assert.equal(account.item.quantity, 2)
        assert.equal((await pool.query('SELECT seats FROM workspace_billing WHERE "workspaceId"=$1', [account.workspace.id])).rows[0].seats, 2)
        assert.ok((await seatIntents(account.workspace.id)).every(intent => intent.billing))
      }
      const requests = seatPosts.slice(postsBefore)
      assert.equal(requests.length, accounts.length, 'each recovered account needs exactly one provider write')
      assert.equal(new Set(requests.map(request => request.key)).size, accounts.length)
      assert.ok(requests.every(request => request.key?.startsWith('member-seat:') && request.quantity === 2 && request.proration === 'always_invoice'))
      assert.equal(appPool.waitingCount, 0)
      assert.equal(workspacePool.waitingCount, 0)
    } finally {
      if (locked) await blocker.query('ROLLBACK')
      blocker.release()
      await Promise.allSettled(work)
    }
  })
})

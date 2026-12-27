// Real signed Request/Response handler, APP/WS PostgreSQL and due-job owner.
// Only Stripe HTTP and Workflow wake transport are substituted.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHmac, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import test from 'node:test'
import { Pool } from 'pg'
import { createBillingDualDatabase } from './support/billing-dual-db'
import { disposableDatabase } from './helpers/e2e-target.mjs'

const execFileAsync = promisify(execFile)
const child = process.env.BILLING_DUAL_DB_CHILD === '1'

if (!child) {
  // Creates and migrates two disposable APP/WS PostgreSQL databases and spawns an isolated child process.
  test('signed billing handler and due job recover across isolated APP/WS databases', { skip: !process.env.E2E_DATABASE_URL, timeout: 120_000 }, async t => {
    const fixture = await createBillingDualDatabase()
    t.after(async () => {
      await fixture.close()
      t.diagnostic('cleanup: both same-run APP/WS databases dropped and absence read back')
    })
    // No account-pool import or lease: its same-database guard stays in force.
    // Production pools are loaded only by the isolated child, after its URLs
    // are fixed. The parent retains all three shared URLs unchanged.
    const { E2E_DATABASE_URL: _e2e, ORVILO_DATABASE_URL: _old, MIKKA_LOCAL_TEST_ACCOUNTS: _accounts, NODE_TEST_CONTEXT: _testContext, ...inherited } = process.env
    const report = (output?: string) => {
      if (output) for (const line of output.trimEnd().split('\n')) t.diagnostic(`service-child: ${line}`)
    }
    const result = await execFileAsync(process.execPath, [
      '--import', './scripts/server-test.mjs', '--import', 'tsx', '--test-reporter=tap', '--test', 'tests/billing-dual-db.db.test.ts',
    ], {
      cwd: new URL('..', import.meta.url),
      env: { ...inherited, BILLING_DUAL_DB_CHILD: '1', BILLING_DUAL_OWNER: fixture.ownerId, BILLING_DUAL_WORKSPACE: fixture.workspaceId,
        MIKKA_DATABASE_URL: fixture.appDatabaseUrl, DATABASE_URL: fixture.workspaceDatabaseUrl,
        MIKKA_EDITION: 'cloud', STRIPE_SECRET_KEY: 'sk_test_billing_dual', STRIPE_WEBHOOK_SECRET: 'whsec_billing_dual',
        STRIPE_TEAM_RESOURCE_PRICE_ID: 'price_dual', BETTER_AUTH_URL: 'http://127.0.0.1:3000',
      },
      timeout: 90_000, maxBuffer: 4 * 1024 * 1024,
    }).catch((error: Error & { stdout?: string; stderr?: string }) => {
      report(error.stdout); report(error.stderr)
      throw error
    })
    report(result.stdout); report(result.stderr)
    assert.match(result.stdout, /# tests 6\n# suites 0\n# pass 6\n# fail 0/, 'the isolated runner must execute every service-entry case')
    assert.equal(process.env.MIKKA_DATABASE_URL, process.env.E2E_DATABASE_URL)
    assert.equal(process.env.DATABASE_URL, process.env.E2E_DATABASE_URL)
  })
} else {
  test('billing service entry: signature, rollback, committed wake, WS outage and due recovery', { timeout: 60_000 }, async t => {
    const appUrl = process.env.MIKKA_DATABASE_URL!, workspaceUrl = process.env.DATABASE_URL!
    assert.ok(disposableDatabase(process.env, appUrl, workspaceUrl))
    assert.notEqual(new URL(appUrl).pathname, new URL(workspaceUrl).pathname)
    assert.equal(process.env.E2E_DATABASE_URL, undefined)
    assert.equal(process.env.MIKKA_LOCAL_TEST_ACCOUNTS, undefined)
    const ownerId = process.env.BILLING_DUAL_OWNER!, workspaceId = process.env.BILLING_DUAL_WORKSPACE!
    const app = new Pool({ connectionString: appUrl, max: 2 })
    const workspace = new Pool({ connectionString: workspaceUrl, max: 2 })
    const { pool } = await import('../lib/db')
    const { workspacePool } = await import('../lib/workspace-db')
    t.after(async () => { await Promise.all([app.end(), workspace.end(), pool.end(), workspacePool.end()]) })
    assert.notEqual((await app.query('SELECT current_database() AS name')).rows[0].name,
      (await workspace.query('SELECT current_database() AS name')).rows[0].name)
    await app.query('INSERT INTO "user" (id,name,email,"emailVerified","createdAt","updatedAt") VALUES ($1,$2,$3,true,now(),now())',
      [ownerId, 'Billing dual fixture', `${ownerId}@example.invalid`])
    await workspace.query('INSERT INTO mikka_workspaces (id,"userId",name,slug,kind) VALUES ($1,$2,$3,$4,\'personal\')',
      [workspaceId, ownerId, 'Billing dual fixture', `billing-${workspaceId}`])
    await workspace.query('INSERT INTO mikka_workspace_members ("workspaceId","userId",name,email,role,status) VALUES ($1,$2,$2,$3,\'admin\',\'active\')',
      [workspaceId, ownerId, `${ownerId}@example.invalid`])
    // A paid account's later revision must progress past older foreign receipts.
    await app.query('INSERT INTO workspace_billing ("workspaceId","billingRevision") VALUES ($1,100)', [workspaceId])
    const id = (prefix: string) => `${prefix}_${randomUUID().replaceAll('-', '')}`
    const eventId = id('evt'), subscriptionId = id('sub'), invoiceId = id('in'), paymentId = id('pi'), customer = id('cus')
    const start = Math.floor(Date.now() / 1000) - 86400, end = start + 30 * 86400
    const price = { id: 'price_dual', active: true, currency: 'usd', type: 'recurring', billing_scheme: 'per_unit', unit_amount: 2000,
      recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
      metadata: { mikka_billing_model: 'resource_v1', mikka_plan: 'pro', mikka_monthly_points: '1000' } }
    const invoice = { id: invoiceId, customer, subscription: subscriptionId, payment_intent: paymentId, status: 'paid', amount_paid: 2000,
      currency: 'usd', billing_reason: 'subscription_cycle', lines: { has_more: false,
        data: [{ price: { id: price.id }, quantity: 1, proration: false, period: { start, end } }] } }
    const subscription = { id: subscriptionId, customer, status: 'active', metadata: { workspaceId, billingModel: 'resource_v1' },
      latest_invoice: invoice, items: { data: [{ quantity: 1, current_period_end: end, price: { id: price.id } }] } }
    const event = { id: eventId, type: 'customer.subscription.updated', data: { object: subscription } }
    const bodies = new Map<string, unknown>([
      [`/v1/subscriptions/${subscriptionId}`, subscription], ['/v1/prices/price_dual', price],
      [`/v1/payment_intents/${paymentId}`, { id: paymentId, amount_received: 2000, currency: 'usd', metadata: {} }],
    ])
    let failPayment = false
    const providerRequests: string[] = []
    const server = createServer((request, response) => {
      const path = new URL(request.url!, 'http://127.0.0.1').pathname
      providerRequests.push(path)
      const value = bodies.get(path), unavailable = failPayment && path === `/v1/payment_intents/${paymentId}`
      response.writeHead(unavailable ? 503 : value && request.method === 'GET' ? 200 : 404, { 'content-type': 'application/json' })
      response.end(JSON.stringify(unavailable ? { error: 'synthetic_payment_outage' } : value ?? { error: 'unknown_synthetic_route' }))
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(() => new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve()); server.closeAllConnections()
    }))
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const nativeFetch = globalThis.fetch
    globalThis.fetch = (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
      assert.equal(url.origin, 'https://api.stripe.com', 'no undeclared external HTTP')
      return nativeFetch(`http://127.0.0.1:${address.port}${url.pathname}${url.search}`, init)
    }
    t.after(() => { globalThis.fetch = nativeFetch })
    const { wakeTransport } = await import('../lib/workflow-wake')
    const { dueJobs, dueTimerTransport } = await import('../lib/due-timer')
    const starts: string[] = []
    dueTimerTransport.start = async kind => { starts.push(kind) }
    t.after(() => { delete dueTimerTransport.start })
    const wakes: Array<{ eventId: string; revision: number; delivered: boolean }> = []
    const wakeReads: Promise<void>[] = []
    wakeTransport.resume = async token => {
      if (token !== 'due-timer:billing-entitlements') return
      const read = (async () => {
        const row = (await app.query('SELECT "eventId",revision::int,"deliveredAt" FROM billing_entitlement_outbox WHERE "eventId"=$1', [eventId])).rows[0]
        assert.ok(row, 'wake must observe the committed receipt from an independent APP connection')
        wakes.push({ eventId: row.eventId, revision: row.revision, delivered: Boolean(row.deliveredAt) })
      })()
      wakeReads.push(read)
      await read
    }
    t.after(() => { delete wakeTransport.resume })
    await import('../lib/background')
    const { POST } = await import('../app/api/billing/stripe/route')
    const { createRequestScope, runRequestScope } = await import('../apps/api/src/context')
    let activeEvent = event
    const signed = (tamper = false) => {
      const body = JSON.stringify(activeEvent), timestamp = Math.floor(Date.now() / 1000)
      const signature = createHmac('sha256', process.env.STRIPE_WEBHOOK_SECRET!).update(`${timestamp}.${body}`).digest('hex')
      return new Request('http://127.0.0.1:3000/mikka/api/billing/stripe', { method: 'POST',
        headers: { 'content-type': 'application/json', 'stripe-signature': `t=${timestamp},v1=${signature}` }, body: tamper ? `${body} ` : body })
    }
    const deliver = async (tamper = false) => {
      const request = signed(tamper), scope = createRequestScope(request)
      try { return await runRequestScope(scope, () => POST(request)) }
      finally { await scope.after.finish(); await Promise.all(wakeReads) }
    }
    const state = async () => ({
      events: (await app.query('SELECT count(*)::int n FROM stripe_webhook_events WHERE id=$1', [eventId])).rows[0].n,
      receipt: (await app.query('SELECT revision::int,plan,"deliveredAt" IS NOT NULL AS delivered FROM billing_entitlement_outbox WHERE "eventId"=$1', [eventId])).rows[0] ?? null,
      entitlement: (await workspace.query('SELECT "billingPlan" AS plan,"billingRevision"::int AS revision FROM mikka_workspace_entitlements WHERE "workspaceId"=$1', [workspaceId])).rows[0] ?? null,
      grants: (await app.query('SELECT count(*)::int n,coalesce(sum(points),0)::int points FROM workspace_credit_grants WHERE "workspaceId"=$1', [workspaceId])).rows[0],
      audits: (await workspace.query('SELECT count(*)::int n FROM workspace_audit_outbox WHERE "workspaceId"=$1 AND payload->>\'action\'=\'workspace.entitlements_changed\'', [workspaceId])).rows[0].n,
    })
    const empty = { events: 0, receipt: null, entitlement: null, grants: { n: 0, points: 0 }, audits: 0 }
    await t.test('tampered signed payload is refused before provider or persistence', async () => {
      assert.equal((await deliver(true)).status, 400)
      assert.deepEqual(await state(), empty)
      assert.deepEqual(providerRequests, [])
      assert.deepEqual(wakes, [])
    })
    await t.test('APP rollback removes the outbox and never wakes its timer', async () => {
      failPayment = true
      try { await assert.rejects(deliver(), { name: 'StripeRequestError', status: 503 }) }
      finally { failPayment = false }
      assert.ok(providerRequests.includes(`/v1/payment_intents/${paymentId}`), 'failure is after subscription/outbox preparation')
      assert.deepEqual(await state(), empty)
      assert.deepEqual(wakes, [])
      assert.equal(await dueJobs['billing-entitlements'].next(), null)
    })
    // A real WS transaction fails at the projection write; APP stays healthy.
    const outage = `billing_outage_${randomUUID().replaceAll('-', '')}`
    await workspace.query(`CREATE FUNCTION ${outage}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      RAISE EXCEPTION 'synthetic_billing_ws_outage'; END $$;
      CREATE TRIGGER ${outage} BEFORE INSERT OR UPDATE ON mikka_workspace_entitlements FOR EACH ROW EXECUTE FUNCTION ${outage}()`)
    const releaseOutage = () => workspace.query(`DROP TRIGGER IF EXISTS ${outage} ON mikka_workspace_entitlements; DROP FUNCTION IF EXISTS ${outage}()`)
    await t.test('WS outage leaves one committed APP receipt and wakes only after commit', async () => {
      await assert.rejects(deliver(), (error: Error & { cause?: { code?: string } }) => error.cause?.code === 'P0001')
      assert.deepEqual(await state(), { ...empty, events: 1, receipt: { revision: 101, plan: 'pro', delivered: false }, grants: { n: 1, points: 1000 } })
      assert.deepEqual(wakes, [{ eventId, revision: 101, delivered: false }], 'committed APP receipt must wake the billing timer')
      const due = await dueJobs['billing-entitlements'].next()
      assert.equal(typeof due, 'number')
      assert.ok(due! <= Date.now())
      await assert.rejects(dueJobs['billing-entitlements'].run(), (error: Error & { cause?: { code?: string } }) => error.cause?.code === 'P0001')
      assert.deepEqual(await state(), { ...empty, events: 1, receipt: { revision: 101, plan: 'pro', delivered: false }, grants: { n: 1, points: 1000 } })
    })
    const foreignId = randomUUID(), foreignSubscription = structuredClone(subscription)
    foreignSubscription.id = id('subforeign')
    foreignSubscription.metadata.workspaceId = foreignId
    foreignSubscription.customer = id('cusforeign')
    foreignSubscription.latest_invoice = { ...invoice, id: id('inforeign'), customer: foreignSubscription.customer,
      subscription: foreignSubscription.id, payment_intent: id('piforeign') }
    bodies.set(`/v1/subscriptions/${foreignSubscription.id}`, foreignSubscription)
    bodies.set(`/v1/payment_intents/${foreignSubscription.latest_invoice.payment_intent}`, {
      id: foreignSubscription.latest_invoice.payment_intent, amount_received: 2000, currency: 'usd', metadata: {},
    })
    const foreignOwner = `billing-foreign-${randomUUID()}`
    await app.query('INSERT INTO "user" (id,name,email,"emailVerified","createdAt","updatedAt") VALUES ($1,$2,$3,true,now(),now())',
      [foreignOwner, 'Foreign outage fixture', `${foreignOwner}@example.invalid`])
    await workspace.query('INSERT INTO mikka_workspaces (id,"userId",name,slug,kind) VALUES ($1,$2,$3,$4,\'personal\')',
      [foreignId, foreignOwner, 'Foreign outage fixture', `billing-${foreignId}`])
    await workspace.query('INSERT INTO mikka_workspace_members ("workspaceId","userId",name,email,role,status) VALUES ($1,$2,$2,$3,\'admin\',\'active\')',
      [foreignId, foreignOwner, `${foreignOwner}@example.invalid`])
    const foreignOutage = `billing_foreign_${randomUUID().replaceAll('-', '')}`
    await workspace.query(`CREATE FUNCTION ${foreignOutage}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW."workspaceId"='${foreignId}'::uuid THEN RAISE EXCEPTION 'synthetic_foreign_outage'; END IF;
      RETURN NEW; END $$;
      CREATE TRIGGER ${foreignOutage} BEFORE INSERT OR UPDATE ON mikka_workspace_entitlements FOR EACH ROW EXECUTE FUNCTION ${foreignOutage}()`)
    // Generate genuine committed receipts through the signed handler, including
    // its grant fence. No hand-written event/outbox rows or extra recovery webhook.
    for (let n = 0; n < 100; n++) {
      activeEvent = { id: id('evtforeign'), type: event.type, data: { object: foreignSubscription } }
      await assert.rejects(deliver(), (error: Error & { cause?: { code?: string } }) => error.cause?.code === 'P0001')
    }
    activeEvent = event
    await releaseOutage()
    assert.deepEqual((await state()).receipt, { revision: 101, plan: 'pro', delivered: false })
    const foreignState = async () => ({
      receipts: (await app.query('SELECT count(*)::int n,min(revision)::int first,max(revision)::int last FROM billing_entitlement_outbox WHERE "workspaceId"=$1 AND "deliveredAt" IS NULL', [foreignId])).rows[0],
      entitlements: (await workspace.query('SELECT count(*)::int n FROM mikka_workspace_entitlements WHERE "workspaceId"=$1', [foreignId])).rows[0].n,
      grants: (await app.query('SELECT count(*)::int n,coalesce(sum(points),0)::int points FROM workspace_credit_grants WHERE "workspaceId"=$1', [foreignId])).rows[0],
      audits: (await workspace.query('SELECT count(*)::int n FROM workspace_audit_outbox WHERE "workspaceId"=$1', [foreignId])).rows[0].n,
    })
    const foreignPending = { receipts: { n: 100, first: 1, last: 100 }, entitlements: 0, grants: { n: 1, points: 1000 }, audits: 0 }
    assert.deepEqual(await foreignState(), foreignPending)
    const settled = { events: 1, receipt: { revision: 101, plan: 'pro', delivered: true }, entitlement: { plan: 'pro', revision: 101 }, grants: { n: 1, points: 1000 }, audits: 1 }
    let recovered = false
    await t.test('due job recovers WS and ACKs APP without another webhook or provider request', async () => {
      const before = providerRequests.length
      const holder = await workspace.connect()
      let sweep: Promise<string | undefined> | undefined
      try {
        await holder.query('BEGIN')
        await holder.query("SET LOCAL idle_in_transaction_session_timeout = '12s'")
        await holder.query('SELECT id FROM mikka_workspaces WHERE id=$1 FOR UPDATE', [foreignId])
        sweep = dueJobs['billing-entitlements'].run().then(
          () => undefined,
          (error: Error & { cause?: { code?: string } }) => error.cause?.code,
        )
        const outcome = await Promise.race([sweep, delay(4_000, 'blocked', { ref: false })])
        assert.equal(outcome, '55P03', 'callerless recovery must pass the locked tenant while its lock is held')
        assert.deepEqual(await state(), settled, 'due job must project WS entitlement and ACK the APP receipt before unlock')
        assert.deepEqual(await foreignState(), foreignPending, 'locked receipts stay pending without a foreign entitlement or audit')
        assert.equal(providerRequests.length, before)
        assert.equal(typeof await dueJobs['billing-entitlements'].next(), 'number', 'locked receipts keep the timer due')
        recovered = true
        t.diagnostic(JSON.stringify({ phase: 'due-only-while-foreign-locked', eventId, workspaceId, foreignId,
          state: await state(), foreignState: await foreignState(), providerRequests: { before, after: providerRequests.length } }))
      } finally {
        try { await holder.query('ROLLBACK') }
        finally { holder.release(); await sweep }
      }
    })
    // A failing due-only assertion must not be repaired by later webhooks.
    if (!recovered) return
    await t.test('concurrent signed replays and repeated due passes never duplicate grants or audit', async () => {
      const before = providerRequests.length
      const replies = await Promise.all(Array.from({ length: 3 }, () => deliver()))
      assert.deepEqual(replies.map(response => response.status), [200, 200, 200])
      for (const response of replies) assert.deepEqual(await response.json(), { received: true })
      for (let n = 0; n < 2; n++) await assert.rejects(dueJobs['billing-entitlements'].run(), (error: Error & { cause?: { code?: string } }) => error.cause?.code === 'P0001')
      assert.deepEqual(await state(), settled, 'due job must project WS entitlement and ACK the APP receipt')
      assert.deepEqual(await foreignState(), foreignPending)
      assert.equal(providerRequests.length, before)
      assert.equal(wakes.length, 101)
      assert.deepEqual(starts, [], 'the existing timer accepts the wake; no replacement starts')
      t.diagnostic(JSON.stringify({ eventId, workspaceId, appDatabase: new URL(appUrl).pathname, workspaceDatabase: new URL(workspaceUrl).pathname,
        state: settled, foreignId, foreignState: await foreignState(), wake: wakes[0], providerRequests: providerRequests.length }))

      await workspace.query(`DROP TRIGGER ${foreignOutage} ON mikka_workspace_entitlements; DROP FUNCTION ${foreignOutage}()`)
      assert.equal(await dueJobs['billing-entitlements'].run(), null)
      assert.deepEqual((await workspace.query('SELECT "billingPlan" AS plan,"billingRevision"::int AS revision FROM mikka_workspace_entitlements WHERE "workspaceId"=$1', [foreignId])).rows[0], { plan: 'pro', revision: 100 })
      const foreignSettled = { receipts: { n: 0, first: null, last: null }, entitlements: 1, grants: { n: 1, points: 1000 }, audits: 100 }
      assert.deepEqual(await foreignState(), foreignSettled)
      assert.equal(await dueJobs['billing-entitlements'].run(), null)
      assert.deepEqual(await foreignState(), foreignSettled)
      assert.deepEqual(await state(), settled)
      assert.equal(providerRequests.length, before)
      t.diagnostic(JSON.stringify({ phase: 'foreign-recovered-after-unlock', foreignState: await foreignState(),
        providerRequests: { before, after: providerRequests.length } }))
    })
  })
}

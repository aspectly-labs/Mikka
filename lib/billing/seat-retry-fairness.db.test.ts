import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { promisify } from 'node:util'
import test from 'node:test'
import { Pool } from 'pg'
import { dbUrl, seedUser, seedWorkspace } from '../../tests/support/workspace-admin-db'

test('billing recovery visits an unattempted account before failed accounts whose retry windows elapsed', { skip: !dbUrl, timeout: 120_000 }, async t => {
  // Maintenance is global. Give this 51-account fairness case its own local
  // database so other owner suites cannot change the queue it observes.
  const admin = new Pool({ connectionString: dbUrl })
  const name = `seat_fairness_${randomUUID().replaceAll('-', '')}_e2e`
  const target = new URL(dbUrl!)
  target.pathname = `/${name}`
  await admin.query(`CREATE DATABASE "${name}"`)
  const fixture = new Pool({ connectionString: target.href })
  const previous = { ...process.env }
  const env = { ...process.env, E2E_DATABASE_URL: target.href, MIKKA_DATABASE_URL: target.href, DATABASE_URL: target.href,
    MIKKA_EDITION: 'cloud', STRIPE_SECRET_KEY: 'sk_test_seat_fairness', STRIPE_WEBHOOK_SECRET: 'whsec_test_seat_fairness',
    STRIPE_TEAM_RESOURCE_PRICE_ID: 'price_seat_fairness', REQUIRE_DB: '1', MIKKA_LOCAL_TEST_ACCOUNTS: '1' }
  Object.assign(process.env, env)
  let appPool: Pool | undefined, workspacePool: Pool | undefined
  t.after(async () => {
    for (const key of Object.keys(env)) if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]
    await Promise.all([fixture.end(), appPool?.end(), workspacePool?.end()])
    try { await admin.query(`DROP DATABASE "${name}"`) } finally { await admin.end() }
  })
  await promisify(execFile)('pnpm', ['test:e2e:setup'], { cwd: process.cwd(), env, timeout: 90_000, maxBuffer: 4 << 20 })

  const subscriptions = new Map<string, { workspaceId: string; itemId: string; quantity: number; fail: boolean }>()
  const posts: string[] = []
  let serverError: unknown
  const server = createServer((request, response) => {
    void (async () => {
      assert.equal(request.headers.authorization, `Bearer ${env.STRIPE_SECRET_KEY}`)
      const path = new URL(request.url!, 'http://fixture.invalid').pathname
      let value: unknown, status = 200
      if (request.method === 'GET' && path === '/v1/prices/price_seat_fairness') {
        value = { id: 'price_seat_fairness', active: true, currency: 'usd', type: 'recurring', billing_scheme: 'per_unit', unit_amount: 2500,
          recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
          metadata: { mikka_billing_model: 'resource_v1', mikka_plan: 'pro', mikka_pricing_model: 'at_cost_v1', mikka_seat_model: 'per_seat' } }
      } else if (request.method === 'GET' && path.startsWith('/v1/subscriptions/')) {
        const id = path.slice('/v1/subscriptions/'.length), sub = subscriptions.get(id)
        assert.ok(sub)
        value = { id, customer: `cus_${sub.workspaceId.replaceAll('-', '')}`, status: 'active',
          metadata: { workspaceId: sub.workspaceId, billingModel: 'resource_v1' },
          items: { data: [{ id: sub.itemId, quantity: sub.quantity, price: { id: 'price_seat_fairness' } }] } }
      } else if (request.method === 'POST' && path.startsWith('/v1/subscription_items/')) {
        const sub = [...subscriptions.values()].find(row => path.endsWith('/' + row.itemId))
        assert.ok(sub)
        posts.push(sub.workspaceId)
        const chunks: Buffer[] = []
        for await (const chunk of request) chunks.push(Buffer.from(chunk))
        if (sub.fail) { status = 503; value = { error: 'controlled_provider_outage' } }
        else { sub.quantity = Number(new URLSearchParams(Buffer.concat(chunks).toString()).get('quantity')); value = { id: sub.itemId, quantity: sub.quantity } }
      } else { status = 404; value = { error: 'unexpected_fixture_route' } }
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value))
    })().catch(error => { serverError = error; response.writeHead(500).end() })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); assert.ifError(serverError) })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const origin = `http://127.0.0.1:${address.port}`
  const http = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input)); assert.equal(url.origin, 'https://api.stripe.com')
    return fetch(new URL(url.pathname + url.search, origin), init)
  }) as typeof fetch
  const { pool } = await import('@/lib/db')
  appPool = pool
  const workspace = await import('@/lib/workspace-db')
  workspacePool = workspace.workspacePool
  const { applyStripeEvent } = await import('./service')
  const { enqueueBillingSeatSync } = await import('@/lib/governance/member-outbox')
  const owner = await seedUser(fixture, 'seat-fairness-owner')
  const ids: string[] = []
  for (let index = 0; index < 51; index++) {
    const ws = await seedWorkspace(fixture, owner, [{ userId: owner, role: 'admin' }])
    ids.push(ws.id)
    const suffix = ws.id.replaceAll('-', ''), subId = `sub_fairness_${suffix}`
    subscriptions.set(subId, { workspaceId: ws.id, itemId: `si_fairness_${suffix}`, quantity: 2, fail: index < 50 })
    const eventId = `evt_${randomUUID()}`
    assert.equal(await applyStripeEvent({ id: eventId, type: 'customer.subscription.created',
      data: { object: { id: subId, metadata: { workspaceId: ws.id } } } }, { env, fetchImpl: http }), true)
    // The real receipt delivery now creates the repair intent. Adding another
    // member group here would spend two of the 50 selection slots per account.
    assert.deepEqual((await fixture.query(`SELECT "seatObservation", "deliveredAt" IS NOT NULL AS delivered
      FROM billing_entitlement_outbox WHERE "eventId"=$1`, [eventId])).rows,
    [{ seatObservation: { priceId: env.STRIPE_TEAM_RESOURCE_PRICE_ID, quantity: 2 }, delivered: true }])
    assert.equal((await fixture.query(`SELECT count(*)::int AS active FROM mikka_workspace_members
      WHERE "workspaceId"=$1 AND status='active'`, [ws.id])).rows[0].active, 1)
    assert.deepEqual((await fixture.query(`SELECT operation,"billingAccountWorkspaceId",
      "deliveredAt" IS NOT NULL AS lifecycle,"billingDeliveredAt" IS NULL AS pending,
      "seatRequest" IS NULL AS unstarted FROM mikka_governance_member_outbox WHERE "workspaceId"=$1`, [ws.id])).rows,
    [{ operation: 'seat_sync', billingAccountWorkspaceId: ws.id, lifecycle: true, pending: true, unstarted: true }])
    await fixture.query('UPDATE mikka_governance_member_outbox SET "createdAt"=$2 WHERE "workspaceId"=$1', [ws.id, new Date(946684800000 + index * 1000)])
  }
  const recover = () => promisify(execFile)(process.execPath, ['--import', './tests/support/server-only.mjs', '--import', 'tsx', '--input-type=module', '--eval', `
    import assert from 'node:assert/strict'
    const transport = globalThis.fetch, origin = process.argv[1]
    globalThis.fetch = (input, init) => { const url = new URL(String(input)); assert.equal(url.origin, 'https://api.stripe.com'); return transport(new URL(url.pathname + url.search, origin), init) }
    const { pool } = await import('./lib/db/index.ts')
    const { workspacePool } = await import('./lib/workspace-db.ts')
    try { await (await import('./lib/enterprise/maintenance.ts')).maintainEnterpriseGovernance() }
    finally { await Promise.all([pool.end(), workspacePool.end()]) }
  `, origin], { cwd: process.cwd(), env, timeout: 60_000, maxBuffer: 2 << 20 })
  await recover()
  assert.equal(posts.length, 50)
  assert.equal(posts.includes(ids[50]), false)
  assert.equal((await fixture.query('SELECT count(*)::int AS attempted FROM mikka_governance_member_outbox WHERE "billingLastAttemptAt" IS NOT NULL')).rows[0].attempted, 50)
  // Model an existing slow-sweep/restart interval in this isolated fixture.
  // Every old attempt really reached HTTP; only its persisted retry time moves.
  await fixture.query(`UPDATE mikka_governance_member_outbox SET "billingLastAttemptAt"=now()-interval '31 seconds' WHERE "billingLastAttemptAt" IS NOT NULL`)
  await recover()
  const sub = [...subscriptions.values()].find(row => row.workspaceId === ids[50])!
  const local = (await fixture.query('SELECT seats FROM workspace_billing WHERE "workspaceId"=$1', [ids[50]])).rows[0].seats
  t.diagnostic(JSON.stringify({ failedAccountAttempts: posts.filter(id => id !== ids[50]).length, newlyVisited: posts.includes(ids[50]), provider: sub.quantity, local }))
  assert.deepEqual({ provider: sub.quantity, local }, { provider: 1, local: 1 }, 'a new account must progress even when old failures are retryable again')
  assert.notEqual((await fixture.query('SELECT "billingDeliveredAt" FROM mikka_governance_member_outbox WHERE "workspaceId"=$1', [ids[50]])).rows[0].billingDeliveredAt, null)
  assert.equal((await fixture.query('SELECT count(*)::int AS pending FROM mikka_governance_member_outbox WHERE "billingDeliveredAt" IS NULL')).rows[0].pending, 50)

  // Multiple member groups can share one Organization billing account. A
  // captured ACK batch is bounded to 100 intents, but the attempt belongs to
  // the account: older groups outside that batch cannot all look unattempted.
  await fixture.query('DELETE FROM mikka_governance_member_outbox')
  posts.length = 0
  sub.quantity = 2
  await fixture.query('UPDATE workspace_billing SET seats=2 WHERE "workspaceId"=$1', [ids[50]])
  for (let round = 0; round < 3; round++) for (let group = 0; group < 50; group++) {
    const id = await workspace.workspaceDb.transaction(tx => enqueueBillingSeatSync(tx, ids[0], `fairness-group-${group}`))
    await fixture.query('UPDATE mikka_governance_member_outbox SET "createdAt"=$2 WHERE id=$1', [id, new Date(946684800000 + (round * 50 + group) * 1000)])
  }
  const fresh = await workspace.workspaceDb.transaction(tx => enqueueBillingSeatSync(tx, ids[50], owner))
  await fixture.query('UPDATE mikka_governance_member_outbox SET "createdAt"=$2 WHERE id=$1', [fresh, new Date(946684800000 + 151000)])
  await recover()
  assert.equal(posts.includes(ids[50]), false)
  t.diagnostic(JSON.stringify({ sharedAccountFirstPassPosts: posts.filter(id => id === ids[0]).length }))
  assert.equal(posts.filter(id => id === ids[0]).length, 1, 'selected member groups must not retry the same billing account repeatedly within one maintenance pass')
  await fixture.query(`UPDATE mikka_governance_member_outbox SET "billingLastAttemptAt"=now()-interval '31 seconds' WHERE "billingLastAttemptAt" IS NOT NULL`)
  await recover()
  const afterBatch = (await fixture.query('SELECT seats FROM workspace_billing WHERE "workspaceId"=$1', [ids[50]])).rows[0].seats
  t.diagnostic(JSON.stringify({ sharedAccountIntents: 150, newlyVisited: posts.includes(ids[50]), provider: sub.quantity, local: afterBatch }))
  assert.deepEqual({ provider: sub.quantity, local: afterBatch }, { provider: 1, local: 1 }, 'the 100-intent ACK limit cannot hide account attempts from fair selection')
})

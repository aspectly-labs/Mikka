import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'
import { Pool } from 'pg'
import { DESKTOP_RPC_VERSION } from '../lib/desktop-rpc/wire'
import { dbUrl, seedBot, seedUser, seedWorkspace } from './support/workspace-admin-db'
import en from '../messages/en.json'

test('signed membership RPC and the protected maintenance HTTP route recover durable seat billing', { skip: !dbUrl, timeout: 120_000 }, async t => {
  const admin = new Pool({ connectionString: dbUrl }), name = `seat_http_${randomUUID().replaceAll('-', '')}_e2e`
  const target = new URL(dbUrl!)
  target.pathname = `/${name}`
  target.password = 'synthetic-seat-http-fixture'
  await admin.query(`CREATE DATABASE "${name}"`)
  const fixture = new Pool({ connectionString: target.href })
  const previous = { ...process.env }
  const env = { ...process.env, E2E_DATABASE_URL: target.href, MIKKA_DATABASE_URL: target.href, DATABASE_URL: target.href,
    REQUIRE_DB: '1', MIKKA_LOCAL_TEST_ACCOUNTS: '1', MIKKA_EDITION: 'cloud',
    STRIPE_SECRET_KEY: 'sk_test_seat_http', STRIPE_WEBHOOK_SECRET: 'whsec_test_seat_http',
    STRIPE_TEAM_RESOURCE_PRICE_ID: 'price_seat_http', CRON_SECRET: 'synthetic-seat-recovery-cron-secret' }
  Object.assign(process.env, env)
  let appPool: Pool | undefined, workspacePool: Pool | undefined
  let application: ChildProcess | undefined
  let applicationOutput = ''
  const stopApplication = async () => {
    const current = application
    if (!current) return
    application = undefined
    if (current.exitCode !== null || current.signalCode !== null) return
    // The official starter permits 35s for close hooks and owned connection pools.
    const closingAt = Date.now()
    const exited = once(current, 'exit', { signal: AbortSignal.timeout(35_000) })
    current.kill('SIGTERM')
    try {
      const [code, signal] = await exited
      t.diagnostic(JSON.stringify({ stoppedPid: current.pid, stopMs: Date.now() - closingAt, code, signal }))
      assert.equal(code, 0)
      assert.equal(signal, null)
    } catch (error) { current.kill('SIGKILL'); throw new Error('Application shutdown failed: ' + applicationOutput, { cause: error }) }
  }
  t.after(async () => {
    await stopApplication()
    for (const key of new Set([...Object.keys(env), 'BETTER_AUTH_URL', 'MIKKA_APP_ORIGIN'])) {
      if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]
    }
    await Promise.all([fixture.end(), appPool?.end(), workspacePool?.end()])
    try { await admin.query(`DROP DATABASE "${name}"`) } finally { await admin.end() }
  })
  await promisify(execFile)('pnpm', ['test:e2e:setup'], { cwd: process.cwd(), env, timeout: 90_000, maxBuffer: 4 << 20 })
  const listener = createServer()
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const address = listener.address()
  assert.ok(address && typeof address === 'object')
  const origin = `http://127.0.0.1:${address.port}`
  process.env.BETTER_AUTH_URL = origin
  process.env.MIKKA_APP_ORIGIN = origin
  await new Promise<void>(resolve => listener.close(() => resolve()))

  const [{ pool }, workspace, { auth: provider }] = await Promise.all([import('../lib/db'), import('../lib/workspace-db'), import('../lib/auth')])
  appPool = pool; workspacePool = workspace.workspacePool
  const owner = await seedUser(fixture, 'seat-http-owner'), member = await seedUser(fixture, 'seat-http-member'), foreign = await seedUser(fixture, 'seat-http-foreign')
  const ws = await seedWorkspace(fixture, owner, [{ userId: owner, role: 'admin' }, { userId: member, role: 'member' }])
  const other = await seedWorkspace(fixture, foreign, [{ userId: foreign, role: 'admin' }])
  const bot = await seedBot(fixture, ws.id, member)
  const auth = await provider.$context
  const cookie = async (userId: string) => {
    const session = await auth.internalAdapter.createSession(userId)
    const signature = createHmac('sha256', auth.secret).update(session.token).digest('base64')
    return auth.authCookies.sessionToken.name + '=' + encodeURIComponent(session.token + '.' + signature)
  }
  const ownerCookie = await cookie(owner), memberCookie = await cookie(member), foreignCookie = await cookie(foreign)
  const suffix = randomUUID().replaceAll('-', ''), subId = `sub_http_${suffix}`, itemId = `si_http_${suffix}`
  let quantity = 2, fail = true, serverError: unknown
  const writes: Array<{ key: string; quantity: number }> = []
  const stripe = createServer((request, response) => {
    void (async () => {
      assert.equal(request.headers.authorization, `Bearer ${env.STRIPE_SECRET_KEY}`)
      const path = new URL(request.url!, 'http://fixture.invalid').pathname
      let body: unknown, status = 200
      if (request.method === 'GET' && path === `/v1/subscriptions/${subId}`) {
        body = { id: subId, customer: `cus_http_${suffix}`, status: 'active', metadata: { workspaceId: ws.id, billingModel: 'resource_v1' },
          items: { data: [{ id: itemId, quantity, price: { id: 'price_seat_http' } }] } }
      } else if (request.method === 'GET' && path === '/v1/prices/price_seat_http') {
        body = { id: 'price_seat_http', active: true, currency: 'usd', type: 'recurring', billing_scheme: 'per_unit', unit_amount: 2500,
          recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
          metadata: { mikka_billing_model: 'resource_v1', mikka_plan: 'pro', mikka_pricing_model: 'at_cost_v1', mikka_seat_model: 'per_seat' } }
      } else if (request.method === 'POST' && path === `/v1/subscription_items/${itemId}`) {
        const chunks: Buffer[] = []
        for await (const chunk of request) chunks.push(Buffer.from(chunk))
        const next = Number(new URLSearchParams(Buffer.concat(chunks).toString()).get('quantity'))
        writes.push({ key: String(request.headers['idempotency-key']), quantity: next })
        if (fail) { status = 503; body = { error: 'controlled_outage' } }
        else { quantity = next; body = { id: itemId, quantity } }
      } else { status = 404; body = { error: 'unexpected_fixture_route' } }
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    })().catch(error => { serverError = error; response.writeHead(500).end() })
  })
  stripe.listen(0, '127.0.0.1'); await once(stripe, 'listening')
  const stripeAddress = stripe.address()
  assert.ok(stripeAddress && typeof stripeAddress === 'object')
  const transport = globalThis.fetch
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.origin === 'https://api.stripe.com') return transport(new URL(url.pathname + url.search, `http://127.0.0.1:${stripeAddress.port}`), init)
    assert.equal(url.origin, origin, 'only the real local application and Stripe HTTP fixture may receive traffic')
    return transport(input, init)
  }) as typeof fetch
  t.after(async () => { globalThis.fetch = transport; stripe.closeAllConnections(); await new Promise<void>(resolve => stripe.close(() => resolve())); assert.ifError(serverError) })
  const startApplication = async () => {
    const compiled = process.env.MIKKA_SEAT_HTTP_COMPILED_ENTRY
    if (compiled) {
      assert.equal(resolve(compiled), resolve('.output/server/mikka-entry.mjs'))
      assert.match(process.env.MIKKA_TEST_DEPLOYMENT_SHA ?? '', /^[a-f0-9]{40}$/)
    }
    const args = compiled
      ? ['--import', './tests/fixtures/seat-stripe-http.mjs', './scripts/start-app.mjs']
      : ['--import', './tests/support/server-only.mjs', '--import', 'tsx', '--import', './tests/fixtures/seat-stripe-http.mjs', './tests/fixtures/seat-application-http.mts']
    applicationOutput = ''
    application = spawn(process.execPath, args, { cwd: process.cwd(), env: { ...process.env,
      PORT: String(address.port), HOST: '127.0.0.1', NITRO_HOST: '127.0.0.1', NITRO_PORT: String(address.port),
      MIKKA_SEAT_STRIPE_FIXTURE: `http://127.0.0.1:${stripeAddress.port}` }, stdio: ['ignore', 'pipe', 'pipe'] })
    application.stdout!.on('data', chunk => { applicationOutput = (applicationOutput + chunk.toString()).slice(-8000) })
    application.stderr!.on('data', chunk => { applicationOutput = (applicationOutput + chunk.toString()).slice(-8000) })
    const deadline = Date.now() + 30_000
    while (Date.now() < deadline) {
      if (application.exitCode !== null) throw new Error(`Application exited ${application.exitCode}: ${applicationOutput}`)
      let response: Response | undefined
      try { response = await transport(origin + '/mikka/api/version', { signal: AbortSignal.timeout(1000) }) }
      catch { /* The real listener has not bound its socket yet. */ }
      if (response?.ok) {
        const version = await response.json()
        if (compiled) assert.equal(version.build, process.env.MIKKA_TEST_DEPLOYMENT_SHA)
        t.diagnostic(`${compiled ? 'compiled' : 'source'} application PID ${application.pid}; build ${version.build || '(source)'}`)
        return application.pid
      }
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    throw new Error(`Application readiness failed: ${applicationOutput}`)
  }
  const firstPid = await startApplication()
  const { applyStripeEvent } = await import('../lib/billing/service')
  await applyStripeEvent({ id: `evt_${randomUUID()}`, type: 'customer.subscription.created', data: { object: { id: subId, metadata: { workspaceId: ws.id } } } })
  const rpc = async (credentials: string, userId = member, status = 'suspended', workspaceId = ws.id) => {
    const response = await fetch(origin + '/mikka/api/rpc', { method: 'POST', headers: {
      origin, cookie: credentials, 'content-type': 'application/json', 'x-mikka-rpc': '1', 'x-mikka-locale': 'en',
    }, body: JSON.stringify({ version: DESKTOP_RPC_VERSION, action: 'workspace.updateWorkspaceMember', args: [{ workspaceId, userId, role: userId === owner ? 'admin' : 'member', status }] }) })
    return { status: response.status, body: await response.json() }
  }
  const cron = (secret?: string) => fetch(origin + '/mikka/api/cron/audit-retention', { headers: secret ? { authorization: `Bearer ${secret}` } : {} })
  const access = () => fetch(`${origin}/mikka/api/workspaces/${ws.id}/governance`, { headers: { cookie: memberCookie } })
  await t.test('signed sessions preserve anonymous, member, foreign-tenant and last-admin refusals', async () => {
    const anonymous = await rpc('')
    assert.equal(anonymous.status, 401)
    for (const credentials of [memberCookie, foreignCookie]) {
      const result = await rpc(credentials)
      assert.deepEqual(result, { status: 200, body: { version: DESKTOP_RPC_VERSION, ok: true,
        result: { ok: false, error: en.Errors.workspaceAccessDenied } } })
    }
    const lastAdmin = await rpc(ownerCookie, owner)
    assert.deepEqual(lastAdmin, { status: 200, body: { version: DESKTOP_RPC_VERSION, ok: true,
      result: { ok: false, error: en.Errors.workspaceLastAdmin } } })
    assert.equal((await fixture.query('SELECT status FROM mikka_workspace_members WHERE "workspaceId"=$1 AND "userId"=$2', [ws.id, member])).rows[0].status, 'active')
    assert.equal((await fixture.query('SELECT status FROM mikka_workspace_members WHERE "workspaceId"=$1 AND "userId"=$2', [ws.id, owner])).rows[0].status, 'active')
    assert.equal((await fixture.query('SELECT count(*)::int AS intents FROM mikka_governance_member_outbox WHERE "workspaceId"=$1', [ws.id])).rows[0].intents, 0)
    assert.equal(writes.length, 0)
  })
  await t.test('owner suspension commits access revocation and a pending bill despite Stripe 503', async () => {
    const result = await rpc(ownerCookie)
    assert.equal(result.status, 200)
    assert.equal(result.body.ok, true)
    assert.equal(result.body.result?.error, undefined)
    assert.equal((await access()).status, 403)
    assert.equal((await fixture.query('SELECT status FROM mikka_workspace_members WHERE "workspaceId"=$1 AND "userId"=$2', [ws.id, member])).rows[0].status, 'suspended')
    assert.equal((await fixture.query('SELECT "billingDeliveredAt" FROM mikka_governance_member_outbox WHERE "workspaceId"=$1 AND "userId"=$2', [ws.id, member])).rows[0].billingDeliveredAt, null)
    assert.notEqual((await fixture.query('SELECT "archivedAt" FROM bots WHERE id=$1', [bot])).rows[0].archivedAt, null)
    assert.equal(writes.length, 1)
    assert.equal(quantity, 2)
  })
  await t.test('the cron secret and persisted retry delay guard the real recovery route', async () => {
    assert.equal((await cron()).status, 401)
    assert.equal((await cron('incorrect')).status, 401)
    assert.equal((await cron(env.CRON_SECRET)).status, 200)
    assert.equal(writes.length, 1)
    fail = false
    await stopApplication()
    assert.notEqual(await startApplication(), firstPid, 'recovery must use a new application process with no in-memory seat state')
    await fixture.query(`UPDATE mikka_governance_member_outbox SET "billingLastAttemptAt"=now()-interval '31 seconds' WHERE "workspaceId"=$1`, [ws.id])
    const recovered = await cron(env.CRON_SECRET)
    assert.equal(recovered.status, 200)
    assert.equal(quantity, 1)
    assert.equal((await fixture.query('SELECT seats FROM workspace_billing WHERE "workspaceId"=$1', [ws.id])).rows[0].seats, 1)
    assert.notEqual((await fixture.query('SELECT "billingDeliveredAt" FROM mikka_governance_member_outbox WHERE "workspaceId"=$1 AND "userId"=$2', [ws.id, member])).rows[0].billingDeliveredAt, null)
    assert.equal(writes[1].key, writes[0].key)
    assert.equal((await access()).status, 403)
    assert.equal((await cron(env.CRON_SECRET)).status, 200)
    assert.equal(writes.length, 2)
  })
  await t.test('a new authorized restoration gets its own proration while the foreign workspace stays unchanged', async () => {
    const result = await rpc(ownerCookie, member, 'active')
    assert.equal(result.status, 200)
    assert.equal(result.body.result?.error, undefined)
    assert.equal(quantity, 2)
    assert.equal((await access()).status, 200)
    assert.equal((await fixture.query('SELECT "archivedAt" FROM bots WHERE id=$1', [bot])).rows[0].archivedAt, null)
    assert.equal(writes.length, 3)
    assert.notEqual(writes[2].key, writes[1].key)
    assert.equal((await fixture.query('SELECT count(*)::int AS members FROM mikka_workspace_members WHERE "workspaceId"=$1', [other.id])).rows[0].members, 1)
    assert.equal((await fixture.query('SELECT count(*)::int AS pending FROM mikka_governance_member_outbox WHERE "workspaceId"=$1 AND "billingDeliveredAt" IS NULL', [ws.id])).rows[0].pending, 0)
  })
  await t.test('a signed late provider observation survives restart and repairs seats once through the existing maintenance route', async () => {
    // Model a completed provider-side write after the sender has gone away.
    // Delivery is explicit: this does not claim recovery if no webhook arrives.
    quantity = 1
    const eventId = `evt_late_http_${suffix}`
    const payload = JSON.stringify({ id: eventId, type: 'customer.subscription.updated',
      data: { object: { id: subId, metadata: { workspaceId: ws.id } } } })
    const timestamp = Math.floor(Date.now() / 1000)
    const signature = createHmac('sha256', env.STRIPE_WEBHOOK_SECRET).update(`${timestamp}.${payload}`).digest('hex')
    const webhook = (valid = true) => fetch(origin + '/mikka/api/billing/stripe', {
      method: 'POST', headers: { 'content-type': 'application/json',
        'stripe-signature': `t=${timestamp},v1=${valid ? signature : '0'.repeat(64)}` }, body: payload,
    })
    const pending = () => fixture.query('SELECT operation,"deliveredAt" IS NOT NULL AS lifecycle FROM mikka_governance_member_outbox WHERE "workspaceId"=$1 AND "billingDeliveredAt" IS NULL', [ws.id])
    const before = writes.length
    const refused = await webhook(false)
    assert.equal(refused.status, 400); await refused.body?.cancel()
    assert.equal((await fixture.query('SELECT 1 FROM stripe_webhook_events WHERE id=$1', [eventId])).rowCount, 0)
    assert.equal((await pending()).rowCount, 0)
    const accepted = await webhook()
    assert.equal(accepted.status, 200); assert.deepEqual(await accepted.json(), { received: true })
    assert.deepEqual((await fixture.query('SELECT "seatObservation","deliveredAt" IS NOT NULL AS delivered FROM billing_entitlement_outbox WHERE "eventId"=$1', [eventId])).rows,
      [{ seatObservation: { priceId: 'price_seat_http', quantity: 1 }, delivered: true }])
    assert.deepEqual((await pending()).rows, [{ operation: 'seat_sync', lifecycle: true }])
    const duplicate = await webhook()
    assert.equal(duplicate.status, 200); await duplicate.body?.cancel()
    assert.equal((await pending()).rowCount, 1)
    assert.equal(writes.length, before, 'webhook durably accepts the receipt without performing the provider mutation')
    await stopApplication()
    await startApplication()
    const recovered = await cron(env.CRON_SECRET)
    assert.equal(recovered.status, 200); await recovered.body?.cancel()
    assert.equal(quantity, 2)
    assert.equal((await fixture.query('SELECT seats FROM workspace_billing WHERE "workspaceId"=$1', [ws.id])).rows[0].seats, 2)
    assert.equal((await pending()).rowCount, 0)
    assert.equal(writes.length, before + 1)
    assert.match(writes.at(-1)!.key, /^member-seat:[0-9a-f-]{36}$/)
    const repeated = await webhook()
    assert.equal(repeated.status, 200); await repeated.body?.cancel()
    const quiet = await cron(env.CRON_SECRET)
    assert.equal(quiet.status, 200); await quiet.body?.cancel()
    assert.equal(writes.length, before + 1)
    assert.equal((await pending()).rowCount, 0)
    assert.deepEqual((await fixture.query('SELECT "seatObservation" FROM billing_entitlement_outbox WHERE "eventId"=$1', [eventId])).rows,
      [{ seatObservation: { priceId: 'price_seat_http', quantity: 1 } }], 'provider recovery cannot rewrite the immutable receipt observation')
  })
})

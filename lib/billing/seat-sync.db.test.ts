import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { promisify } from 'node:util'
import { readFile } from 'node:fs/promises'
import test, { type TestContext } from 'node:test'
import { Pool } from 'pg'
import { dbUrl, seedBot, seedUser, seedWorkspace } from '../../tests/support/workspace-admin-db'

type StripeRequestRecord = { method: string; path: string; body: URLSearchParams | null; idempotencyKey: string | null }

const PRICE_PRO = 'price_res_pro_multi'
const PRICE_TEAM = 'price_res_team_multi'
const PRICE_ENT = 'price_res_ent_multi'

const STRIPE_PRICES: Record<string, Record<string, unknown>> = {
  [PRICE_PRO]: {
    id: PRICE_PRO,
    active: true,
    currency: 'usd',
    type: 'recurring',
    billing_scheme: 'per_unit',
    unit_amount: 2000,
    recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
    metadata: { mikka_billing_model: 'resource_v1', mikka_plan: 'pro', mikka_pricing_model: 'at_cost_v1', mikka_seat_model: 'per_workspace' },
  },
  [PRICE_TEAM]: {
    id: PRICE_TEAM,
    active: true,
    currency: 'usd',
    type: 'recurring',
    billing_scheme: 'per_unit',
    unit_amount: 2500,
    recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
    metadata: { mikka_billing_model: 'resource_v1', mikka_plan: 'pro', mikka_pricing_model: 'at_cost_v1', mikka_seat_model: 'per_seat' },
  },
  [PRICE_ENT]: {
    id: PRICE_ENT,
    active: true,
    currency: 'usd',
    type: 'recurring',
    billing_scheme: 'per_unit',
    unit_amount: 6000,
    recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
    metadata: { mikka_billing_model: 'resource_v1', mikka_plan: 'enterprise', mikka_pricing_model: 'at_cost_v1', mikka_seat_model: 'per_seat' },
  },
}

const TEST_ENV = {
  MIKKA_EDITION: 'cloud',
  BETTER_AUTH_URL: 'https://mikka.test',
  MIKKA_APP_ORIGIN: 'https://mikka.test',
  STRIPE_SECRET_KEY: 'sk_test_multi_plan_seat_sync',
  STRIPE_WEBHOOK_SECRET: 'whsec_test_multi_plan_seat_sync',
  STRIPE_PRO_RESOURCE_PRICE_ID: PRICE_PRO,
  STRIPE_TEAM_RESOURCE_PRICE_ID: PRICE_TEAM,
  STRIPE_ENTERPRISE_RESOURCE_PRICE_ID: PRICE_ENT,
}

test('multi-plan Stripe checkout/webhooks, org per_seat quantity, and event-driven seat synchronization', { skip: !dbUrl }, async t => {
  const fixture = new Pool({ connectionString: dbUrl })
  t.after(() => fixture.end())

  const { pool } = await import('@/lib/db')
  const { workspacePool } = await import('@/lib/workspace-db')
  t.after(() => Promise.allSettled([pool.end(), workspacePool.end()]))

  const { applyStripeEvent, planCheckoutUrl } = await import('./service')
  const { activeSeatCountForBillingAccount, syncPerSeatSubscriptionForOrganization, syncPerSeatSubscriptionForWorkspace, syncPerSeatSubscriptionQuantity } = await import('./seat-sync')
  const { createOrganization, attachOrganizationWorkspace, addOrganizationMember, removeOrganizationMember } = await import('@/lib/governance/organizations')
  const { setOrganizationBillingAccount } = await import('./organization-account')
  const { removeMember } = await import('@/lib/workspace-admin/members')

  const makeMockStripe = (options: {
    subscriptions?: Map<string, { id: string; customer: string; status: string; workspaceId: string; priceId: string; itemId: string; quantity: number }>
    failItemUpdate?: boolean
  } = {}) => {
    const requests: StripeRequestRecord[] = []
    const subscriptions = options.subscriptions ?? new Map()
    const sessions = new Map<string, {
      id: string
      mode: string
      status: 'open' | 'complete' | 'expired'
      customer: string
      client_reference_id: string
      metadata: Record<string, string>
      expires_at: number
      url: string | null
    }>()
    let sessionSeq = 0
    let customerSeq = 0

    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const path = url.pathname.replace(/^\/v1\//, '')
      const method = (init?.method ?? 'GET').toUpperCase()
      const body = typeof init?.body === 'string' ? new URLSearchParams(init.body) : null
      requests.push({ method, path, body, idempotencyKey: new Headers(init?.headers).get('idempotency-key') })

      if (method === 'GET' && path.startsWith('prices/')) {
        const priceId = decodeURIComponent(path.slice('prices/'.length))
        const price = STRIPE_PRICES[priceId]
        return price ? Response.json(price) : Response.json({ error: 'not_found' }, { status: 404 })
      }
      if (method === 'POST' && path === 'customers') {
        customerSeq += 1
        return Response.json({ id: `cus_multi_${customerSeq}_${randomUUID().slice(0, 8)}` })
      }
      if (method === 'GET' && path === 'subscriptions') {
        return Response.json({ has_more: false, data: [] })
      }
      if (method === 'POST' && path === 'checkout/sessions') {
        sessionSeq += 1
        const sessionId = `cs_multi_${sessionSeq}_${randomUUID().slice(0, 8)}`
        const session = {
          id: sessionId,
          mode: 'subscription',
          status: 'open' as const,
          customer: body?.get('customer') ?? '',
          client_reference_id: body?.get('client_reference_id') ?? '',
          metadata: {
            workspaceId: body?.get('metadata[workspaceId]') ?? '',
            billingModel: body?.get('metadata[billingModel]') ?? '',
            checkoutRequestId: body?.get('metadata[checkoutRequestId]') ?? '',
          },
          expires_at: Number(body?.get('expires_at')),
          url: `https://checkout.stripe.com/c/pay/${sessionId}`,
        }
        sessions.set(sessionId, session)
        return Response.json(session)
      }
      if (method === 'GET' && path.startsWith('checkout/sessions/')) {
        const sessionId = decodeURIComponent(path.slice('checkout/sessions/'.length))
        const session = sessions.get(sessionId)
        return session ? Response.json(session) : Response.json({ error: 'not_found' }, { status: 404 })
      }
      if (method === 'POST' && path.startsWith('checkout/sessions/') && path.endsWith('/expire')) {
        const sessionId = decodeURIComponent(path.slice('checkout/sessions/'.length, -'/expire'.length))
        const session = sessions.get(sessionId)
        if (!session) return Response.json({ error: 'not_found' }, { status: 404 })
        if (session.status !== 'open') return Response.json({ error: 'not_open' }, { status: 400 })
        session.status = 'expired'
        session.expires_at = Math.floor(Date.now() / 1000)
        session.url = null
        return Response.json(session)
      }
      if (method === 'GET' && path.startsWith('subscriptions/')) {
        const subId = decodeURIComponent(path.slice('subscriptions/'.length))
        const sub = subscriptions.get(subId)
        if (!sub) return Response.json({ error: 'not_found' }, { status: 404 })
        const nowSec = Math.floor(Date.now() / 1000)
        return Response.json({
          id: sub.id,
          customer: sub.customer,
          status: sub.status,
          current_period_end: nowSec + 30 * 86_400,
          metadata: { workspaceId: sub.workspaceId, billingModel: 'resource_v1' },
          items: {
            data: [{
              id: sub.itemId,
              quantity: sub.quantity,
              current_period_end: nowSec + 30 * 86_400,
              price: { id: sub.priceId, nickname: sub.priceId },
            }],
          },
          latest_invoice: {
            id: `in_${sub.id}`,
            customer: sub.customer,
            subscription: sub.id,
            status: 'paid',
            amount_paid: (STRIPE_PRICES[sub.priceId].unit_amount as number) * sub.quantity,
            currency: 'usd',
            billing_reason: 'subscription_create',
            payment_intent: `pi_${sub.id}`,
            lines: {
              has_more: false,
              data: [{
                price: { id: sub.priceId },
                quantity: sub.quantity,
                period: { start: nowSec - 60, end: nowSec + 30 * 86_400 },
              }],
            },
          },
        })
      }
      if (method === 'GET' && path.startsWith('payment_intents/')) {
        const piId = decodeURIComponent(path.slice('payment_intents/'.length))
        const subId = piId.startsWith('pi_') ? piId.slice(3) : ''
        const sub = subscriptions.get(subId)
        const amount = sub ? (STRIPE_PRICES[sub.priceId].unit_amount as number) * sub.quantity : 2000
        return Response.json({ id: piId, amount_received: amount, currency: 'usd', latest_charge: null })
      }
      if (method === 'GET' && path === 'invoice_payments') {
        return Response.json({ has_more: false, data: [] })
      }
      if (method === 'POST' && path.startsWith('subscription_items/')) {
        if (options.failItemUpdate) return Response.json({ error: 'stripe_unavailable' }, { status: 503 })
        const itemId = decodeURIComponent(path.slice('subscription_items/'.length))
        const nextQty = Number(body?.get('quantity'))
        for (const sub of subscriptions.values()) {
          if (sub.itemId === itemId) sub.quantity = nextQty
        }
        return Response.json({ id: itemId, quantity: nextQty })
      }
      return Response.json({ error: `unexpected ${method} ${path}` }, { status: 404 })
    }) as unknown as typeof fetch

    return { fetchImpl, requests, subscriptions, sessions }
  }

  const serveStripe = async (context: TestContext, fetchImpl: typeof fetch) => {
    let serverError: unknown
    const server = createServer((request, response) => {
      void (async () => {
        const chunks: Buffer[] = []
        for await (const chunk of request) chunks.push(Buffer.from(chunk))
        const result = await fetchImpl(`https://api.stripe.com${request.url}`, {
          method: request.method, headers: { 'idempotency-key': String(request.headers['idempotency-key'] ?? '') },
          ...(chunks.length ? { body: Buffer.concat(chunks).toString() } : {}),
        })
        response.writeHead(result.status, Object.fromEntries(result.headers)).end(await result.text())
      })().catch(error => { serverError = error; response.writeHead(500).end() })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    context.after(async () => {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
      assert.ifError(serverError)
    })
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    const origin = `http://127.0.0.1:${address.port}`
    const http = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      assert.equal(url.origin, 'https://api.stripe.com')
      return fetch(new URL(url.pathname + url.search, origin), init)
    }) as typeof fetch
    return { origin, http }
  }

  // Separate processes share only durable PG state and the HTTP provider.
  const launchSeatProcess = (phase: 'remove' | 'recover' | 'suspend' | 'restore' | 'busy', origin: string, workspaceId: string, ownerId: string, memberId: string) => {
    const child = `
      import assert from 'node:assert/strict'
      const [phase, origin, workspaceId, ownerId, memberId] = process.argv.slice(1)
      const transport = globalThis.fetch
      globalThis.fetch = (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input))
        assert.equal(url.origin, 'https://api.stripe.com', 'Only the Stripe fixture may receive HTTP')
        return transport(new URL(url.pathname + url.search, origin), init)
      }
      const { pool } = await import('./lib/db/index.ts')
      const { workspacePool } = await import('./lib/workspace-db.ts')
      try {
        if (phase === 'remove') {
          const { removeMember } = await import('./lib/workspace-admin/members.ts')
          assert.equal((await removeMember(ownerId, workspaceId, memberId)).removed, true)
        } else if (phase === 'suspend' || phase === 'restore') {
          const { workspaceDb } = await import('./lib/workspace-db.ts')
          const { requireWorkspace } = await import('./lib/workspace-access.ts')
          const { updateHumanMembership } = await import('./lib/governance/member-admission.ts')
          const { drainMemberLifecycleOutbox } = await import('./lib/governance/member-outbox.ts')
          await workspaceDb.transaction(async tx => {
            await requireWorkspace(tx, workspaceId, ownerId, true)
            await updateHumanMembership(tx, { workspaceId, userId: memberId, role: 'member', status: phase === 'suspend' ? 'suspended' : 'active' })
          })
          await drainMemberLifecycleOutbox(workspaceId, memberId)
        } else if (phase === 'busy') {
          const { syncPerSeatSubscriptionQuantity } = await import('./lib/billing/seat-sync.ts')
          await assert.rejects(() => syncPerSeatSubscriptionQuantity(workspaceId), /billing_seat_sync_busy/)
        } else {
          const { maintainEnterpriseGovernance } = await import('./lib/enterprise/maintenance.ts')
          await maintainEnterpriseGovernance()
        }
        console.log('seat-recovery-pid:' + process.pid)
      } finally { await Promise.all([pool.end(), workspacePool.end()]) }
    `
    return promisify(execFile)(process.execPath, [
        '--import', './tests/support/server-only.mjs', '--import', 'tsx', '--input-type=module',
        '--eval', child, phase, origin, workspaceId, ownerId, memberId,
      ], {
        cwd: process.cwd(), timeout: 60_000, maxBuffer: 1 << 20,
        env: { PATH: process.env.PATH, NODE_ENV: 'test', ...TEST_ENV,
          E2E_DATABASE_URL: dbUrl, MIKKA_DATABASE_URL: dbUrl, DATABASE_URL: dbUrl,
          REQUIRE_DB: '1', MIKKA_LOCAL_TEST_ACCOUNTS: '1',
          BETTER_AUTH_SECRET: 'synthetic-seat-recovery-secret-00000000000000', WORKSPACE_SECRETS_KEY: '5'.repeat(64) },
      })
  }

  const makeBillingRetryDue = (workspaceId: string) => fixture.query(
    'UPDATE mikka_governance_member_outbox SET "billingLastAttemptAt"=now()-interval \'31 seconds\' WHERE "workspaceId"=$1 AND "billingDeliveredAt" IS NULL', [workspaceId])

  // 1) Multi-plan Checkout + Webhook (Pro per_workspace, Enterprise per_seat, reject unconfigured/non-string price)
  await t.test('multi-plan Checkout selects requested price and webhooks grant entitlements for Pro and Enterprise', async () => {
    const ownerId = await seedUser(fixture, 'multi-plan-owner')
    const memberId = await seedUser(fixture, 'multi-plan-member')
    const proWs = await seedWorkspace(fixture, ownerId, [
      { userId: ownerId, role: 'admin' },
      { userId: memberId, role: 'member' },
    ])
    const entWs = await seedWorkspace(fixture, ownerId, [
      { userId: ownerId, role: 'admin' },
      { userId: memberId, role: 'member' },
    ])
    const stripe = makeMockStripe()

    await assert.rejects(
      () => planCheckoutUrl(ownerId, proWs.id, 'https://mikka.test/settings', stripe.fetchImpl, TEST_ENV, 'price_unknown_999'),
      { code: 'billingResourcePlanUnavailable' },
    )
    await assert.rejects(
      () => planCheckoutUrl(ownerId, proWs.id, 'https://mikka.test/settings', stripe.fetchImpl, TEST_ENV, 123 as unknown as string),
      { code: 'billingResourcePlanUnavailable' },
    )

    const proCheckout = await planCheckoutUrl(ownerId, proWs.id, 'https://mikka.test/settings', stripe.fetchImpl, TEST_ENV, PRICE_PRO)
    assert.ok(proCheckout.url.startsWith('https://checkout.stripe.com/'))
    const proSessionReq = stripe.requests.find(r => r.method === 'POST' && r.path === 'checkout/sessions' && r.body?.get('metadata[workspaceId]') === proWs.id)
    assert.equal(proSessionReq?.body?.get('line_items[0][price]'), PRICE_PRO)
    assert.equal(proSessionReq?.body?.get('line_items[0][quantity]'), '1')

    const entCheckout = await planCheckoutUrl(ownerId, entWs.id, 'https://mikka.test/settings', stripe.fetchImpl, TEST_ENV, PRICE_ENT)
    assert.ok(entCheckout.url.startsWith('https://checkout.stripe.com/'))
    const entSessionReq = stripe.requests.find(r => r.method === 'POST' && r.path === 'checkout/sessions' && r.body?.get('metadata[workspaceId]') === entWs.id)
    assert.equal(entSessionReq?.body?.get('line_items[0][price]'), PRICE_ENT)
    assert.equal(entSessionReq?.body?.get('line_items[0][quantity]'), '2')

    const proCustomer = (await fixture.query<{ stripeCustomerId: string }>('SELECT "stripeCustomerId" FROM workspace_billing WHERE "workspaceId"=$1', [proWs.id])).rows[0].stripeCustomerId
    const entCustomer = (await fixture.query<{ stripeCustomerId: string }>('SELECT "stripeCustomerId" FROM workspace_billing WHERE "workspaceId"=$1', [entWs.id])).rows[0].stripeCustomerId

    const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
    const proSubId = `sub_pro_${suffix}`
    const entSubId = `sub_ent_${suffix}`
    stripe.subscriptions.set(proSubId, {
      id: proSubId, customer: proCustomer, status: 'active', workspaceId: proWs.id,
      priceId: PRICE_PRO, itemId: `si_pro_${suffix}`, quantity: 1,
    })
    stripe.subscriptions.set(entSubId, {
      id: entSubId, customer: entCustomer, status: 'active', workspaceId: entWs.id,
      priceId: PRICE_ENT, itemId: `si_ent_${suffix}`, quantity: 2,
    })

    await applyStripeEvent(
      { id: `evt_${randomUUID()}`, type: 'customer.subscription.created', data: { object: { id: proSubId, metadata: { workspaceId: proWs.id } } } },
      { env: TEST_ENV, fetchImpl: stripe.fetchImpl },
    )
    await applyStripeEvent(
      { id: `evt_${randomUUID()}`, type: 'customer.subscription.created', data: { object: { id: entSubId, metadata: { workspaceId: entWs.id } } } },
      { env: TEST_ENV, fetchImpl: stripe.fetchImpl },
    )

    const { rows: [proRow] } = await fixture.query<{ billingPlan: string; seats: number; stripePriceId: string }>(
      'SELECT "billingPlan",seats,"stripePriceId" FROM workspace_billing WHERE "workspaceId"=$1',
      [proWs.id],
    )
    assert.deepEqual(proRow, { billingPlan: 'pro', seats: 1, stripePriceId: PRICE_PRO })

    const { rows: [entRow] } = await fixture.query<{ billingPlan: string; seats: number; stripePriceId: string }>(
      'SELECT "billingPlan",seats,"stripePriceId" FROM workspace_billing WHERE "workspaceId"=$1',
      [entWs.id],
    )
    assert.deepEqual(entRow, { billingPlan: 'enterprise', seats: 2, stripePriceId: PRICE_ENT })

    // per_workspace Pro plan is untouched by seat sync even with 2 active members.
    const proSync = await syncPerSeatSubscriptionQuantity(proWs.id, { env: TEST_ENV, fetchImpl: stripe.fetchImpl })
    assert.deepEqual(proSync, { synced: false, reason: 'not_per_seat' })
    assert.equal(stripe.requests.filter(r => r.method === 'POST' && r.path.startsWith('subscription_items/')).length, 0)
  })

  // 2) Switching plans or seat count expires prior open Stripe Checkout Session cleanly instead of throwing billingCheckoutPending.
  await t.test('switching plan or seat count expires prior open Checkout Session and opens a fresh session', async () => {
    const ownerId = await seedUser(fixture, 'switch-plan-owner')
    const memberId = await seedUser(fixture, 'switch-plan-member')
    const ws = await seedWorkspace(fixture, ownerId, [{ userId: ownerId, role: 'admin' }])
    const stripe = makeMockStripe()

    const first = await planCheckoutUrl(ownerId, ws.id, 'https://mikka.test/settings', stripe.fetchImpl, TEST_ENV, PRICE_PRO)
    const firstSessionId = [...stripe.sessions.keys()][0]
    assert.equal(stripe.sessions.get(firstSessionId)?.status, 'open')

    // Re-requesting the same plan reuses the open session without expiring it.
    const repeat = await planCheckoutUrl(ownerId, ws.id, 'https://mikka.test/settings', stripe.fetchImpl, TEST_ENV, PRICE_PRO)
    assert.equal(repeat.url, first.url)
    assert.equal(stripe.requests.filter(r => r.path.endsWith('/expire')).length, 0)

    // Switching from Pro to Team expires the open Pro session and returns a fresh Team session.
    const switched = await planCheckoutUrl(ownerId, ws.id, 'https://mikka.test/settings', stripe.fetchImpl, TEST_ENV, PRICE_TEAM)
    assert.notEqual(switched.url, first.url)
    assert.equal(stripe.sessions.get(firstSessionId)?.status, 'expired')
    const teamReq = stripe.requests.filter(r => r.method === 'POST' && r.path === 'checkout/sessions').at(-1)
    assert.equal(teamReq?.body?.get('line_items[0][price]'), PRICE_TEAM)
    assert.equal(teamReq?.body?.get('line_items[0][quantity]'), '1')
    const teamSessionId = [...stripe.sessions.keys()][1]

    // Adding a 2nd active member invalidates the stale quantity=1 Team session and opens quantity=2.
    const { workspaceDb } = await import('@/lib/workspace-db')
    const { workspaceMembers } = await import('@/lib/db/workspace-schema')
    await workspaceDb.insert(workspaceMembers).values({
      workspaceId: ws.id,
      userId: memberId,
      name: 'Switch Plan Member',
      email: `switch-member-${memberId}@example.com`,
      role: 'member',
      status: 'active',
    })
    const resized = await planCheckoutUrl(ownerId, ws.id, 'https://mikka.test/settings', stripe.fetchImpl, TEST_ENV, PRICE_TEAM)
    assert.notEqual(resized.url, switched.url)
    assert.equal(stripe.sessions.get(teamSessionId)?.status, 'expired')
    const resizedReq = stripe.requests.filter(r => r.method === 'POST' && r.path === 'checkout/sessions').at(-1)
    assert.equal(resizedReq?.body?.get('line_items[0][price]'), PRICE_TEAM)
    assert.equal(resizedReq?.body?.get('line_items[0][quantity]'), '2')
  })

  // 3) Organization per_seat Checkout counts distinct union of active organizationMembers & attached workspaceMembers
  //    and syncPerSeatSubscriptionForOrganization syncs adds/removals with exact proration behavior.
  await t.test('organization per_seat checkout counts org+attached workspace union and syncs Stripe subscription seats', async () => {
    const ownerId = await seedUser(fixture, 'org-seat-owner')
    const memberA = await seedUser(fixture, 'org-seat-a')
    const memberB = await seedUser(fixture, 'org-seat-b')
    const memberC = await seedUser(fixture, 'org-seat-c')
    const localOnlyMember = await seedUser(fixture, 'org-seat-local-only')

    const billingWs = await seedWorkspace(fixture, ownerId, [{ userId: ownerId, role: 'admin' }])
    const engineeringWs = await seedWorkspace(fixture, ownerId, [
      { userId: ownerId, role: 'admin' },
      { userId: memberA, role: 'member' },
      { userId: memberB, role: 'member' },
      { userId: localOnlyMember, role: 'member' },
    ])

    const org = await createOrganization(
      { id: ownerId, name: 'Org Owner', email: `org-owner-${ownerId}@example.com` },
      { name: `Seat Sync Org ${randomUUID().slice(0, 6)}` },
    )
    await attachOrganizationWorkspace(org.id, billingWs.id, ownerId)
    await attachOrganizationWorkspace(org.id, engineeringWs.id, ownerId)
    await addOrganizationMember(org.id, ownerId, { userId: memberA, role: 'member' })
    await addOrganizationMember(org.id, ownerId, { userId: memberB, role: 'member' })
    await setOrganizationBillingAccount(ownerId, org.id, billingWs.id)

    // Union counts owner + memberA + memberB + localOnlyMember (pre-existing workspace member not yet in organization_members) = 4!
    const count = await activeSeatCountForBillingAccount(billingWs.id)
    assert.deepEqual(count, { scope: 'organization', organizationId: org.id, activeMembers: 4, seats: 4 })

    const stripe = makeMockStripe()
    await planCheckoutUrl(ownerId, billingWs.id, 'https://mikka.test/settings', stripe.fetchImpl, TEST_ENV, PRICE_TEAM)
    const sessionReq = stripe.requests.find(r => r.method === 'POST' && r.path === 'checkout/sessions')
    assert.equal(sessionReq?.body?.get('line_items[0][price]'), PRICE_TEAM)
    assert.equal(sessionReq?.body?.get('line_items[0][quantity]'), '4', 'Organization per_seat Checkout must bill distinct union of Org and attached workspace active members')

    const customerId = (await fixture.query<{ stripeCustomerId: string }>('SELECT "stripeCustomerId" FROM workspace_billing WHERE "workspaceId"=$1', [billingWs.id])).rows[0].stripeCustomerId
    const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
    const orgSubId = `sub_org_${suffix}`
    const orgItemId = `si_org_${suffix}`
    stripe.subscriptions.set(orgSubId, {
      id: orgSubId, customer: customerId, status: 'active', workspaceId: billingWs.id,
      priceId: PRICE_TEAM, itemId: orgItemId, quantity: 4,
    })
    await applyStripeEvent(
      { id: `evt_${randomUUID()}`, type: 'customer.subscription.created', data: { object: { id: orgSubId, metadata: { workspaceId: billingWs.id } } } },
      { env: TEST_ENV, fetchImpl: stripe.fetchImpl },
    )

    // Add 5th active org member -> always_invoice on seat increase.
    await addOrganizationMember(org.id, ownerId, { userId: memberC, role: 'member' })
    await syncPerSeatSubscriptionForOrganization(org.id, { env: TEST_ENV, fetchImpl: stripe.fetchImpl })
    const increaseReq = stripe.requests.filter(r => r.method === 'POST' && r.path === `subscription_items/${orgItemId}`).at(-1)
    assert.equal(increaseReq?.body?.get('quantity'), '5')
    assert.equal(increaseReq?.body?.get('proration_behavior'), 'always_invoice')
    assert.equal((await fixture.query<{ seats: number }>('SELECT seats FROM workspace_billing WHERE "workspaceId"=$1', [billingWs.id])).rows[0].seats, 5)

    // Unchanged repeat sync is a zero-POST no-op.
    const postCountBefore = stripe.requests.filter(r => r.method === 'POST' && r.path === `subscription_items/${orgItemId}`).length
    const noop = await syncPerSeatSubscriptionQuantity(billingWs.id, { env: TEST_ENV, fetchImpl: stripe.fetchImpl })
    assert.deepEqual(noop, { synced: false, reason: 'unchanged', seats: 5 })
    assert.equal(stripe.requests.filter(r => r.method === 'POST' && r.path === `subscription_items/${orgItemId}`).length, postCountBefore)

    // Remove org member -> create_prorations on seat decrease.
    await removeOrganizationMember(org.id, ownerId, memberC)
    await syncPerSeatSubscriptionForOrganization(org.id, { env: TEST_ENV, fetchImpl: stripe.fetchImpl })
    const decreaseReq = stripe.requests.filter(r => r.method === 'POST' && r.path === `subscription_items/${orgItemId}`).at(-1)
    assert.equal(decreaseReq?.body?.get('quantity'), '4')
    assert.equal(decreaseReq?.body?.get('proration_behavior'), 'create_prorations')
    assert.equal((await fixture.query<{ seats: number }>('SELECT seats FROM workspace_billing WHERE "workspaceId"=$1', [billingWs.id])).rows[0].seats, 4)

    const audits = (await fixture.query<{ action: string; metadata: { previousSeats: number; seats: number; prorationBehavior: string } }>(
      `SELECT action,metadata FROM workspace_audit_events WHERE "workspaceId"=$1 AND action='billing.seats_synced' ORDER BY "createdAt" ASC`,
      [billingWs.id],
    )).rows
    assert.deepEqual(audits.map(row => row.metadata), [
      { previousSeats: 4, seats: 5, prorationBehavior: 'always_invoice' },
      { previousSeats: 5, seats: 4, prorationBehavior: 'create_prorations' },
    ])
  })

  // 4) Non-designated Organization sync falls back to affected attached workspaces + transaction guard refuses in-tx Stripe calls.
  await t.test('undesignated org sync updates attached workspace subscriptions and refuses running inside workspaceDb.transaction', async () => {
    const { workspaceDb } = await import('@/lib/workspace-db')
    const ownerId = await seedUser(fixture, 'undesignated-org-owner')
    const memberId = await seedUser(fixture, 'undesignated-org-member')
    const ws = await seedWorkspace(fixture, ownerId, [
      { userId: ownerId, role: 'admin' },
      { userId: memberId, role: 'member' },
    ])
    const org = await createOrganization(
      { id: ownerId, name: 'Undesignated Owner', email: `undesignated-${ownerId}@example.com` },
      { name: `Undesignated Org ${randomUUID().slice(0, 6)}` },
    )
    await attachOrganizationWorkspace(org.id, ws.id, ownerId)
    await addOrganizationMember(org.id, ownerId, { userId: memberId, role: 'member' })

    const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
    const wsSubId = `sub_indep_${suffix}`
    const wsItemId = `si_indep_${suffix}`
    const stripe = makeMockStripe()
    stripe.subscriptions.set(wsSubId, {
      id: wsSubId, customer: `cus_indep_${suffix}`, status: 'active', workspaceId: ws.id,
      priceId: PRICE_TEAM, itemId: wsItemId, quantity: 2,
    })
    await applyStripeEvent(
      { id: `evt_${randomUUID()}`, type: 'customer.subscription.created', data: { object: { id: wsSubId, metadata: { workspaceId: ws.id } } } },
      { env: TEST_ENV, fetchImpl: stripe.fetchImpl },
    )

    // Calling syncPerSeatSubscriptionQuantity inside a workspaceDb transaction fails closed immediately.
    await assert.rejects(
      () => workspaceDb.transaction(() => syncPerSeatSubscriptionQuantity(ws.id, { env: TEST_ENV, fetchImpl: stripe.fetchImpl })),
      /billing_seat_sync_inside_transaction/,
    )

    // Removing the org member suspends them in ws; without an Org billing account, affectedWorkspaceIds syncs ws's own subscription.
    await removeOrganizationMember(org.id, ownerId, memberId)
    await syncPerSeatSubscriptionForOrganization(org.id, { env: TEST_ENV, fetchImpl: stripe.fetchImpl, affectedWorkspaceIds: [ws.id] })
    const itemReq = stripe.requests.filter(r => r.method === 'POST' && r.path === `subscription_items/${wsItemId}`).at(-1)
    assert.equal(itemReq?.body?.get('quantity'), '1')
    assert.equal(itemReq?.body?.get('proration_behavior'), 'create_prorations')
  })

  // 5) Workspace removeMember commits cleanly even when Stripe is returning 503.
  await t.test('Stripe outage during per_seat sync never breaks workspace member removal', async () => {
    const ownerId = await seedUser(fixture, 'ws-seat-outage-owner')
    const memberId = await seedUser(fixture, 'ws-seat-outage-member')
    const ws = await seedWorkspace(fixture, ownerId, [
      { userId: ownerId, role: 'admin' },
      { userId: memberId, role: 'member' },
    ])
    const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
    const customerId = `cus_outage_${suffix}`
    const outageSubId = `sub_outage_${suffix}`
    const stripe = makeMockStripe({ failItemUpdate: true })
    stripe.subscriptions.set(outageSubId, {
      id: outageSubId, customer: customerId, status: 'active', workspaceId: ws.id,
      priceId: PRICE_TEAM, itemId: `si_outage_${suffix}`, quantity: 2,
    })
    await applyStripeEvent(
      { id: `evt_${randomUUID()}`, type: 'customer.subscription.created', data: { object: { id: outageSubId, metadata: { workspaceId: ws.id } } } },
      { env: TEST_ENV, fetchImpl: stripe.fetchImpl },
    )

    // Remove member succeeds (with runtimeEnv unconfigured in default test env, and wrapper tolerates 503 explicitly).
    const removed = await removeMember(ownerId, ws.id, memberId)
    assert.equal(removed.removed, true)
    await assert.doesNotReject(() => syncPerSeatSubscriptionForWorkspace(ws.id, { env: TEST_ENV, fetchImpl: stripe.fetchImpl }))
    assert.equal((await activeSeatCountForBillingAccount(ws.id)).seats, 1)
  })

  await t.test('seat request migration preserves pending lifecycle rows when upgrading the preceding schema', async () => {
    const client = await fixture.connect()
    try {
      await client.query('BEGIN')
      await client.query(`CREATE TEMP TABLE mikka_governance_member_outbox (
        id uuid PRIMARY KEY, "workspaceId" uuid NOT NULL, "userId" text NOT NULL,
        operation text NOT NULL CHECK(operation IN ('suspend','restore')),
        "createdAt" timestamptz NOT NULL DEFAULT now(), "deliveredAt" timestamptz) ON COMMIT DROP`)
      const id = randomUUID(), workspaceId = randomUUID()
      await client.query('INSERT INTO mikka_governance_member_outbox(id,"workspaceId","userId",operation) VALUES($1,$2,$3,$4)', [id, workspaceId, 'migration-fixture', 'suspend'])
      await client.query(await readFile(new URL('../../drizzle/20261129032233_member_outbox_seat_request.sql', import.meta.url), 'utf8'))
      assert.deepEqual((await client.query('SELECT id,"workspaceId","userId",operation,"deliveredAt","seatRequest" FROM mikka_governance_member_outbox')).rows,
        [{ id, workspaceId, userId: 'migration-fixture', operation: 'suspend', deliveredAt: null, seatRequest: null }])
    } finally { await client.query('ROLLBACK'); client.release() }
  })

  await t.test('billing completion migration preserves legacy rows, unresolved requests and old-writer defaults', async () => {
    const client = await fixture.connect()
    try {
      await client.query('BEGIN')
      await client.query(`CREATE TEMP TABLE mikka_governance_member_outbox (
        id uuid PRIMARY KEY, "workspaceId" uuid NOT NULL, "userId" text NOT NULL,
        operation text NOT NULL CHECK(operation IN ('suspend','restore')),
        "createdAt" timestamptz NOT NULL DEFAULT now(), "deliveredAt" timestamptz, "seatRequest" jsonb) ON COMMIT DROP`)
      const workspaceId = randomUUID(), pending = randomUUID(), completed = randomUUID(), uncertain = randomUUID()
      await client.query(`INSERT INTO mikka_governance_member_outbox(id,"workspaceId","userId",operation,"deliveredAt","seatRequest")
        VALUES ($1,$4,'pending','suspend',NULL,NULL), ($2,$4,'complete','restore',now(),NULL),
          ($3,$4,'uncertain','suspend',now(),jsonb_build_object('accountWorkspaceId',$4::text))`, [pending, completed, uncertain, workspaceId])
      await client.query(await readFile(new URL('../../drizzle/20261129091729_member_outbox_billing_completion.sql', import.meta.url), 'utf8'))
      const rows = (await client.query<{ id: string; billingDeliveredAt: Date | null; billingAccountWorkspaceId: string | null }>(
        'SELECT id,"billingDeliveredAt","billingAccountWorkspaceId" FROM mikka_governance_member_outbox')).rows
      assert.equal(rows.find(row => row.id === pending)?.billingDeliveredAt, null)
      assert.notEqual(rows.find(row => row.id === completed)?.billingDeliveredAt, null)
      assert.deepEqual(rows.find(row => row.id === uncertain), { id: uncertain, billingDeliveredAt: null, billingAccountWorkspaceId: workspaceId })
      const legacy = randomUUID()
      await client.query(`INSERT INTO mikka_governance_member_outbox(id,"workspaceId","userId",operation) VALUES($1,$2,'old-writer','suspend')`, [legacy, workspaceId])
      await client.query('UPDATE mikka_governance_member_outbox SET "deliveredAt"=now() WHERE id=$1', [legacy])
      assert.equal((await client.query('SELECT "billingDeliveredAt" FROM mikka_governance_member_outbox WHERE id=$1', [legacy])).rows[0].billingDeliveredAt, null)
      await client.query('SAVEPOINT invalid_seat_only')
      await assert.rejects(client.query(`INSERT INTO mikka_governance_member_outbox(id,"workspaceId","userId",operation,"billingAccountWorkspaceId")
        VALUES($1,$2,'seat-only','seat_sync',$2)`, [randomUUID(), workspaceId]), { code: '23514' })
      await client.query('ROLLBACK TO SAVEPOINT invalid_seat_only')
    } finally { await client.query('ROLLBACK'); client.release() }
  })

  await t.test('seat-only organization admission is invisible to old lifecycle readers and does not restore archived bots', async () => {
    const ownerId = await seedUser(fixture, 'seat-only-owner'), memberId = await seedUser(fixture, 'seat-only-member')
    const ws = await seedWorkspace(fixture, ownerId, [{ userId: ownerId, role: 'admin' }, { userId: memberId, role: 'member' }])
    const org = await createOrganization({ id: ownerId, name: ownerId, email: `${ownerId}@example.invalid` }, { name: 'Seat-only admission' })
    await attachOrganizationWorkspace(org.id, ws.id, ownerId)
    await setOrganizationBillingAccount(ownerId, org.id, ws.id)
    const botId = await seedBot(fixture, ws.id, memberId)
    await fixture.query('UPDATE bots SET "archivedAt"=now() WHERE id=$1', [botId])
    await addOrganizationMember(org.id, ownerId, { userId: memberId, role: 'member' })
    const intent = (await fixture.query('SELECT operation,"deliveredAt","billingDeliveredAt","billingAccountWorkspaceId" FROM mikka_governance_member_outbox WHERE "workspaceId"=$1 AND "userId"=$2', [ws.id, memberId])).rows
    assert.equal(intent.length, 1)
    assert.equal(intent[0].operation, 'seat_sync')
    assert.notEqual(intent[0].deliveredAt, null)
    assert.equal(intent[0].billingDeliveredAt, null)
    assert.equal(intent[0].billingAccountWorkspaceId, ws.id)
    assert.equal((await fixture.query('SELECT id FROM mikka_governance_member_outbox WHERE "workspaceId"=$1 AND "userId"=$2 AND "deliveredAt" IS NULL', [ws.id, memberId])).rowCount, 0,
      'the exact legacy lifecycle selector cannot see a seat-only intent')
    const { drainMemberLifecycleOutbox } = await import('@/lib/governance/member-outbox')
    await drainMemberLifecycleOutbox(ws.id, memberId)
    assert.notEqual((await fixture.query('SELECT "archivedAt" FROM bots WHERE id=$1', [botId])).rows[0].archivedAt, null)
    assert.notEqual((await fixture.query('SELECT "billingDeliveredAt" FROM mikka_governance_member_outbox WHERE "workspaceId"=$1 AND "userId"=$2', [ws.id, memberId])).rows[0].billingDeliveredAt, null)
  })

  await t.test('a failed APP COMMIT leaves billing pending and restart reconciles the confirmed provider write without another proration', async t => {
    const ownerId = await seedUser(fixture, 'seat-commit-owner'), memberId = await seedUser(fixture, 'seat-commit-member')
    const ws = await seedWorkspace(fixture, ownerId, [{ userId: ownerId, role: 'admin' }, { userId: memberId, role: 'member' }])
    const suffix = randomUUID().replaceAll('-', ''), subId = `sub_commit_${suffix}`, itemId = `si_commit_${suffix}`
    const stripe = makeMockStripe()
    stripe.subscriptions.set(subId, { id: subId, customer: `cus_commit_${suffix}`, status: 'active', workspaceId: ws.id, priceId: PRICE_TEAM, itemId, quantity: 2 })
    const { origin, http } = await serveStripe(t, stripe.fetchImpl)
    await applyStripeEvent({ id: `evt_${randomUUID()}`, type: 'customer.subscription.created', data: { object: { id: subId, metadata: { workspaceId: ws.id } } } }, { env: TEST_ENV, fetchImpl: http })
    await removeMember(ownerId, ws.id, memberId)
    const trigger = `seat_commit_${suffix}`
    await fixture.query(`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'seat_commit_fault'; END $$`)
    await fixture.query(`CREATE CONSTRAINT TRIGGER ${trigger} AFTER UPDATE ON workspace_billing DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW WHEN (NEW."workspaceId"='${ws.id}'::uuid) EXECUTE FUNCTION ${trigger}()`)
    try {
      await assert.rejects(() => syncPerSeatSubscriptionQuantity(ws.id, { env: TEST_ENV, fetchImpl: http }),
        error => /seat_commit_fault/.test(String((error as { cause?: unknown }).cause ?? error)))
      assert.equal(stripe.subscriptions.get(subId)!.quantity, 1)
      assert.equal((await fixture.query('SELECT seats FROM workspace_billing WHERE "workspaceId"=$1', [ws.id])).rows[0].seats, 2)
      assert.equal((await fixture.query('SELECT "billingDeliveredAt" FROM mikka_governance_member_outbox WHERE "workspaceId"=$1 AND "userId"=$2', [ws.id, memberId])).rows[0].billingDeliveredAt, null)
    } finally {
      await fixture.query(`DROP TRIGGER ${trigger} ON workspace_billing`)
      await fixture.query(`DROP FUNCTION ${trigger}()`)
    }
    await makeBillingRetryDue(ws.id)
    await launchSeatProcess('recover', origin, ws.id, ownerId, memberId)
    assert.equal((await fixture.query('SELECT seats FROM workspace_billing WHERE "workspaceId"=$1', [ws.id])).rows[0].seats, 1)
    assert.notEqual((await fixture.query('SELECT "billingDeliveredAt" FROM mikka_governance_member_outbox WHERE "workspaceId"=$1 AND "userId"=$2', [ws.id, memberId])).rows[0].billingDeliveredAt, null)
    assert.equal(stripe.requests.filter(request => request.method === 'POST' && request.path === `subscription_items/${itemId}`).length, 1)
  })

  await t.test('billing revision fences cannot falsely complete an intent and later maintenance converges without duplicate charging', async t => {
    const ownerId = await seedUser(fixture, 'seat-fence-owner'), memberId = await seedUser(fixture, 'seat-fence-member')
    const ws = await seedWorkspace(fixture, ownerId, [{ userId: ownerId, role: 'admin' }, { userId: memberId, role: 'member' }])
    const suffix = randomUUID().replaceAll('-', ''), subId = `sub_fence_${suffix}`, itemId = `si_fence_${suffix}`
    const stripe = makeMockStripe()
    stripe.subscriptions.set(subId, { id: subId, customer: `cus_fence_${suffix}`, status: 'active', workspaceId: ws.id, priceId: PRICE_TEAM, itemId, quantity: 2 })
    let race = false, fences = 0
    const racing = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const result = await stripe.fetchImpl(input, init)
      if (race && new URL(String(input)).pathname === `/v1/prices/${PRICE_TEAM}`) {
        await fixture.query('UPDATE workspace_billing SET "billingRevision"="billingRevision"+1 WHERE "workspaceId"=$1', [ws.id])
        fences += 1
      }
      return result
    }) as typeof fetch
    const { origin, http } = await serveStripe(t, racing)
    await applyStripeEvent({ id: `evt_${randomUUID()}`, type: 'customer.subscription.created', data: { object: { id: subId, metadata: { workspaceId: ws.id } } } }, { env: TEST_ENV, fetchImpl: http })
    await removeMember(ownerId, ws.id, memberId)
    race = true
    await assert.rejects(() => syncPerSeatSubscriptionQuantity(ws.id, { env: TEST_ENV, fetchImpl: http }), /billing_seat_sync_not_converged/)
    assert.equal(fences, 3)
    assert.equal(stripe.subscriptions.get(subId)!.quantity, 1)
    assert.equal((await fixture.query('SELECT seats FROM workspace_billing WHERE "workspaceId"=$1', [ws.id])).rows[0].seats, 2)
    assert.equal((await fixture.query('SELECT "billingDeliveredAt" FROM mikka_governance_member_outbox WHERE "workspaceId"=$1 AND "userId"=$2', [ws.id, memberId])).rows[0].billingDeliveredAt, null)
    race = false
    await makeBillingRetryDue(ws.id)
    await launchSeatProcess('recover', origin, ws.id, ownerId, memberId)
    assert.equal((await fixture.query('SELECT seats FROM workspace_billing WHERE "workspaceId"=$1', [ws.id])).rows[0].seats, 1)
    assert.notEqual((await fixture.query('SELECT "billingDeliveredAt" FROM mikka_governance_member_outbox WHERE "workspaceId"=$1 AND "userId"=$2', [ws.id, memberId])).rows[0].billingDeliveredAt, null)
    assert.equal(stripe.requests.filter(request => request.method === 'POST' && request.path === `subscription_items/${itemId}`).length, 1)
  })

  for (const legacyAck of [false, true]) await t.test(legacyAck
    ? 'a legacy lifecycle ACK cannot consume the failed billing intent before a new maintenance process recovers it'
    : 'seat sync recovers committed member removal after Stripe outage and process restart', async t => {
    const ownerId = await seedUser(fixture, 'seat-recovery-owner')
    const memberId = await seedUser(fixture, 'seat-recovery-member')
    const ws = await seedWorkspace(fixture, ownerId, [
      { userId: ownerId, role: 'admin' }, { userId: memberId, role: 'member' },
    ])
    const suffix = randomUUID().replaceAll('-', '')
    const subId = `sub_recovery_${suffix}`, itemId = `si_recovery_${suffix}`
    const fault = { failItemUpdate: true }
    const stripe = makeMockStripe(fault)
    stripe.subscriptions.set(subId, {
      id: subId, customer: `cus_recovery_${suffix}`, status: 'active', workspaceId: ws.id,
      priceId: PRICE_TEAM, itemId, quantity: 2,
    })
    let serverError: unknown
    // Reuse the owner fixture through a real loopback HTTP listener. Product
    // membership, cleanup, Stripe client, maintenance and both PG stores stay real.
    const server = createServer((request, response) => {
      void (async () => {
        const chunks: Buffer[] = []
        for await (const chunk of request) chunks.push(Buffer.from(chunk))
        const result = await stripe.fetchImpl(`https://api.stripe.com${request.url}`, {
          method: request.method, headers: { 'idempotency-key': String(request.headers['idempotency-key'] ?? '') },
          ...(chunks.length ? { body: Buffer.concat(chunks).toString() } : {}),
        })
        response.writeHead(result.status, Object.fromEntries(result.headers))
        response.end(await result.text())
      })().catch(error => { serverError = error; response.writeHead(500).end() })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
      assert.ifError(serverError)
    })
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    const origin = `http://127.0.0.1:${address.port}`
    const stripeHttp = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      assert.equal(url.origin, 'https://api.stripe.com')
      return fetch(new URL(url.pathname + url.search, origin), init)
    }) as typeof fetch
    await applyStripeEvent(
      { id: `evt_${randomUUID()}`, type: 'customer.subscription.created', data: { object: { id: subId, metadata: { workspaceId: ws.id } } } },
      { env: TEST_ENV, fetchImpl: stripeHttp },
    )

    const runPhase = async (phase: 'remove' | 'recover') => {
      const result = await launchSeatProcess(phase, origin, ws.id, ownerId, memberId)
      const pid = /seat-recovery-pid:(\d+)/.exec(result.stdout)?.[1]
      assert.ok(pid, result.stdout + result.stderr)
      t.diagnostic(`${phase} process ${pid} exited 0`)
      return pid
    }
    const billingSeats = async () => (await fixture.query<{ seats: number }>(
      'SELECT seats FROM workspace_billing WHERE "workspaceId"=$1', [ws.id])).rows[0].seats
    const removedPid = await runPhase('remove')
    assert.equal((await activeSeatCountForBillingAccount(ws.id)).seats, 1)
    assert.equal((await fixture.query('SELECT 1 FROM mikka_workspace_members WHERE "workspaceId"=$1 AND "userId"=$2', [ws.id, memberId])).rowCount, 0)
    const { workspaceDb } = await import('@/lib/workspace-db')
    const { requireWorkspace } = await import('@/lib/workspace-access')
    await assert.rejects(() => workspaceDb.transaction(tx => requireWorkspace(tx, ws.id, memberId)), { code: 'workspaceAccessDenied' })
    const outbox = await fixture.query<{ delivered: boolean }>(
      'SELECT "deliveredAt" IS NOT NULL AS delivered FROM mikka_governance_member_outbox WHERE "workspaceId"=$1 AND "userId"=$2', [ws.id, memberId])
    assert.ok(outbox.rows.length > 0)
    t.diagnostic(`lifecycle delivered after failure: ${JSON.stringify(outbox.rows.map(row => row.delivered))}`)
    assert.equal(stripe.requests.filter(request => request.method === 'POST' && request.path === `subscription_items/${itemId}`).length, 1)
    assert.deepEqual({ provider: stripe.subscriptions.get(subId)!.quantity, billing: await billingSeats() }, { provider: 2, billing: 2 })

    if (legacyAck) {
      // Exact legacy completion field from the pre-change member-outbox reader.
      // A rolling deployment may execute this after the new sender's HTTP fails.
      await fixture.query('UPDATE mikka_governance_member_outbox SET "deliveredAt"=now() WHERE "workspaceId"=$1 AND "userId"=$2 AND "deliveredAt" IS NULL', [ws.id, memberId])
    }
    fault.failItemUpdate = false
    const beforeBackoff = stripe.requests.filter(request => request.method === 'POST' && request.path === `subscription_items/${itemId}`).length
    await runPhase('recover')
    assert.equal(stripe.requests.filter(request => request.method === 'POST' && request.path === `subscription_items/${itemId}`).length, beforeBackoff,
      'maintenance preserves the persisted retry delay')
    await makeBillingRetryDue(ws.id)
    assert.notEqual(await runPhase('recover'), removedPid)
    const recovered = { provider: stripe.subscriptions.get(subId)!.quantity, billing: await billingSeats() }
    t.diagnostic(`after recovery: ${JSON.stringify(recovered)}`)
    // Positive control: the recovered provider and actual sync path work; only
    // the production recovery entry must locate and retain the failed intent.
    await syncPerSeatSubscriptionForWorkspace(ws.id, { env: TEST_ENV, fetchImpl: stripeHttp })
    assert.deepEqual({ provider: stripe.subscriptions.get(subId)!.quantity, billing: await billingSeats() }, { provider: 1, billing: 1 })
    assert.deepEqual(recovered, { provider: 1, billing: 1 }, 'maintenance must recover the committed seat reduction after process restart')
  })

  await t.test('a killed sender, changed membership and concurrent recovery finish the original provider request before a new proration', { timeout: 120_000 }, async t => {
    const ownerId = await seedUser(fixture, 'seat-unknown-owner'), memberId = await seedUser(fixture, 'seat-unknown-member')
    const ws = await seedWorkspace(fixture, ownerId, [{ userId: ownerId, role: 'admin' }, { userId: memberId, role: 'member' }])
    const suffix = randomUUID().replaceAll('-', ''), subId = `sub_unknown_${suffix}`, itemId = `si_unknown_${suffix}`
    const stripe = makeMockStripe()
    stripe.subscriptions.set(subId, { id: subId, customer: `cus_unknown_${suffix}`, status: 'active',
      workspaceId: ws.id, priceId: PRICE_TEAM, itemId, quantity: 2 })
    const firstReceived = Promise.withResolvers<void>(), finishFirst = Promise.withResolvers<void>(), firstApplied = Promise.withResolvers<void>()
    const replayReceived = Promise.withResolvers<void>(), finishReplay = Promise.withResolvers<void>()
    const pending = new Map<string, string>(), completed = new Map<string, { body: string; result: string }>()
    const effects: Array<{ key: string; quantity: number; proration: string | null }> = []
    const received: Array<{ key: string; body: string }> = []
    let first = true, holdReplay = false, serverError: unknown
    // The HTTP fixture models Stripe's existing idempotency contract: one
    // in-flight request per key, exact-body replay, then a saved response.
    const server = createServer((request, response) => {
      void (async () => {
        const chunks: Buffer[] = []
        for await (const chunk of request) chunks.push(Buffer.from(chunk))
        const body = Buffer.concat(chunks).toString(), key = String(request.headers['idempotency-key'] ?? '')
        if (request.method === 'POST' && request.url === `/v1/subscription_items/${itemId}`) {
          received.push({ key, body })
          const prior = completed.get(key)
          if (prior) {
            assert.equal(body, prior.body, 'a retry must retain the exact provider parameters')
            response.writeHead(200, { 'content-type': 'application/json' }).end(prior.result)
            return
          }
          if (pending.has(key)) {
            assert.equal(body, pending.get(key))
            if (holdReplay) { replayReceived.resolve(); await finishReplay.promise }
            response.writeHead(409, { 'content-type': 'application/json' }).end('{"error":"idempotency_key_in_use"}')
            return
          }
          pending.set(key, body)
          if (first) { first = false; firstReceived.resolve(); await finishFirst.promise }
          const result = await stripe.fetchImpl(`https://api.stripe.com${request.url}`, { method: request.method,
            headers: { 'idempotency-key': key }, body })
          const text = await result.text(), parameters = new URLSearchParams(body)
          completed.set(key, { body, result: text }); pending.delete(key)
          effects.push({ key, quantity: Number(parameters.get('quantity')), proration: parameters.get('proration_behavior') })
          response.writeHead(result.status, { 'content-type': 'application/json' }).end(text)
          firstApplied.resolve()
          return
        }
        const result = await stripe.fetchImpl(`https://api.stripe.com${request.url}`, { method: request.method, ...(body ? { body } : {}) })
        response.writeHead(result.status, Object.fromEntries(result.headers)).end(await result.text())
      })().catch(error => { serverError = error; response.writeHead(500).end() })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(async () => {
      finishFirst.resolve(); finishReplay.resolve(); server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
      assert.ifError(serverError)
    })
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    const origin = `http://127.0.0.1:${address.port}`
    const stripeHttp = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input)); assert.equal(url.origin, 'https://api.stripe.com')
      return fetch(new URL(url.pathname + url.search, origin), init)
    }) as typeof fetch
    await applyStripeEvent({ id: `evt_${randomUUID()}`, type: 'customer.subscription.created',
      data: { object: { id: subId, metadata: { workspaceId: ws.id } } } }, { env: TEST_ENV, fetchImpl: stripeHttp })
    const rows = () => fixture.query<{ id: string; deliveredAt: Date | null; billingDeliveredAt: Date | null; seatRequest: { id: string; seats: number } | null }>(
      'SELECT id,"deliveredAt","billingDeliveredAt","seatRequest" FROM mikka_governance_member_outbox WHERE "workspaceId"=$1 AND "userId"=$2 ORDER BY "createdAt",id', [ws.id, memberId])
    const state = async () => ({ provider: stripe.subscriptions.get(subId)!.quantity,
      billing: (await fixture.query<{ seats: number }>('SELECT seats FROM workspace_billing WHERE "workspaceId"=$1', [ws.id])).rows[0].seats })
    const sender = launchSeatProcess('suspend', origin, ws.id, ownerId, memberId)
    const stopped = sender.then(() => assert.fail('sender must terminate before receiving its HTTP response'), error => error)
    t.after(() => { sender.child.kill('SIGKILL') })
    await firstReceived.promise
    sender.child.kill('SIGKILL')
    assert.equal((await stopped).signal, 'SIGKILL')
    const committed = (await rows()).rows
    assert.equal(committed.length, 1)
    assert.notEqual(committed[0].deliveredAt, null, 'revocation has completed before provider HTTP')
    assert.equal(committed[0].billingDeliveredAt, null, 'billing cannot ACK an unknown provider result')
    assert.equal(committed[0].seatRequest?.seats, 1, 'request data committed independently before the sender died')
    assert.equal(received[0].key, `member-seat:${committed[0].seatRequest?.id}`)
    assert.deepEqual(await state(), { provider: 2, billing: 2 })

    // This legitimate member write must finish while the original provider
    // request is still running: no Workspace row lock spans HTTP.
    await launchSeatProcess('restore', origin, ws.id, ownerId, memberId)
    assert.equal((await activeSeatCountForBillingAccount(ws.id)).seats, 2)
    assert.equal((await rows()).rows.filter(row => row.billingDeliveredAt === null).length, 2)
    holdReplay = true
    await makeBillingRetryDue(ws.id)
    const recovery = launchSeatProcess('recover', origin, ws.id, ownerId, memberId)
    await replayReceived.promise
    const beforeCompeting = received.length
    await launchSeatProcess('busy', origin, ws.id, ownerId, memberId)
    assert.equal(received.length, beforeCompeting, 'another process cannot call Stripe through the held account transaction')
    finishReplay.resolve(); await recovery; holdReplay = false
    assert.equal(effects.length, 0)
    assert.ok(received.every(request => request.key === received[0].key && request.body === received[0].body))

    finishFirst.resolve(); await firstApplied.promise
    assert.deepEqual(await state(), { provider: 1, billing: 2 }, 'the old request may complete after its process is gone')
    await makeBillingRetryDue(ws.id)
    await launchSeatProcess('recover', origin, ws.id, ownerId, memberId)
    assert.deepEqual(await state(), { provider: 2, billing: 2 })
    assert.deepEqual(effects.map(effect => [effect.quantity, effect.proration]), [[1, 'create_prorations'], [2, 'always_invoice']])
    assert.notEqual(effects[0].key, effects[1].key)
    assert.ok((await rows()).rows.every(row => row.deliveredAt !== null && row.billingDeliveredAt !== null && row.seatRequest === null))
    await Promise.all([launchSeatProcess('recover', origin, ws.id, ownerId, memberId), launchSeatProcess('recover', origin, ws.id, ownerId, memberId)])
    assert.equal(effects.length, 2, 'duplicate maintenance must not invoice or credit the same change again')
  })
})

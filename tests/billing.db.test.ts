// Real isolated PostgreSQL; every Stripe request uses synthetic provider responses.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { dbUrl, seedAgent, seedWorkRun, seedUser, seedWorkspace, seedPersonalWorkspace } from './support/workspace-admin-db'
import { stripePaginationHttp } from './support/stripe-pagination-http'
import { assertPaidCheckoutReplay } from './support/billing-checkout-invoice'

test('workspace and organization resource billing', { skip: !dbUrl }, async t => {
  const { Pool } = await import('pg')
  const pool = new Pool({ connectionString: dbUrl, max: 2 })
  const { pool: appPool } = await import('../lib/db')
  const { workspacePool } = await import('../lib/workspace-db')
  const { WorkspaceError } = await import('../lib/workspace-access')
  const { HostedUsageStore } = await import('../lib/abuse/store')
  const billing = await import('../lib/billing/service')
  const organizationBilling = await import('../lib/billing/organization-account')
  t.after(async () => { await Promise.all([pool.end(), appPool.end(), workspacePool.end()]) })
  const rejects = (promise: Promise<unknown>, code: string) => assert.rejects(promise, (error: unknown) => error instanceof WorkspaceError && error.code === code)
  const id = (prefix: string) => `${prefix}_${randomUUID().replaceAll('-', '')}`
  // Keep the original archived Price for paid invoices and refunds.
  const price = { id: 'price_resource', active: false, currency: 'usd', type: 'recurring', billing_scheme: 'per_unit', unit_amount: 2000,
    recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
    metadata: { mikka_billing_model: 'resource_v1', mikka_plan: 'pro', mikka_monthly_points: '1000' } }
  const salePrice = { ...price, id: 'price_resource_sale', active: true,
    metadata: { ...price.metadata, mikka_monthly_points: '2000' } }
  const env = { MIKKA_EDITION: 'cloud', STRIPE_SECRET_KEY: 'sk_test_fake', STRIPE_WEBHOOK_SECRET: 'whsec_synthetic',
    BETTER_AUTH_URL: 'https://mikka.example', STRIPE_TEAM_PRICE_ID: 'price_legacy',
    STRIPE_PRO_RESOURCE_PRICE_ID: price.id, STRIPE_TEAM_RESOURCE_PRICE_ID: salePrice.id }
  const requests: Array<{ url: string; body: string; method: string; key: string | null }> = []
  const subscriptions = new Map<string, Record<string, unknown>>(), invoices = new Map<string, Record<string, unknown>>()
  const customers = new Map<string, string>(), checkoutKeys = new Map<string, string>(), sessions = new Map<string, Record<string, unknown>>()
  const coupons = new Map<string, Record<string, unknown>>()
  let loseCheckoutResponse = false
  const payments = new Map<string, { id: string; amount_received: number; currency: string; metadata: Record<string, string> }>()
  const invoicePayments = new Map<string, Array<{ id: string; amount_paid: number; currency: string; invoice: string; status: string; payment: { type: string; payment_intent: string } }>>()
  const fake = (async (input: string, init: RequestInit = {}) => {
    const url = new URL(input), body = new URLSearchParams(String(init.body ?? '')), key = new Headers(init.headers).get('idempotency-key')
    requests.push({ url: input, body: body.toString(), method: init.method ?? 'GET', key })
    let result: unknown
    if (url.pathname === '/v1/prices/' + price.id) result = price
    else if (url.pathname === '/v1/prices/' + salePrice.id) result = salePrice
    else if (url.pathname.startsWith('/v1/coupons/')) result = coupons.get(decodeURIComponent(url.pathname.slice('/v1/coupons/'.length)))
    else if (url.pathname === '/v1/customers') {
      const target = body.get('metadata[workspaceId]')!
      if (!customers.has(target)) customers.set(target, target === ws.id ? customer : id('cus'))
      result = { id: customers.get(target) }
    }
    else if (url.pathname === '/v1/subscriptions') result = { has_more: false,
      data: [...subscriptions.values()].filter(row => row.customer === url.searchParams.get('customer')) }
    else if (url.pathname.startsWith('/v1/subscriptions/')) result = subscriptions.get(url.pathname.split('/').at(-1)!)
    else if (url.pathname.startsWith('/v1/invoices/')) result = invoices.get(url.pathname.split('/').at(-1)!)
    else if (url.pathname.startsWith('/v1/payment_intents/')) result = payments.get(url.pathname.split('/').at(-1)!)
    else if (url.pathname === '/v1/invoice_payments') result = { has_more: false, data: invoicePayments.get(url.searchParams.get('invoice')!) ?? [] }
    else if (url.pathname === '/v1/checkout/sessions' && init.method === 'POST') {
      assert.ok(key)
      assert.ok(key.startsWith('resource-checkout:'))
      let sid = checkoutKeys.get(key)
      if (!sid) {
        sid = id('cs'); checkoutKeys.set(key, sid)
        sessions.set(sid, { id: sid, mode: 'subscription', status: 'open', customer: body.get('customer'), subscription: null,
          client_reference_id: body.get('client_reference_id'), expires_at: Number(body.get('expires_at')), created: Math.floor(Date.now() / 1000),
          metadata: { workspaceId: body.get('metadata[workspaceId]'), billingModel: body.get('metadata[billingModel]'), checkoutRequestId: body.get('metadata[checkoutRequestId]') },
          url: 'https://checkout.stripe.com/c/pay_synthetic' })
      }
      result = sessions.get(sid)
      if (loseCheckoutResponse) { loseCheckoutResponse = false; throw new TypeError('synthetic_checkout_response_lost') }
    }
    else if (url.pathname === '/v1/checkout/sessions') result = { has_more: false,
      data: [...sessions.values()].filter(row => row.customer === url.searchParams.get('customer')) }
    else if (url.pathname.startsWith('/v1/checkout/sessions/')) result = sessions.get(url.pathname.split('/').at(-1)!)
    else if (url.pathname === '/v1/billing_portal/sessions') result = { url: 'https://billing.stripe.com/p/session_synthetic' }
    return new Response(JSON.stringify(result ?? { error: 'unknown_synthetic_route' }), { status: result ? 200 : 404 })
  }) as typeof fetch
  const options = { env, fetchImpl: fake }
  const admin = await seedUser(pool, 'billing-admin'), member = await seedUser(pool, 'billing-member')
  const ws = await seedWorkspace(pool, admin, [{ userId: admin, role: 'admin' }, { userId: member, role: 'member' }])
  const back = 'https://mikka.example/settings?section=billing'
  const start = Math.floor(Date.now() / 1000) - 86400, end = start + 30 * 86400
  const subId = id('sub'), customer = id('cus'), invoiceId = id('in'), paymentId = id('pi')
  payments.set(paymentId, { id: paymentId, amount_received: 2000, currency: 'usd', metadata: {} })
  const invoice = { id: invoiceId, customer, subscription: subId, payment_intent: paymentId, status: 'paid', amount_paid: 2000, currency: 'usd', billing_reason: 'subscription_create',
    hosted_invoice_url: 'https://invoice.stripe.com/i/synthetic', lines: { has_more: false, data: [{ price: { id: price.id }, quantity: 1, proration: false, period: { start, end } }] } }
  invoices.set(invoiceId, invoice)
  const sub = { id: subId, customer, status: 'active', metadata: { workspaceId: ws.id, billingModel: 'resource_v1' },
    latest_invoice: invoice, items: { data: [{ quantity: 1, current_period_end: end, price: { id: price.id, nickname: 'Team resources' } }] } }
  const event = (type = 'customer.subscription.updated', object: Record<string, unknown> = sub) => ({ id: id('evt'), type, data: { object } })

  await t.test('only admins may buy a separately configured resource plan; legacy prices cannot be sold as resources', async () => {
    assert.equal((await billing.workspaceBillingView(admin, ws.id, {})).configured, false)
    await rejects(billing.planCheckoutUrl(admin, ws.id, back, fake, {}), 'billingNotConfigured')
    await rejects(billing.workspaceBillingView(member, ws.id, env), 'workspaceAccessDenied')
    await rejects(billing.planCheckoutUrl(member, ws.id, back, fake, env), 'workspaceAccessDenied')
    await rejects(billing.planCheckoutUrl(admin, ws.id, back, fake, { ...env, STRIPE_WEBHOOK_SECRET: '' }), 'billingNotConfigured')
    await rejects(billing.planCheckoutUrl(admin, ws.id, 'https://attacker.invalid/return', fake, env), 'billingPlanInvalid')
    await rejects(billing.planCheckoutUrl(admin, ws.id, back, fake, { ...env, STRIPE_TEAM_RESOURCE_PRICE_ID: '', STRIPE_PRO_RESOURCE_PRICE_ID: '' }), 'billingResourcePlanUnavailable')
    await rejects(billing.planCheckoutUrl(admin, ws.id, back, fake, env, 'price_legacy'), 'billingResourcePlanUnavailable')
    await rejects(billing.planCheckoutUrl(admin, ws.id, back, fake, env, price.id), 'billingResourcePlanUnavailable')
    requests.length = 0
    assert.deepEqual(await billing.planCheckoutUrl(admin, ws.id, back, fake, env), { url: 'https://checkout.stripe.com/c/pay_synthetic' })
    const request = requests.find(row => row.url.endsWith('/checkout/sessions'))!, body = new URLSearchParams(request.body)
    assert.deepEqual([body.get('mode'), body.get('line_items[0][price]'), body.get('line_items[0][quantity]'), body.get('subscription_data[metadata][workspaceId]'), body.get('subscription_data[metadata][billingModel]')], ['subscription', salePrice.id, '1', ws.id, 'resource_v1'])
    assert.equal(body.get('managed_payments[enabled]'), 'true')
    const audit = (await pool.query(`select metadata from workspace_audit_events where "workspaceId"=$1 and action='billing.checkout_started'`, [ws.id])).rows
    assert.equal(audit.length, 1)
    assert.deepEqual(audit[0].metadata, { amountCents: 2000, currency: 'USD' })
  })

  await t.test('paid webhook grants credits and entitlements once, without replacing operator grants', async () => {
    subscriptions.set(subId, sub)
    await pool.query(`insert into mikka_workspace_entitlements ("workspaceId",plan,source,"seatLimit") values($1,'enterprise','cloud',20)`, [ws.id])
    const created = event('customer.subscription.created')
    assert.equal(await billing.applyStripeEvent(created, options), true)
    assert.equal(await billing.applyStripeEvent(created, options), false)
    await billing.applyStripeEvent(event('invoice.paid', invoice), options)
    const view = await billing.workspaceBillingView(admin, ws.id, env)
    assert.deepEqual([view.live, view.billingModel, view.entitlementPlan, view.seats], [true, 'resource_v1', 'pro', 1])
    assert.equal(view.planPointsLimit, 1000, 'the paid invoice grants the period its plan points')
    const grant = (await pool.query('select plan,"seatLimit","billingPlan","billingExpiresAt" from mikka_workspace_entitlements where "workspaceId"=$1', [ws.id])).rows[0]
    assert.deepEqual([grant.plan, grant.seatLimit, grant.billingPlan], ['enterprise', 20, 'pro'])
    assert.equal(grant.billingExpiresAt.getTime(), end * 1000)
    assert.equal((await pool.query('select count(*)::int n from workspace_credit_grants where "workspaceId"=$1', [ws.id])).rows[0].n, 1)
    const store = new HostedUsageStore(pool), call = id('call')
    assert.deepEqual(await store.balance(ws.id), { verified: true, free: 0, plan: 10_000_000, purchased: 0 })
    await store.reserve(ws.id, 'synthetic/model', call)
    await Promise.all([store.settle(call, 100_000), store.settle(call, 100_000)])
    assert.equal((await store.balance(ws.id)).plan, 9_900_000)
    assert.equal((await pool.query('select "purchasedMicroUsd"::int p,"planMicroUsd"::int c from hosted_usage where id=$1', [call])).rows[0].p, 0)
    // The limit is the granted window, not what remains: spent points never shrink it.
    assert.equal((await billing.workspaceBillingView(admin, ws.id, env)).planPointsLimit, 1000, 'spent points never shrink the granted limit')
    const target = await seedWorkspace(pool, admin, [{ userId: admin, role: 'admin' }]), parent = randomUUID()
    await pool.query(`insert into workspace_credit_grants (id,"workspaceId",bucket,points,reason,"externalId","expiresAt","periodStart") values ($1,$2,'plan',800,'subscription',$3,now()+interval '29 days',now()-interval '1 day')`, [parent, target.id, id('act')])
    await pool.query(`insert into workspace_credit_grants (id,"workspaceId",bucket,points,reason,"externalId","expiresAt","periodStart") values ($1,$2,'plan',500,'subscription',$3,now()-interval '1 day',now()-interval '31 days')`, [randomUUID(), target.id, id('exp')])
    await pool.query(`insert into workspace_credit_grants (id,"workspaceId",bucket,points,reason,"externalId","expiresAt","periodStart") values ($1,$2,'plan',700,'subscription',$3,now()+interval '30 days',now()+interval '1 day')`, [randomUUID(), target.id, id('fut')])
    await pool.query(`insert into workspace_credit_grants (id,"workspaceId",bucket,points,reason,"externalId") values ($1,$2,'purchased',-300,'refund',$3)`, [randomUUID(), target.id, id('debit')])
    assert.equal((await billing.workspaceBillingView(admin, target.id, env)).planPointsLimit, 800, 'expired grants, future periods and purchased debits stay outside the limit')
    await pool.query(`insert into workspace_credit_grants (id,"workspaceId",bucket,points,reason,"externalId","parentGrantId") values ($1,$2,'plan',250,'subscription',$3,$4)`, [randomUUID(), target.id, id('refill'), parent])
    assert.equal((await billing.workspaceBillingView(admin, target.id, env)).planPointsLimit, 1050, 'a refill child adds to the active parent grant')
    await rejects(billing.planCheckoutUrl(admin, ws.id, back, fake, env), 'billingPlanInvalid')
    assert.equal((await billing.billingPortalUrl(admin, ws.id, back, fake, env)).url, 'https://billing.stripe.com/p/session_synthetic')
  })

  await t.test('concurrent Checkout clicks reuse one durable request and one provider Session', async () => {
    const target = await seedWorkspace(pool, admin, [{ userId: admin, role: 'admin' }]), before = sessions.size
    const urls = await Promise.all(Array.from({ length: 3 }, () => billing.planCheckoutUrl(admin, target.id, back, fake, env)))
    assert.deepEqual(urls, Array(3).fill({ url: 'https://checkout.stripe.com/c/pay_synthetic' }))
    assert.equal(sessions.size, before + 1)
    const receipts = (await pool.query('select id,"sessionId" from billing_checkout_requests where "workspaceId"=$1', [target.id])).rows
    assert.equal(receipts.length, 1)
    assert.ok(receipts[0].sessionId)
    const posts = requests.filter(row => row.method === 'POST' && new URLSearchParams(row.body).get('client_reference_id') === target.id)
    assert.ok(posts.length > 0)
    assert.equal(new Set(posts.map(row => row.key)).size, 1)
    assert.equal(new Set(posts.map(row => row.body)).size, 1)
    assert.equal((await pool.query(`select count(*)::int n from workspace_audit_events where "workspaceId"=$1 and action='billing.checkout_started'`, [target.id])).rows[0].n, 1)
  })

  await t.test('lost Checkout response keeps its idempotency key, fixed return URL and original provider Session', async () => {
    const target = await seedWorkspace(pool, admin, [{ userId: admin, role: 'admin' }]), before = sessions.size
    loseCheckoutResponse = true
    await rejects(billing.planCheckoutUrl(admin, target.id, back, fake, env), 'billingProviderFailed')
    const prior = (await pool.query('select id,"sessionId" from billing_checkout_requests where "workspaceId"=$1', [target.id])).rows[0]
    assert.equal(prior.sessionId, null)
    await billing.planCheckoutUrl(admin, target.id, `${back}&retried=true`, fake, env)
    assert.equal(sessions.size, before + 1)
    const posts = requests.filter(row => row.method === 'POST' && new URLSearchParams(row.body).get('client_reference_id') === target.id)
    assert.equal(posts.length, 2)
    assert.equal(posts[0].key, posts[1].key)
    assert.equal(posts[0].body, posts[1].body)
    assert.ok((await pool.query('select "sessionId" from billing_checkout_requests where id=$1', [prior.id])).rows[0].sessionId)
  })

  await t.test('canonical subscription blocks another Checkout before its webhook; expired lost responses recover without replaying a pruned key', async () => {
    const target = await seedWorkspace(pool, admin, [{ userId: admin, role: 'admin' }])
    loseCheckoutResponse = true
    await rejects(billing.planCheckoutUrl(admin, target.id, back, fake, env), 'billingProviderFailed')
    const prior = (await pool.query('select * from billing_checkout_requests where "workspaceId"=$1', [target.id])).rows[0]
    const session = sessions.get(checkoutKeys.get(`resource-checkout:${prior.id}`)!)!
    const sid = id('sub')
    session.status = 'complete'; session.subscription = sid; session.url = null
    subscriptions.set(sid, { id: sid, customer: prior.customerId, status: 'active' })
    const count = sessions.size
    await rejects(billing.planCheckoutUrl(admin, target.id, back, fake, env), 'billingPlanInvalid')
    assert.equal(sessions.size, count)
    assert.equal((await pool.query('select status from workspace_billing where "workspaceId"=$1', [target.id])).rows[0].status, null)
    // Age the synthetic request beyond Stripe's retention and close its real
    // provider object. The retry must list/retrieve that object before replacing it.
    subscriptions.set(sid, { id: sid, customer: prior.customerId, status: 'canceled' })
    const createdAt = new Date(Date.now() - 27 * 3600_000), expiresAt = new Date(Math.floor((createdAt.getTime() + 2 * 3600_000) / 1000) * 1000)
    await pool.query(`update billing_checkout_requests set "createdAt"=$2,"expiresAt"=$3,params=jsonb_set(params,'{expires_at}',to_jsonb($4::bigint)) where id=$1`,
      [prior.id, createdAt, expiresAt, Math.floor(expiresAt.getTime() / 1000)])
    session.created = Math.floor(createdAt.getTime() / 1000); session.expires_at = Math.floor(expiresAt.getTime() / 1000)
    await billing.planCheckoutUrl(admin, target.id, back, fake, env)
    assert.equal(sessions.size, count + 1)
    assert.equal(requests.filter(row => row.method === 'POST' && row.key === `resource-checkout:${prior.id}`).length, 1)
    assert.equal((await pool.query('select count(*)::int n from billing_checkout_requests where "workspaceId"=$1 and "closedAt" is null', [target.id])).rows[0].n, 1)
    assert.ok((await pool.query('select "sessionId","closedAt" from billing_checkout_requests where id=$1', [prior.id])).rows[0].closedAt)
  })

  await t.test('out-of-order active snapshots do not revive a canonically canceled subscription', async () => {
    subscriptions.set(subId, { ...sub, status: 'canceled' })
    await billing.applyStripeEvent(event('customer.subscription.deleted'), options)
    await billing.applyStripeEvent(event('customer.subscription.updated'), options)
    const view = await billing.workspaceBillingView(admin, ws.id, env)
    assert.deepEqual([view.live, view.entitlementPlan], [false, 'free'])
    const grant = (await pool.query('select plan,"billingPlan" from mikka_workspace_entitlements where "workspaceId"=$1', [ws.id])).rows[0]
    assert.deepEqual(grant, { plan: 'enterprise', billingPlan: 'free' })
  })

  await t.test('a Workspace delivery failure survives APP commit and the same webhook repairs it', async () => {
    subscriptions.set(subId, sub)
    const trigger = `synthetic_billing_${randomUUID().replaceAll('-', '')}`
    await pool.query(`create function ${trigger}() returns trigger language plpgsql as $$ begin if NEW."workspaceId"='${ws.id}'::uuid then raise exception 'synthetic_workspace_outage'; end if; return NEW; end $$;
      create trigger ${trigger} before insert or update on mikka_workspace_entitlements for each row execute function ${trigger}()`)
    const pending = event()
    try {
      await assert.rejects(billing.applyStripeEvent(pending, options), (error: Error & { cause?: Error }) => /synthetic_workspace_outage/.test(`${error.message} ${error.cause?.message ?? ''}`))
      assert.equal((await pool.query('select count(*)::int n from billing_entitlement_outbox where "eventId"=$1 and "deliveredAt" is null', [pending.id])).rows[0].n, 1)
    } finally { await pool.query(`drop trigger ${trigger} on mikka_workspace_entitlements; drop function ${trigger}()`) }
    assert.equal(await billing.applyStripeEvent(pending, options), false)
    assert.equal((await pool.query('select count(*)::int n from billing_entitlement_outbox where "eventId"=$1 and "deliveredAt" is not null', [pending.id])).rows[0].n, 1)
  })

  await t.test('organization account designation is explicit, shared-only and preserves every account balance', async () => {
    const organizationId = randomUUID(), linked = await seedWorkspace(pool, admin, [{ userId: admin, role: 'admin' }])
    await pool.query('insert into mikka_organizations(id,name,"createdBy") values($1,$2,$3)', [organizationId, 'Billing organization', admin])
    await pool.query(`insert into mikka_organization_members("organizationId","userId",name,email,role) values($1,$2,'Billing owner','owner@example.invalid','owner')`, [organizationId, admin])
    await pool.query('insert into mikka_organization_workspaces("organizationId","workspaceId") values($1,$2),($1,$3)', [organizationId, ws.id, linked.id])
    assert.deepEqual(await organizationBilling.resolvePlatformBillingAccount(linked.id), { organizationId: null, accountWorkspaceId: linked.id })
    await assert.rejects(organizationBilling.setOrganizationBillingAccount(member, organizationId, ws.id))
    const personal = await seedPersonalWorkspace(pool, admin)
    await assert.rejects(organizationBilling.setOrganizationBillingAccount(admin, organizationId, personal), /personal_workspace/)
    await organizationBilling.setOrganizationBillingAccount(admin, organizationId, ws.id)
    assert.deepEqual(await organizationBilling.resolvePlatformBillingAccount(linked.id), { organizationId, accountWorkspaceId: ws.id })
    assert.equal((await pool.query('select "billingPlan" from mikka_organization_entitlements where "organizationId"=$1', [organizationId])).rows[0].billingPlan, 'pro')
    const { withSharedCredits } = await import('../lib/credit-shares'), store = new HostedUsageStore(pool), call = id('call')
    await withSharedCredits(linked.id, payer => store.reserve(payer, 'synthetic/organization', call))
    await store.settle(call, 100_000)
    const receipt = (await pool.query('select "workspaceId","usageWorkspaceId","billingOrganizationId" from hosted_usage where id=$1', [call])).rows[0]
    assert.deepEqual(receipt, { workspaceId: ws.id, usageWorkspaceId: linked.id, billingOrganizationId: organizationId })
    assert.equal((await pool.query('select count(*)::int n from workspace_credit_grants where "workspaceId"=$1', [linked.id])).rows[0].n, 0)
    await assert.rejects(pool.query('delete from mikka_organization_workspaces where "workspaceId"=$1', [ws.id]), /billing account/)
    await organizationBilling.setOrganizationBillingAccount(admin, organizationId, null)
    assert.deepEqual(await organizationBilling.resolvePlatformBillingAccount(linked.id), { organizationId: null, accountWorkspaceId: linked.id })
  })

  await t.test('legacy seat subscriptions keep their quantity and paid history but cannot cap members', async () => {
    const legacy = await seedWorkspace(pool, admin, [{ userId: admin, role: 'admin' }]), legacySubId = id('sub'), legacyInvoice = { ...invoice, id: id('in'), customer: id('cus'), subscription: legacySubId,
      lines: { has_more: false, data: [{ price: { id: 'price_legacy' }, quantity: 7, proration: false, period: { start, end } }] } }
    const old = { ...sub, id: legacySubId, customer: legacyInvoice.customer, metadata: { workspaceId: legacy.id }, latest_invoice: legacyInvoice,
      items: { data: [{ quantity: 7, current_period_end: end, price: { id: 'price_legacy', nickname: 'Legacy seats' } }] } }
    subscriptions.set(legacySubId, old)
    await billing.applyStripeEvent(event('customer.subscription.updated', old), options)
    const view = await billing.workspaceBillingView(admin, legacy.id, env)
    assert.deepEqual([view.billingModel, view.entitlementPlan, view.seats], ['legacy_seat', 'pro', 7])
    assert.equal((await pool.query('select count(*)::int n from workspace_credit_grants where "workspaceId"=$1', [legacy.id])).rows[0].n, 0, 'a historical price does not invent new monthly credits')
  })

  await t.test('auto-recharge limits and revocation require the owner, serialize revisions and never bypass Managed Payments', async () => {
    const { saveAutoRechargePolicy } = await import('../lib/billing/auto-recharge')
    const target = await seedWorkspace(pool, admin, [{ userId: admin, role: 'admin' }, { userId: member, role: 'admin' }])
    const value = { enabled: false, thresholdPoints: 100, amountPoints: 1000, monthlyCapPoints: 3000, expectedRevision: 0 }
    const requestsBefore = requests.length
    await rejects(saveAutoRechargePolicy(member, target.id, value), 'workspaceAccessDenied')
    const saved = await saveAutoRechargePolicy(admin, target.id, value)
    assert.deepEqual([saved.state, saved.enabled, saved.monthlyCapPoints, saved.revision], ['provider_unsupported', false, 3000, 1])
    await rejects(saveAutoRechargePolicy(admin, target.id, value), 'billingPolicyChanged')
    await assert.rejects(saveAutoRechargePolicy(admin, target.id, { ...value, expectedRevision: 1, monthlyCapPoints: 500 }))
    await assert.rejects(saveAutoRechargePolicy(admin, target.id, { ...value, expectedRevision: 1, enabled: true }))
    await rejects(saveAutoRechargePolicy(admin, target.id, { ...value, expectedRevision: 1, enabled: true, consent: true }), 'billingAutoRechargeUnavailable')
    assert.equal(requests.length, requestsBefore, 'saving or refusing a policy never issues a real or synthetic payment request')
    assert.equal((await pool.query(`select count(*)::int n from workspace_audit_events where "workspaceId"=$1 and action='billing.auto_recharge_changed'`, [target.id])).rows[0].n, 1)
    assert.equal((await pool.query('select "autoRechargeEnabled" from workspace_billing where "workspaceId"=$1', [target.id])).rows[0].autoRechargeEnabled, false)
    const organizationId = randomUUID()
    await pool.query(`insert into mikka_organizations(id,name,"createdBy") values($1,'Synthetic payment authority',$2)`, [organizationId, admin])
    await pool.query(`insert into mikka_organization_members("organizationId","userId",name,email,role) values($1,$2,'Owner','owner@example.invalid','owner'),($1,$3,'Admin','admin@example.invalid','admin')`, [organizationId, admin, member])
    await pool.query('insert into mikka_organization_workspaces("organizationId","workspaceId") values($1,$2)', [organizationId, target.id])
    await organizationBilling.setOrganizationBillingAccount(admin, organizationId, target.id)
    await rejects(saveAutoRechargePolicy(member, target.id, { ...value, expectedRevision: 1 }), 'workspaceAccessDenied')
    assert.equal((await saveAutoRechargePolicy(admin, target.id, { ...value, expectedRevision: 1, monthlyCapPoints: 2000 })).revision, 2)
  })

  await t.test('partial and full plan refunds append immutable receipts, revoke unused credits and cannot revive paid entitlements on replay', async () => {
    const store = new HostedUsageStore(pool), before = (await store.balance(ws.id)).plan, chargeId = id('ch')
    const first = { id: id('re'), amount: 1000, currency: 'usd', status: 'succeeded' }
    const second = { ...first, id: id('re') }
    const refunded = (items: typeof first[]) => event('charge.refunded', { id: chargeId, payment_intent: paymentId, currency: 'usd', refunds: { data: items, has_more: false } })
    const partial = refunded([first])
    await billing.applyStripeEvent(partial, options)
    assert.equal((await store.balance(ws.id)).plan, before - 5_000_000)
    assert.equal((await billing.workspaceBillingView(admin, ws.id, env)).entitlementPlan, 'pro')
    await Promise.all([billing.applyStripeEvent(refunded([first, second]), options), billing.applyStripeEvent(partial, options)])
    await billing.applyStripeEvent(event('invoice.paid', invoice), options)
    assert.equal((await store.balance(ws.id)).plan, 0)
    assert.equal((await store.balance(ws.id)).purchased, 0, 'a plan refund never invents a personal purchased-credit debt')
    assert.equal((await billing.workspaceBillingView(admin, ws.id, env)).entitlementPlan, 'free')
    const receipts = (await pool.query('select points,"amountCents",reason from workspace_credit_grants where "workspaceId"=$1 order by "createdAt",id', [ws.id])).rows
    assert.equal(receipts.find(row => row.reason === 'subscription').points, 1000)
    assert.equal(receipts.reduce((sum, row) => sum + row.points, 0), 0)
    assert.equal(receipts.reduce((sum, row) => sum + row.amountCents, 0), 0)
    const authority = (await pool.query('select plan,"billingPlan" from mikka_workspace_entitlements where "workspaceId"=$1', [ws.id])).rows[0]
    assert.deepEqual(authority, { plan: 'enterprise', billingPlan: 'free' }, 'operator grants retain their independent signed authority')
  })

  await t.test('a refund before its invoice and a concurrent invoice/refund both reconcile without a lost debit', async () => {
    for (const concurrent of [false, true]) {
      const target = await seedWorkspace(pool, admin, [{ userId: admin, role: 'admin' }]), sid = id('sub'), iid = id('in'), pid = id('pi')
      payments.set(pid, { id: pid, amount_received: 2000, currency: 'usd', metadata: {} })
      const paid = { ...invoice, id: iid, customer: id('cus'), subscription: sid, payment_intent: pid }
      invoices.set(iid, paid)
      const active = { ...sub, id: sid, customer: paid.customer, metadata: { workspaceId: target.id, billingModel: 'resource_v1' }, latest_invoice: paid }
      subscriptions.set(sid, active)
      const returned = event('charge.refunded', { id: id('ch'), payment_intent: pid, currency: 'usd', refunds: { has_more: false, data: [{ id: id('re'), amount: 2000, currency: 'usd', status: 'succeeded' }] } })
      const granted = event('invoice.paid', paid)
      if (concurrent) await Promise.all([billing.applyStripeEvent(returned, options), billing.applyStripeEvent(granted, options)])
      else {
        await billing.applyStripeEvent(returned, options)
        assert.equal((await pool.query('select count(*)::int n from workspace_credit_grants where "workspaceId"=$1', [target.id])).rows[0].n, 0)
        await billing.applyStripeEvent(granted, options)
      }
      assert.equal((await new HostedUsageStore(pool).balance(target.id)).plan, 0)
      assert.equal((await billing.workspaceBillingView(admin, target.id, env)).entitlementPlan, 'free')
      assert.equal((await pool.query('select sum(points)::int n from workspace_credit_grants where "workspaceId"=$1', [target.id])).rows[0].n, 0)
      assert.equal((await pool.query('select count(*)::int n from billing_refund_receipts where "paymentIntentId"=$1 and "reconciledAt" is null', [pid])).rows[0].n, 0)
    }
  })

  await t.test('current Stripe invoice payments apportion multiple paid sources and retain their cumulative refund ceiling', async () => {
    const target = await seedWorkspace(pool, admin, [{ userId: admin, role: 'admin' }]), sid = id('sub'), iid = id('in'), pids = [id('pi'), id('pi')]
    for (const pid of pids) payments.set(pid, { id: pid, amount_received: 1000, currency: 'usd', metadata: {} })
    invoicePayments.set(iid, pids.map(pid => ({ id: id('inpay'), amount_paid: 1000, currency: 'usd', invoice: iid, status: 'paid', payment: { type: 'payment_intent', payment_intent: pid } })))
    const paid = { ...invoice, id: iid, customer: id('cus'), subscription: sid, payment_intent: null }
    invoices.set(iid, paid)
    const active = { ...sub, id: sid, customer: paid.customer, metadata: { workspaceId: target.id, billingModel: 'resource_v1' }, latest_invoice: paid }
    subscriptions.set(sid, active)
    await billing.applyStripeEvent(event('invoice.paid', paid), options)
    const store = new HostedUsageStore(pool)
    assert.equal((await store.balance(target.id)).plan, 10_000_000)
    const excessive = event('charge.refunded', { id: id('ch'), payment_intent: pids[0], currency: 'usd', refunds: { has_more: false,
      data: [{ id: id('re'), amount: 1001, currency: 'usd', status: 'succeeded' }] } })
    await assert.rejects(billing.applyStripeEvent(excessive, options), /billing_refund_exceeds_payment/)
    assert.equal((await pool.query('select count(*)::int n from stripe_webhook_events where id=$1', [excessive.id])).rows[0].n, 0)
    assert.equal((await store.balance(target.id)).plan, 10_000_000)
    for (const [index, pid] of pids.entries()) {
      await billing.applyStripeEvent(event('charge.refunded', { id: id('ch'), payment_intent: pid, currency: 'usd', refunds: { has_more: false, data: [{ id: id('re'), amount: 1000, currency: 'usd', status: 'succeeded' }] } }), options)
      assert.equal((await store.balance(target.id)).plan, index === 0 ? 5_000_000 : 0)
      assert.equal((await billing.workspaceBillingView(admin, target.id, env)).entitlementPlan, index === 0 ? 'pro' : 'free')
    }
  })

  await t.test('plan refund and invoice-payment pagination remains atomic over real HTTP', async pagination => {
    const createPlan = async (legacyPayment = true) => {
      const target = await seedWorkspace(pool, admin, [{ userId: admin, role: 'admin' }])
      const sid = id('sub'), iid = id('in'), pid = id('pi')
      payments.set(pid, { id: pid, amount_received: 2000, currency: 'usd', metadata: {} })
      const paid = { ...invoice, id: iid, customer: id('cus'), subscription: sid, payment_intent: legacyPayment ? pid : null }
      const active = { ...sub, id: sid, customer: paid.customer, metadata: { workspaceId: target.id, billingModel: 'resource_v1' }, latest_invoice: paid }
      invoices.set(iid, paid)
      subscriptions.set(sid, active)
      return { target, pid, paid }
    }
    const state = async (workspaceIds: string[]) => {
      const [grants, billingRows, outbox, entitlements] = await Promise.all([
        pool.query('select * from workspace_credit_grants where "workspaceId"=any($1::uuid[]) order by id', [workspaceIds]),
        pool.query('select * from workspace_billing where "workspaceId"=any($1::uuid[]) order by "workspaceId"', [workspaceIds]),
        pool.query('select * from billing_entitlement_outbox where "workspaceId"=any($1::uuid[]) order by "eventId"', [workspaceIds]),
        pool.query('select * from mikka_workspace_entitlements where "workspaceId"=any($1::uuid[]) order by "workspaceId"', [workspaceIds]),
      ])
      return { grants: grants.rows, billing: billingRows.rows, outbox: outbox.rows, workspaceEntitlements: entitlements.rows }
    }
    const probeEventLock = async (delivery: ReturnType<typeof event>, held: boolean) => {
      const client = await pool.connect()
      try {
        await client.query('begin')
        await client.query("set local lock_timeout='100ms'")
        const insert = () => client.query('insert into stripe_webhook_events(id,type) values($1,$2)', [delivery.id, delivery.type])
        if (held) await assert.rejects(insert(), (error: unknown) => (error as { code?: string }).code === '55P03')
        else assert.equal((await insert()).rowCount, 1)
      } finally { await client.query('rollback'); client.release() }
    }
    const probeBillingLock = async (workspaceId: string, held: boolean) => {
      const client = await pool.connect()
      try {
        await client.query('begin')
        const result = await client.query('select pg_try_advisory_xact_lock(hashtextextended($1,0)) acquired', [`billing:${workspaceId}`])
        assert.equal(result.rows[0].acquired, !held)
      } finally { await client.query('rollback'); client.release() }
    }
    const foreign = await createPlan()
    await billing.applyStripeEvent(event('invoice.paid', foreign.paid), options)

    for (const embedded of [true, false]) {
      for (const fault of ['repeated', 'cycle', 'unending', 'empty'] as const) {
        await pagination.test(`plan refund ${fault} with ${embedded ? 'embedded' : 'fetched'} first page`, async tt => {
          const plan = await createPlan()
          await billing.applyStripeEvent(event('invoice.paid', plan.paid), options)
          const items = Array.from({ length: 24 }, () => ({ id: id('re'), amount: 1, currency: 'usd', status: 'succeeded' }))
          const chargeId = id('ch')
          const object: Record<string, unknown> = { id: chargeId, payment_intent: plan.pid, currency: 'usd',
            ...(embedded ? { refunds: { data: [items[0]], has_more: true } } : {}) }
          const delivery = event('charge.refunded', object), workspaceIds = [plan.target.id, foreign.target.id]
          const before = await state(workspaceIds)
          let listGets = 0, breakerHit = false, recovering = false, lockWasHeld = false
          const fixture = await stripePaginationHttp(env.STRIPE_SECRET_KEY, async url => {
            if (url.pathname !== '/v1/refunds') return fake(`https://api.stripe.com${url.pathname}${url.search}`)
            assert.equal(url.searchParams.get('charge'), chargeId)
            assert.equal(url.searchParams.get('limit'), '100')
            listGets++
            if (!recovering && listGets === 1) { await probeEventLock(delivery, true); lockWasHeld = true }
            if (listGets > 22) { breakerHit = true; return Response.json({ error: 'fixture_safety_breaker' }, { status: 503 }) }
            const pageNumber = listGets + (embedded ? 1 : 0)
            if (recovering) return Response.json({ data: [items[pageNumber - 1]], has_more: pageNumber < 2 })
            const data = fault === 'empty' && pageNumber > 1 ? []
              : [items[fault === 'repeated' ? 0 : fault === 'cycle' ? (pageNumber - 1) % 2 : pageNumber - 1]]
            return Response.json({ data, has_more: true })
          })
          tt.after(() => fixture.close())
          const result = await billing.applyStripeEvent(delivery, { env, fetchImpl: fixture.fetchImpl }).then(() => null, (error: Error) => error)
          fixture.assertHealthy()
          const after = await state(workspaceIds)
          assert.deepEqual(after, before)
          assert.equal((await pool.query('select id from stripe_webhook_events where id=$1', [delivery.id])).rowCount, 0)
          assert.equal((await pool.query('select id from billing_refund_receipts where "paymentIntentId"=$1', [plan.pid])).rowCount, 0)
          await probeEventLock(delivery, false)
          tt.diagnostic(JSON.stringify({ event: delivery.id, paymentIntent: plan.pid, workspace: plan.target.id, embedded, fault,
            error: result?.message, listGets, breakerHit, lockWasHeld, eventLockReleased: true, billingLock: 'not acquired before pagination',
            before, after, requests: fixture.requests }))
          assert.equal(lockWasHeld, true)
          assert.ok(result instanceof Error)
          assert.equal(result.message, 'billing_refund_pagination_incomplete')
          assert.equal(breakerHit, false)
          const expectedPages = fault === 'repeated' || fault === 'empty' ? 2 : fault === 'cycle' ? 3 : 20
          assert.equal(listGets, expectedPages - (embedded ? 1 : 0))
          recovering = true
          listGets = 0
          const restored = await Promise.all([
            billing.applyStripeEvent(delivery, { env, fetchImpl: fixture.fetchImpl }),
            billing.applyStripeEvent(delivery, { env, fetchImpl: fixture.fetchImpl }),
          ])
          assert.deepEqual(restored.sort(), [false, true])
          assert.equal(await billing.applyStripeEvent(delivery, { env, fetchImpl: fixture.fetchImpl }), false)
          assert.equal(listGets, embedded ? 1 : 2)
          assert.equal((await pool.query('select id from stripe_webhook_events where id=$1', [delivery.id])).rowCount, 1)
          const receipts = (await pool.query('select * from billing_refund_receipts where "paymentIntentId"=$1 order by id', [plan.pid])).rows
          assert.equal(receipts.length, 2)
          assert.ok(receipts.every(row => row.reconciledAt))
          const settled = await state([plan.target.id])
          assert.equal(settled.grants.length, 2)
          assert.equal(settled.grants.reduce((sum, row) => sum + row.points, 0), 999)
          assert.equal(settled.grants.reduce((sum, row) => sum + row.amountCents, 0), 1998)
          assert.deepEqual(await state([foreign.target.id]), {
            grants: before.grants.filter(row => row.workspaceId === foreign.target.id),
            billing: before.billing.filter(row => row.workspaceId === foreign.target.id),
            outbox: before.outbox.filter(row => row.workspaceId === foreign.target.id),
            workspaceEntitlements: before.workspaceEntitlements.filter(row => row.workspaceId === foreign.target.id),
          })
          fixture.assertHealthy()
          tt.diagnostic(JSON.stringify({ event: delivery.id, recovered: restored, recoveryListGets: listGets, receipts, settled }))
        })
      }

      await pagination.test(`plan refund terminal page twenty with ${embedded ? 'embedded' : 'fetched'} first page`, async tt => {
        const plan = await createPlan()
        await billing.applyStripeEvent(event('invoice.paid', plan.paid), options)
        const items = Array.from({ length: 20 }, () => ({ id: id('re'), amount: 100, currency: 'usd', status: 'succeeded' }))
        let listGets = 0, detailGets = 0
        const fixture = await stripePaginationHttp(env.STRIPE_SECRET_KEY, url => {
          if (url.pathname === `/v1/refunds/${items[19].id}`) { detailGets++; return Response.json(items[19]) }
          if (url.pathname !== '/v1/refunds') return fake(`https://api.stripe.com${url.pathname}${url.search}`)
          const pageNumber = ++listGets + (embedded ? 1 : 0)
          assert.ok(pageNumber <= 20)
          assert.equal(url.searchParams.get('starting_after'), pageNumber === 1 ? null : items[pageNumber - 2].id)
          return Response.json({ data: pageNumber === 20 ? [items[0], { ...items[19], status: 'pending' }] : [items[pageNumber - 1]], has_more: pageNumber < 20 })
        })
        tt.after(() => fixture.close())
        const delivery = event('charge.refunded', { id: id('ch'), payment_intent: plan.pid, currency: 'usd',
          ...(embedded ? { refunds: { data: [items[0]], has_more: true } } : {}) })
        assert.equal(await billing.applyStripeEvent(delivery, { env, fetchImpl: fixture.fetchImpl }), true)
        assert.equal(await billing.applyStripeEvent(delivery, { env, fetchImpl: fixture.fetchImpl }), false)
        fixture.assertHealthy()
        assert.equal(listGets, embedded ? 19 : 20)
        assert.equal(detailGets, 1)
        const settled = await state([plan.target.id])
        assert.equal(settled.grants.length, 2)
        assert.equal(settled.grants.reduce((sum, row) => sum + row.points, 0), 0)
        assert.equal(settled.grants.reduce((sum, row) => sum + row.amountCents, 0), 0)
        assert.equal(settled.billing[0].billingPlan, 'free')
        assert.equal(settled.workspaceEntitlements[0].billingPlan, 'free')
        assert.equal((await pool.query('select id from billing_refund_receipts where "paymentIntentId"=$1', [plan.pid])).rowCount, 20)
        tt.diagnostic(JSON.stringify({ event: delivery.id, embedded, listGets, detailGets, receipts: 20, settled, requests: fixture.requests }))
      })
    }

    for (const fault of ['repeated', 'cycle', 'unending', 'empty', 'terminal-twenty'] as const) {
      await pagination.test(`invoice payments ${fault} preserve complete allocation and retry`, async tt => {
        const plan = await createPlan(false)
        const items = Array.from({ length: 24 }, () => ({ id: id('inpay'), amount_paid: 100, currency: 'usd', invoice: plan.paid.id,
          status: 'paid', payment: { type: 'payment_intent', payment_intent: plan.pid } }))
        const delivery = event('invoice.paid', plan.paid), before = await state([plan.target.id, foreign.target.id])
        let listGets = 0, breakerHit = false, recovering = false, lockWasHeld = false
        const fixture = await stripePaginationHttp(env.STRIPE_SECRET_KEY, async url => {
          if (url.pathname !== '/v1/invoice_payments') return fake(`https://api.stripe.com${url.pathname}${url.search}`)
          assert.equal(url.searchParams.get('invoice'), plan.paid.id)
          assert.equal(url.searchParams.get('status'), 'paid')
          assert.equal(url.searchParams.get('limit'), '100')
          listGets++
          if (!recovering && listGets === 1) { await probeBillingLock(plan.target.id, true); lockWasHeld = true }
          if (listGets > 22) { breakerHit = true; return Response.json({ error: 'fixture_safety_breaker' }, { status: 503 }) }
          if (recovering) return Response.json({ data: [{ ...items[listGets - 1], amount_paid: 1000 }], has_more: listGets < 2 })
          const data = fault === 'empty' && listGets > 1 ? []
            : [items[fault === 'repeated' ? 0 : fault === 'cycle' ? (listGets - 1) % 2 : listGets - 1]]
          return Response.json({ data, has_more: fault !== 'terminal-twenty' || listGets < 20 })
        })
        tt.after(() => fixture.close())
        const result = await billing.applyStripeEvent(delivery, { env, fetchImpl: fixture.fetchImpl }).then(value => value, (error: Error) => error)
        fixture.assertHealthy()
        await probeBillingLock(plan.target.id, false)
        assert.equal(lockWasHeld, true)
        if (fault !== 'terminal-twenty') {
          const after = await state([plan.target.id, foreign.target.id])
          assert.deepEqual(after, before)
          assert.equal((await pool.query('select id from stripe_webhook_events where id=$1', [delivery.id])).rowCount, 0)
          tt.diagnostic(JSON.stringify({ event: delivery.id, invoice: plan.paid.id, workspace: plan.target.id, fault,
            error: result instanceof Error ? result.message : result, listGets, breakerHit, lockWasHeld, lockReleased: true,
            before, after, requests: fixture.requests }))
          assert.ok(result instanceof Error)
          assert.equal(result.message, 'billing_invoice_payments_incomplete')
          assert.equal(breakerHit, false)
          assert.equal(listGets, fault === 'repeated' || fault === 'empty' ? 2 : fault === 'cycle' ? 3 : 20)
          recovering = true
          listGets = 0
          const restored = await Promise.all([
            billing.applyStripeEvent(delivery, { env, fetchImpl: fixture.fetchImpl }),
            billing.applyStripeEvent(delivery, { env, fetchImpl: fixture.fetchImpl }),
          ])
          assert.deepEqual(restored.sort(), [false, true])
          assert.equal(listGets, 2)
        } else {
          assert.equal(result, true)
          assert.equal(listGets, 20)
        }
        assert.equal(await billing.applyStripeEvent(delivery, { env, fetchImpl: fixture.fetchImpl }), false)
        assert.equal((await pool.query('select id from stripe_webhook_events where id=$1', [delivery.id])).rowCount, 1)
        const settled = await state([plan.target.id])
        assert.equal(settled.grants.length, 1)
        assert.equal(settled.grants[0].points, 1000)
        assert.deepEqual(settled.grants[0].paymentAllocations, { [plan.pid]: { paidCents: 2000, totalCents: 2000 } })
        assert.equal(settled.billing[0].billingPlan, 'pro')
        assert.equal(settled.workspaceEntitlements[0].billingPlan, 'pro')
        assert.deepEqual(await state([foreign.target.id]), {
          grants: before.grants.filter(row => row.workspaceId === foreign.target.id),
          billing: before.billing.filter(row => row.workspaceId === foreign.target.id),
          outbox: before.outbox.filter(row => row.workspaceId === foreign.target.id),
          workspaceEntitlements: before.workspaceEntitlements.filter(row => row.workspaceId === foreign.target.id),
        })
        fixture.assertHealthy()
        tt.diagnostic(JSON.stringify({ event: delivery.id, fault, listGets, settled, requests: fixture.requests }))
      })
    }
  })

  await t.test('locked intro-offer Checkout verifies coupon, clamps expires_at to endAt, and stays consistent with catalog', async () => {
    const { resetRuntimeConfig, RUNTIME_CONFIG_DEFINITIONS, setRuntimeConfigAdapter } = await import('../lib/runtime-config')
    const { resolveBillingCatalog, clearBillingCatalogCache } = await import('../lib/billing/catalog')
    const target = await seedWorkspace(pool, admin, [{ userId: admin, role: 'admin' }])
    const offerEnv = { ...env, NODE_ENV: 'test' }
    const startAt = new Date(Date.now() - 60_000).toISOString()
    const endAt = new Date(Date.now() + 3_600_000).toISOString()
    const offer = {
      id: 'pg17-intro-month',
      kind: 'intro_period' as const,
      planId: 'pro',
      introAmountCents: 500,
      introInterval: 'month' as const,
      regularAmountCents: 2000,
      regularInterval: 'month' as const,
      introCreditCents: 500,
      stripeCouponId: 'coupon_pg17_intro',
      startAt,
      endAt,
    }
    coupons.set('coupon_pg17_intro', {
      id: 'coupon_pg17_intro',
      valid: true,
      duration: 'once',
      amount_off: 1500,
      currency: 'usd',
    })
    let loads = 0
    const installOfferFixture = (value: typeof offer) => {
      resetRuntimeConfig()
      setRuntimeConfigAdapter({ name: 'checkout-fixture', async fetchPayloads() {
        loads++
        return { [RUNTIME_CONFIG_DEFINITIONS.billingActiveOffer.flag]: value }
      } })
    }
    try {
      clearBillingCatalogCache()
      installOfferFixture(offer)
      const beforeCatalog = await resolveBillingCatalog({ workspaceId: target.id, env: offerEnv, fetchImpl: fake, bypassCache: true })
      assert.equal(beforeCatalog.activeOffer?.id, offer.id)
      assert.equal(loads, 1, 'catalog obtained the initial remote-config offer')
      assert.deepEqual(beforeCatalog.plans.map(p => [p.stripePriceId, p.amountCents, p.includedCreditCents]), [[salePrice.id, 2000, 2000]])

      const beforeLen = requests.length
      await billing.planCheckoutUrl(admin, target.id, back, fake, offerEnv)
      const checkoutReq = requests.slice(beforeLen).find(row => row.url.endsWith('/checkout/sessions') && row.method === 'POST')!
      const body = new URLSearchParams(checkoutReq.body)
      assert.equal(body.get('line_items[0][price]'), salePrice.id)
      assert.equal(body.get('discounts[0][coupon]'), 'coupon_pg17_intro')
      assert.equal(body.get('metadata[mikka_offer_id]'), offer.id)
      assert.equal(body.get('subscription_data[metadata][mikka_intro_credit_cents]'), '500')
      // Checkout session expires_at must be clamped to offer endAt (1h < standard 2h).
      assert.equal(Number(body.get('expires_at')), Math.floor(Date.parse(endAt) / 1000))

      // While that Checkout is open, catalog still surfaces the exact matching offer, but hides a different offer ID.
      const openCatalog = await resolveBillingCatalog({ workspaceId: target.id, env: offerEnv, fetchImpl: fake })
      assert.equal(openCatalog.activeOffer?.id, offer.id)
      const differentOfferCatalog = await resolveBillingCatalog({
        workspaceId: target.id,
        env: offerEnv,
        fetchImpl: fake,
        activeOfferOverride: { ...offer, id: 'pg17-different-offer' },
      })
      assert.equal(differentOfferCatalog.activeOffer, null)

      // Once an unpaid Checkout closes without subscription/grant, workspace remains eligible.
      await pool.query('update billing_checkout_requests set "closedAt"=now() where "workspaceId"=$1', [target.id])
      const afterCloseCatalog = await resolveBillingCatalog({
        workspaceId: target.id,
        env: offerEnv,
        fetchImpl: fake,
        activeOfferOverride: { ...offer, id: 'pg17-different-offer' },
      })
      assert.equal(afterCloseCatalog.activeOffer?.id, 'pg17-different-offer')

      // If the Stripe coupon becomes exhausted/invalid, Checkout re-checks live and omits the broken coupon/offer cleanly.
      coupons.set('coupon_pg17_intro', {
        id: 'coupon_pg17_intro',
        valid: false,
        duration: 'once',
        amount_off: 1500,
        currency: 'usd',
      })
      const exhaustedLen = requests.length
      await billing.planCheckoutUrl(admin, target.id, back, fake, offerEnv)
      const exhaustedReq = requests.slice(exhaustedLen).find(row => row.url.endsWith('/checkout/sessions') && row.method === 'POST')!
      const exhaustedBody = new URLSearchParams(exhaustedReq.body)
      assert.equal(exhaustedBody.get('discounts[0][coupon]'), null)
      assert.equal(exhaustedBody.get('metadata[mikka_offer_id]'), null)
      assert.equal(exhaustedBody.get('subscription_data[metadata][mikka_intro_credit_cents]'), null)

      // An offer expiring in 31m+500ms (< 35m admission margin) must drop cleanly rather than
      // persisting an un-postable Checkout request that locks the workspace for 32 minutes.
      await pool.query('update billing_checkout_requests set "closedAt"=now() where "workspaceId"=$1', [target.id])
      coupons.set('coupon_pg17_intro', {
        id: 'coupon_pg17_intro',
        valid: true,
        duration: 'once',
        amount_off: 1500,
        currency: 'usd',
      })
      const boundaryOffer = { ...offer, endAt: new Date(Date.now() + 31 * 60_000 + 500).toISOString() }
      installOfferFixture(boundaryOffer)
      const boundaryCatalog = await resolveBillingCatalog({ workspaceId: target.id, env: offerEnv, fetchImpl: fake, bypassCache: true })
      assert.equal(loads, 2, 'catalog fetched the replacement offer before evaluating its cutoff')
      assert.equal(boundaryCatalog.activeOffer, null)
      const boundaryLen = requests.length
      const boundaryRes = await billing.planCheckoutUrl(admin, target.id, back, fake, offerEnv)
      assert.equal(boundaryRes.url, 'https://checkout.stripe.com/c/pay_synthetic')
      const boundaryReq = requests.slice(boundaryLen).find(row => row.url.endsWith('/checkout/sessions') && row.method === 'POST')!
      const boundaryBody = new URLSearchParams(boundaryReq.body)
      assert.equal(boundaryBody.get('discounts[0][coupon]'), null)
      assert.equal(boundaryBody.get('metadata[mikka_offer_id]'), null)
    } finally {
      coupons.delete('coupon_pg17_intro')
      resetRuntimeConfig()
      clearBillingCatalogCache()
    }
  })

  await t.test('per_seat plan checkout/webhook/proration and paid-plan overage default-off/cap policy', async () => {
    const teamAdmin = await seedUser(pool, 'billing-seat-admin')
    const seatM2 = await seedUser(pool, 'billing-seat-m2')
    const seatM3 = await seedUser(pool, 'billing-seat-m3')
    const teamWs = await seedWorkspace(pool, teamAdmin, [
      { userId: teamAdmin, role: 'admin' },
      { userId: seatM2, role: 'member' },
      { userId: seatM3, role: 'member' },
    ])
    const { saveOveragePolicy } = await import('../lib/billing/overage')
    const seatEnv = { ...env, STRIPE_TEAM_RESOURCE_PRICE_ID: 'price_seat_pro' }
    const seatPrice = {
      id: 'price_seat_pro',
      active: true,
      currency: 'usd',
      type: 'recurring',
      billing_scheme: 'per_unit',
      unit_amount: 2000,
      recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
      metadata: { mikka_billing_model: 'resource_v1', mikka_plan: 'pro', mikka_pricing_model: 'at_cost_v1', mikka_seat_model: 'per_seat' },
    }
    const seatCus = id('cus')
    const seatSubId = id('sub')
    const seatInvCreate = id('in')
    const seatPiCreate = id('pi')
    const seatInvUpdate = id('in')
    const seatPiUpdate = id('pi')
    payments.set(seatPiCreate, { id: seatPiCreate, amount_received: 6000, currency: 'usd', metadata: {} })
    payments.set(seatPiUpdate, { id: seatPiUpdate, amount_received: 1080, currency: 'usd', metadata: {} })
    invoices.set(seatInvCreate, {
      id: seatInvCreate,
      customer: seatCus,
      subscription: seatSubId,
      payment_intent: seatPiCreate,
      status: 'paid',
      amount_paid: 6000,
      currency: 'usd',
      billing_reason: 'subscription_create',
      lines: { has_more: false, data: [{ price: { id: 'price_seat_pro' }, quantity: 3, proration: false, period: { start, end } }] },
    })
    invoices.set(seatInvUpdate, {
      id: seatInvUpdate,
      customer: seatCus,
      subscription: seatSubId,
      payment_intent: seatPiUpdate,
      status: 'paid',
      amount_paid: 1080,
      total_excluding_tax: 1000,
      currency: 'usd',
      billing_reason: 'subscription_update',
      lines: { has_more: false, data: [{ price: { id: 'price_seat_pro' }, quantity: 4, proration: true, amount_excluding_tax: 1000, period: { start, end } }] },
    })
    const seatSub = {
      id: seatSubId,
      customer: seatCus,
      status: 'active',
      metadata: { workspaceId: teamWs.id, billingModel: 'resource_v1', seatModel: 'per_seat' },
      latest_invoice: invoices.get(seatInvCreate),
      items: { data: [{ quantity: 3, current_period_end: end, price: { id: 'price_seat_pro', nickname: 'Team per-seat' } }] },
    }
    const seatFetch = (async (input: string, init: RequestInit = {}) => {
      const url = new URL(input)
      if (url.pathname === '/v1/prices/price_seat_pro') return Response.json(seatPrice)
      if (url.pathname === '/v1/customers') {
        customers.set(teamWs.id, seatCus)
        return Response.json({ id: seatCus })
      }
      return fake(input, init)
    }) as typeof fetch

    const beforeLen = requests.length
    const checkout = await billing.planCheckoutUrl(teamAdmin, teamWs.id, back, seatFetch, seatEnv)
    assert.equal(checkout.url, 'https://checkout.stripe.com/c/pay_synthetic')
    const req = requests.slice(beforeLen).find(r => r.url.endsWith('/checkout/sessions') && r.method === 'POST')!
    const reqBody = new URLSearchParams(req.body)
    assert.equal(reqBody.get('line_items[0][quantity]'), '3')
    assert.equal(reqBody.get('subscription_data[metadata][seatModel]'), 'per_seat')

    subscriptions.set(seatSubId, seatSub)

    assert.equal(await billing.applyStripeEvent(event('customer.subscription.updated', seatSub), { env: seatEnv, fetchImpl: seatFetch }), true)
    assert.equal(await billing.applyStripeEvent(event('invoice.paid', invoices.get(seatInvUpdate)!), { env: seatEnv, fetchImpl: seatFetch }), true)
    // Seat-reduction credit invoice with negative total_excluding_tax succeeds without issuing credits.
    const creditInv = {
      id: id('in'),
      customer: seatCus,
      subscription: seatSubId,
      payment_intent: null,
      status: 'paid',
      amount_paid: 0,
      total_excluding_tax: -500,
      subtotal_excluding_tax: -500,
      currency: 'usd',
      billing_reason: 'subscription_update',
      lines: { has_more: false, data: [{ price: { id: 'price_seat_pro' }, quantity: 3, proration: true, amount_excluding_tax: -500, period: { start, end } }] },
    }
    invoices.set(creditInv.id, creditInv)
    assert.equal(await billing.applyStripeEvent(event('invoice.paid', creditInv), { env: seatEnv, fetchImpl: seatFetch }), true)

    const grantRows = (await pool.query(
      'SELECT points, bucket, reason FROM workspace_credit_grants WHERE "workspaceId"=$1 ORDER BY "createdAt" ASC, id ASC',
      [teamWs.id],
    )).rows
    assert.deepEqual(grantRows.map(r => [r.points, r.bucket, r.reason]), [
      [6000, 'plan', 'subscription'],
      [1000, 'plan', 'subscription'],
    ])

    // Top-up credits exist, but paid-plan overage is OFF by default so usage stops once plan credits run out.
    await pool.query(
      `INSERT INTO workspace_credit_grants (id,"workspaceId",bucket,points,reason,"externalId","expiresAt") VALUES ($1,$2,'purchased',5000,'purchase',$3,now()+interval '365 days')`,
      [randomUUID(), teamWs.id, `topup:${randomUUID()}`],
    )
    const store = new HostedUsageStore(pool)
    const { hostedPointsRefusal, hostedPointsHere } = await import('../lib/points-fallback')
    // Leave 5 credits (50,000 microUSD) < fixed 100,000 hold; a lone model call can consume the last 5 plan credits without touching top-ups.
    const almostAllPlan = `call-${randomUUID()}`
    await store.reserve(teamWs.id, 'fixture/model', almostAllPlan, {}, 69_950_000)
    await store.settle(almostAllPlan, 69_950_000, 10, 10)
    const lastPlanCall = `last-plan-${randomUUID()}`
    await store.reserve(teamWs.id, 'fixture/model', lastPlanCall, {}, 100_000)
    await store.settle(lastPlanCall, 120_000, 10, 10)
    const lastPlanRow = (await pool.query('SELECT "planMicroUsd"::int AS plan,"purchasedMicroUsd"::int AS p,"unpaidMicroUsd"::int AS u,"platformMicroUsd"::int AS platform FROM hosted_usage WHERE id=$1', [lastPlanCall])).rows[0]
    assert.deepEqual(lastPlanRow, { plan: 50_000, p: 0, u: 70_000, platform: 70_000 })
    assert.equal((await store.balance(teamWs.id)).purchased, 50_000_000)
    await assert.rejects(store.canUseMikkaPaid(teamWs.id), { code: 'usage_budget_exhausted' })
    await assert.rejects(store.reserve(teamWs.id, 'fixture/model', `blocked-${randomUUID()}`, {}, 100_000), { code: 'usage_budget_exhausted' })
    assert.equal(await hostedPointsRefusal(teamWs.id, id => store.canUseMikkaPaid(id)), 'usage_budget_exhausted')
    if (process.env.MIKKA_EDITION === 'cloud') {
      assert.deepEqual(await hostedPointsHere(teamWs.id), { points: 0, refusal: 'usage_budget_exhausted' })
    }

    // Past-due status within paid-through billingExpiresAt still enforces disabled overage
    await pool.query('UPDATE workspace_billing SET status=\'past_due\' WHERE "workspaceId"=$1', [teamWs.id])
    await assert.rejects(store.canUseMikkaPaid(teamWs.id), { code: 'usage_budget_exhausted' })
    await pool.query('UPDATE workspace_billing SET status=\'active\' WHERE "workspaceId"=$1', [teamWs.id])

    // Enable overage with monthly cap of 500 credits (= 5,000,000 microUSD)
    const updatedOverage = await saveOveragePolicy(teamAdmin, teamWs.id, { enabled: true, monthlyCapPoints: 500, expectedRevision: 0 })
    assert.equal(updatedOverage.enabled, true)
    assert.equal(updatedOverage.monthlyCapPoints, 500)
    assert.equal(updatedOverage.revision, 1)

    const okOverage = `ovg-${randomUUID()}`
    await store.reserve(teamWs.id, 'fixture/model', okOverage, {}, 4_600_000)
    await store.settle(okOverage, 4_600_000, 10, 10)
    const overrunOverage = `ovg-overrun-${randomUUID()}`
    await store.reserve(teamWs.id, 'fixture/model', overrunOverage, {}, 100_000)
    await store.settle(overrunOverage, 900_000, 10, 10)
    const overrunRow = (await pool.query('SELECT "costMicroUsd"::int AS cost,"purchasedMicroUsd"::int AS p,"unpaidMicroUsd"::int AS u,"platformMicroUsd"::int AS platform FROM hosted_usage WHERE id=$1', [overrunOverage])).rows[0]
    assert.deepEqual(overrunRow, { cost: 900_000, p: 400_000, u: 500_000, platform: 500_000 })
    assert.equal((await store.balance(teamWs.id)).purchased, 45_000_000)
    await assert.rejects(store.reserve(teamWs.id, 'fixture/model', `ovg-cap-${randomUUID()}`, {}, 100_000), { code: 'usage_budget_exhausted' })
  })

  await t.test('mid-month Free-to-Pro upgrade excludes pre-upgrade Free top-up spend and refunded grants from overage cap', async () => {
    const owner = await seedUser(pool, 'ovg-win-owner')
    const ws = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }])
    const { readMonthlyOverageMicroUsd, saveOveragePolicy } = await import('../lib/billing/overage')
    const store = new HostedUsageStore(pool)

    // 1. User spends $10 (10,000,000 micro-USD) of top-ups on Free earlier in the same UTC month.
    await pool.query(
      `INSERT INTO workspace_credit_grants (id,"workspaceId",bucket,points,reason,"externalId","expiresAt")
       VALUES ($1,$2,'purchased',3000,'purchase',$3,now()+interval '365 days')`,
      [randomUUID(), ws.id, `topup:${randomUUID()}`],
    )
    const freeCall = `free-before-upgrade-${randomUUID()}`
    await pool.query(
      `INSERT INTO hosted_usage (id,"workspaceId",model,state,"costMicroUsd","purchasedMicroUsd","billingSource","createdAt","settledAt")
       VALUES ($1,$2,'fixture/model','settled',10000000,10000000,'credits',
         GREATEST(date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC', now() - interval '2 minutes'),
         now())`,
      [freeCall, ws.id],
    )

    // 2. Also insert an earlier plan grant that was 100% refunded covering that pre-upgrade time — must not leak Free spend.
    const refundedGrantId = randomUUID()
    await pool.query(
      `INSERT INTO workspace_credit_grants (id,"workspaceId",bucket,points,reason,"externalId","periodStart","expiresAt")
       VALUES ($1,$2,'plan','2000','subscription',$3,now()-interval '10 days',now()+interval '20 days'),
              ($4,$2,'plan','-2000','refund',$5,now()-interval '10 days',now()+interval '20 days')`,
      [refundedGrantId, ws.id, `inv-ref:${randomUUID()}`, randomUUID(), `ref:${randomUUID()}`],
    )
    await pool.query(
      `UPDATE workspace_credit_grants SET "parentGrantId"=$1 WHERE "workspaceId"=$2 AND reason='refund'`,
      [refundedGrantId, ws.id],
    )

    // 3. Mid-month upgrade to Pro (periodStart = now() - 10s, after freeCall), plan credits fully spent, overage cap = $10 (1000 credits).
    const proGrantId = randomUUID()
    await pool.query(
      `INSERT INTO workspace_billing ("workspaceId","billingModel","billingPlan","billingExpiresAt",status,"overageEnabled","overageMonthlyCapPoints","overageRevision")
       VALUES ($1,'resource_v1','pro',now()+interval '30 days','active',false,NULL,0)`,
      [ws.id],
    )
    await pool.query(
      `INSERT INTO workspace_credit_grants (id,"workspaceId",bucket,points,reason,"externalId","periodStart","expiresAt")
       VALUES ($1,$2,'plan',100,'subscription',$3,now()-interval '10 seconds',now()+interval '30 days')`,
      [proGrantId, ws.id, `inv-pro:${randomUUID()}`],
    )
    const consumePlan = `consume-plan-${randomUUID()}`
    await store.reserve(ws.id, 'fixture/model', consumePlan, {}, 1_000_000)
    await store.settle(consumePlan, 1_000_000, 10, 10)

    const saved = await saveOveragePolicy(owner, ws.id, { enabled: true, monthlyCapPoints: 1000, expectedRevision: 0 })
    assert.equal(saved.spentOveragePoints, 0, 'pre-upgrade Free top-up spend must not consume Pro overage cap')
    assert.equal(saved.remainingOveragePoints, 1000)
    assert.equal(await readMonthlyOverageMicroUsd(ws.id), 0)

    // 4. Paid-period overage spend IS counted and enforced up to the $10 cap.
    const paidOverage = `paid-ovg-${randomUUID()}`
    await store.reserve(ws.id, 'fixture/model', paidOverage, {}, 6_000_000)
    await store.settle(paidOverage, 6_000_000, 10, 10)
    assert.equal(await readMonthlyOverageMicroUsd(ws.id), 6_000_000)

    // 5. Mid-month renewal (new plan grant starting later) must NOT reset earlier paid-period overage in the same UTC month.
    await pool.query(
      `INSERT INTO workspace_credit_grants (id,"workspaceId",bucket,points,reason,"externalId","periodStart","expiresAt")
       VALUES ($1,$2,'plan',100,'subscription',$3,now()+interval '1 second',now()+interval '31 days')`,
      [randomUUID(), ws.id, `inv-renew:${randomUUID()}`],
    )
    assert.equal(await readMonthlyOverageMicroUsd(ws.id), 6_000_000)

    // Remaining overage cap is $4; settling $5 clamps purchased to $4 and puts $1 into unpaidMicroUsd.
    const finalOverage = `paid-ovg-clamp-${randomUUID()}`
    await store.reserve(ws.id, 'fixture/model', finalOverage, {}, 100_000)
    await store.settle(finalOverage, 5_000_000, 10, 10)
    const clamped = (await pool.query('SELECT "purchasedMicroUsd"::int AS p,"unpaidMicroUsd"::int AS u,"platformMicroUsd"::int AS platform FROM hosted_usage WHERE id=$1', [finalOverage])).rows[0]
    assert.deepEqual(clamped, { p: 4_000_000, u: 1_000_000, platform: 1_000_000 })
    await assert.rejects(store.reserve(ws.id, 'fixture/model', `paid-ovg-blocked-${randomUUID()}`, {}, 100_000), { code: 'usage_budget_exhausted' })
  })

  await t.test('G15-001: unauthorized overage, authorized overrun debt, zero cost, unknown-then-settled, and legacy NULL share one funding contract across store and readThreadCost', async () => {
    const { hostedBillingScope } = await import('../lib/abuse/context')
    const { executionBillingScope } = await import('../lib/billing/execution-scope')
    const { readThreadCost } = await import('../lib/thread-cost')
    const { saveOveragePolicy } = await import('../lib/billing/overage')
    const store = new HostedUsageStore(pool)
    const owner = await seedUser(pool, 'g15-funding-owner')
    const agent = await seedAgent(pool, owner)

    const settleInRun = async (workspaceId: string, runId: string, model: string, estimate: number, cost: number | null) => {
      const callId = `g15-${randomUUID()}`
      const scope = await executionBillingScope(pool, { workspaceId, ownerId: owner, runId })
      assert.ok(scope)
      await hostedBillingScope.run(
        { ...scope, billingAccountWorkspaceId: workspaceId },
        () => store.reserve(workspaceId, model, callId, {}, estimate),
      )
      await store.settle(callId, cost, 10, 5)
      return callId
    }

    // 1. Overage OFF + Overage cap exceeded: unauthorized excess is platform-covered, never charged or clawed back on top-up.
    const wsProtected = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }])
    const runProtected = await seedWorkRun(pool, { userId: owner, agentId: agent, workspaceId: wsProtected.id })
    await pool.query(
      `INSERT INTO workspace_billing ("workspaceId","billingModel","billingPlan","billingExpiresAt",status,"overageEnabled","overageMonthlyCapPoints","overageRevision")
       VALUES ($1,'resource_v1','pro',now()+interval '30 days','active',false,NULL,0)`,
      [wsProtected.id],
    )
    await pool.query(
      `INSERT INTO workspace_credit_grants (id,"workspaceId",bucket,points,reason,"externalId","periodStart","expiresAt") VALUES
        ($1,$2,'plan',5,'subscription',$3,now()-interval '1 day',now()+interval '29 days'),
        ($4,$2,'purchased',5000,'purchase',$5,NULL,now()+interval '365 days')`,
      [randomUUID(), wsProtected.id, `plan:${randomUUID()}`, randomUUID(), `topup:${randomUUID()}`],
    )
    await settleInRun(wsProtected.id, runProtected, 'claude-sonnet', 50_000, 120_000)
    await saveOveragePolicy(owner, wsProtected.id, { enabled: true, monthlyCapPoints: 40, expectedRevision: 0 })
    const unknownCall = await settleInRun(wsProtected.id, runProtected, 'claude-sonnet', 100_000, null)
    const beforeReconcile = await readThreadCost(pool, { ownerId: owner, workspaceId: wsProtected.id, runId: runProtected, groupBy: 'thread' })
    assert.deepEqual(beforeReconcile?.totals.credits, { microUsd: 50_000, unpricedReceipts: 1 })
    assert.deepEqual(beforeReconcile?.totals.covered, { microUsd: 70_000, receipts: 1 })

    await store.settle(unknownCall, 900_000, 10, 5)
    // Zero-cost settled receipt and historical NULL funding receipt on the same thread.
    await pool.query(
      `INSERT INTO hosted_usage (id,"workspaceId",model,state,"costMicroUsd","billingSource","usageRunId","usageThreadId","platformMicroUsd")
       VALUES ($1,$2,'claude-sonnet','settled',0,'credits',$3,$3,0),
              ($4,$2,'claude-sonnet','settled',33_000,'credits',$3,$3,NULL)`,
      [randomUUID(), wsProtected.id, runProtected, randomUUID()],
    )
    // Adding 200,000 purchased credit must not claw back the 70,000 + 500,000 unauthorized overage.
    const beforeTopUp = (await store.balance(wsProtected.id)).purchased
    assert.equal(beforeTopUp, 49_600_000)
    await pool.query(
      `INSERT INTO workspace_credit_grants (id,"workspaceId",bucket,points,reason,"externalId","expiresAt")
       VALUES ($1,$2,'purchased',20,'purchase',$3,now()+interval '365 days')`,
      [randomUUID(), wsProtected.id, `topup:${randomUUID()}`],
    )
    assert.equal((await store.balance(wsProtected.id)).purchased, beforeTopUp + 200_000)

    const threadView = await readThreadCost(pool, { ownerId: owner, workspaceId: wsProtected.id, runId: runProtected, groupBy: 'thread' })
    assert.deepEqual(threadView?.totals.credits, { microUsd: 450_000, unpricedReceipts: 0 })
    assert.deepEqual(threadView?.totals.covered, { microUsd: 570_000, receipts: 2 })
    assert.deepEqual(threadView?.totals.fundingUnknown, { microUsd: 33_000, receipts: 1 })
    assert.equal(
      (threadView?.totals.credits.microUsd ?? 0) + (threadView?.totals.covered.microUsd ?? 0) + (threadView?.totals.fundingUnknown.microUsd ?? 0),
      120_000 + 900_000 + 33_000,
    )
    const modelView = await readThreadCost(pool, { ownerId: owner, workspaceId: wsProtected.id, runId: runProtected, groupBy: 'model' })
    assert.deepEqual(modelView?.models?.[0]?.bySource.credits, { microUsd: 450_000, unpricedReceipts: 0 })
    assert.deepEqual(modelView?.models?.[0]?.covered, { microUsd: 570_000, receipts: 2 })
    assert.deepEqual(modelView?.models?.[0]?.fundingUnknown, { microUsd: 33_000, receipts: 1 })

    // 2. Authorized overrun debt: charged in full and recovered from subsequent top-up.
    const wsDebt = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }])
    const runDebt = await seedWorkRun(pool, { userId: owner, agentId: agent, workspaceId: wsDebt.id })
    await pool.query(
      `INSERT INTO workspace_credit_grants (id,"workspaceId",bucket,points,reason,"externalId","periodStart","expiresAt") VALUES
        ($1,$2,'plan',5,'subscription',$3,now()-interval '1 day',now()+interval '29 days'),
        ($4,$2,'purchased',5,'purchase',$5,NULL,now()+interval '365 days')`,
      [randomUUID(), wsDebt.id, `plan:${randomUUID()}`, randomUUID(), `topup:${randomUUID()}`],
    )
    await settleInRun(wsDebt.id, runDebt, 'claude-sonnet', 50_000, 200_000)
    assert.equal((await store.balance(wsDebt.id)).purchased, 0)
    await pool.query(
      `INSERT INTO workspace_credit_grants (id,"workspaceId",bucket,points,reason,"externalId","expiresAt")
       VALUES ($1,$2,'purchased',20,'purchase',$3,now()+interval '365 days')`,
      [randomUUID(), wsDebt.id, `topup:${randomUUID()}`],
    )
    assert.equal((await store.balance(wsDebt.id)).purchased, 100_000, '100k authorized overrun debt recovered from 200k top-up')
    const debtView = await readThreadCost(pool, { ownerId: owner, workspaceId: wsDebt.id, runId: runDebt, groupBy: 'thread' })
    assert.deepEqual(debtView?.totals.credits, { microUsd: 200_000, unpricedReceipts: 0 })
    assert.deepEqual(debtView?.totals.covered, { microUsd: 0, receipts: 0 })
  })
  await t.test('the selected new Price grants one paid period on signed invoice replay', tt => assertPaidCheckoutReplay(tt, { pool, admin, back, priceId: salePrice.id, env, fake, requests, sessions, subscriptions, invoices, payments }))
})

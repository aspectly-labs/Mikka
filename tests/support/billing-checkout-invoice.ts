import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import type { TestContext } from 'node:test'
import type { Pool } from 'pg'
import { runtimeEnv } from '../../lib/env/runtime.mjs'
import { seedWorkspace } from './workspace-admin-db'

type Fixture = {
  pool: Pool
  admin: string
  back: string
  priceId: string
  env: Record<string, string> & { STRIPE_WEBHOOK_SECRET: string }
  fake: typeof fetch
  requests: ReadonlyArray<{ url: string; method: string; body: string }>
  sessions: Map<string, Record<string, unknown>>
  subscriptions: Map<string, Record<string, unknown>>
  invoices: Map<string, Record<string, unknown>>
  payments: Map<string, { id: string; amount_received: number; currency: string; metadata: Record<string, string> }>
}

export async function assertPaidCheckoutReplay(t: TestContext, fixture: Fixture) {
  const { pool, admin, back, priceId, env, fake, requests, sessions, subscriptions, invoices, payments } = fixture
  t.mock.property(process, 'env', { ...runtimeEnv(), ...env, NODE_ENV: 'test', VERCEL: '', WORKFLOW_TARGET_WORLD: '' })
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input)
    assert.equal(url.origin, 'https://api.stripe.com', 'signed test must not issue external HTTP')
    return fake(url.href, init)
  })
  const { planCheckoutUrl } = await import('../../lib/billing/service')
  const target = await seedWorkspace(pool, admin, [{ userId: admin, role: 'admin' }])
  const before = requests.length
  await planCheckoutUrl(admin, target.id, back, fake, env, priceId)
  const post = requests.slice(before).find(r => r.method === 'POST' && new URL(r.url).pathname === '/v1/checkout/sessions')
  assert.ok(post)
  const params = new URLSearchParams(post.body)
  const metadata = { workspaceId: params.get('subscription_data[metadata][workspaceId]'),
    billingModel: params.get('subscription_data[metadata][billingModel]') }
  assert.deepEqual(metadata, { workspaceId: target.id, billingModel: 'resource_v1' })
  assert.deepEqual([params.get('line_items[0][price]'), params.get('line_items[0][quantity]'), params.get('discounts[0][coupon]')],
    [priceId, '1', null])
  const { rows: [checkout] } = await pool.query<{ sessionId: string; customerId: string; priceId: string }>(
    'select "sessionId","customerId","priceId" from billing_checkout_requests where "workspaceId"=$1', [target.id])
  assert.ok(checkout?.sessionId)
  assert.equal(checkout.priceId, priceId)
  const session = sessions.get(checkout.sessionId)
  assert.ok(session)
  const customer = checkout.customerId
  assert.ok(customer)
  assert.deepEqual([session.customer, session.client_reference_id, params.get('customer')], [customer, target.id, customer])

  const id = (prefix: string) => prefix + '_' + randomUUID().replaceAll('-', '')
  const subscriptionId = id('sub'), invoiceId = id('in'), paymentId = id('pi')
  const timestamp = Math.floor(Date.now() / 1000), start = timestamp - 60, end = start + 30 * 86400
  const paid = { id: invoiceId, customer, subscription: subscriptionId, payment_intent: paymentId, status: 'paid',
    amount_paid: 2000, currency: 'usd', billing_reason: 'subscription_create',
    lines: { has_more: false, data: [{ price: { id: priceId }, quantity: 1, proration: false, period: { start, end } }] } }
  payments.set(paymentId, { id: paymentId, amount_received: 2000, currency: 'usd', metadata: {} })
  invoices.set(invoiceId, paid)
  subscriptions.set(subscriptionId, { id: subscriptionId, customer, status: 'active', metadata, latest_invoice: paid,
    items: { data: [{ quantity: 1, current_period_end: end, price: { id: priceId } }] } })
  Object.assign(session, { status: 'complete', subscription: subscriptionId, url: null })

  const { POST } = await import('../../app/api/billing/stripe/route')
  const { createRequestScope, runRequestScope } = await import('../../apps/api/src/context')
  const body = JSON.stringify({ id: id('evt'), type: 'invoice.paid', data: { object: paid } })
  const signature = createHmac('sha256', env.STRIPE_WEBHOOK_SECRET).update(timestamp + '.' + body).digest('hex')
  const grants = async () => (await pool.query(
    'select "workspaceId", points::int as points, "amountCents", "stripeInvoiceId" from workspace_credit_grants where ("workspaceId"=$1 and bucket=\'plan\') or "stripeInvoiceId"=$2',
    [target.id, invoiceId])).rows
  assert.deepEqual(await grants(), [])
  for (let delivery = 0; delivery < 2; delivery++) {
    const request = new Request('http://127.0.0.1:3000/mikka/api/billing/stripe', { method: 'POST', body,
      headers: { 'content-type': 'application/json', 'stripe-signature': 't=' + timestamp + ',v1=' + signature } })
    const scope = createRequestScope(request)
    try {
      const response = await runRequestScope(scope, () => POST(request))
      assert.equal(response.status, 200)
      assert.deepEqual(await response.json(), { received: true })
    } finally {
      await scope.after.finish()
    }
    assert.deepEqual(await grants(), [{ workspaceId: target.id, points: 2000, amountCents: 2000, stripeInvoiceId: invoiceId }])
  }
}

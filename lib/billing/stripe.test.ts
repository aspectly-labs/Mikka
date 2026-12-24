import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import test from 'node:test'
import { configuredResourcePriceIds, defaultResourcePriceId, stripeConfig, stripeForm, stripePost, StripeRequestError, verifyStripeSignature } from './stripe'
import { resourcePrice, subscriptionEntitlement } from './resource-plan'
import { purchasedGrantExpiresAt } from './points'
import { projectStripeTopUpCatalog, resolveStripeTopUpPrice, resolveStripeTopUpPrices } from './top-up-catalog'

test('config is null without a key; form encoding nests the way Stripe expects', () => {
  assert.equal(stripeConfig({}), null)
  assert.equal(stripeConfig({ STRIPE_SECRET_KEY: 'sk_test_x' }), null)
  assert.deepEqual(stripeConfig({ MIKKA_EDITION: 'cloud', STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_TEAM_PRICE_ID: 'price_1' }), { secretKey: 'sk_test_x', teamPriceId: 'price_1', resourcePriceId: null, webhookSecret: null })
  const multi = stripeConfig({
    MIKKA_EDITION: 'cloud',
    STRIPE_SECRET_KEY: 'sk_test_x',
    STRIPE_PRO_RESOURCE_PRICE_ID: 'price_pro',
    STRIPE_TEAM_RESOURCE_PRICE_ID: 'price_team',
    STRIPE_ENTERPRISE_RESOURCE_PRICE_ID: 'price_ent',
  })
  assert.deepEqual(configuredResourcePriceIds(multi), ['price_pro', 'price_team', 'price_ent'])
  assert.equal(defaultResourcePriceId(multi), 'price_team')
  const proOnly = stripeConfig({
    MIKKA_EDITION: 'cloud',
    STRIPE_SECRET_KEY: 'sk_test_x',
    STRIPE_PRO_RESOURCE_PRICE_ID: 'price_pro',
  })
  assert.deepEqual(configuredResourcePriceIds(proOnly), ['price_pro'])
  assert.equal(defaultResourcePriceId(proOnly), 'price_pro')
  assert.deepEqual(
    configuredResourcePriceIds({ proResourcePriceId: 'price_same', resourcePriceId: 'price_same', enterpriseResourcePriceId: 'price_ent' }),
    ['price_same', 'price_ent'],
  )
  assert.deepEqual(stripeForm({ mode: 'subscription', line_items: [{ price: 'p', quantity: 2 }], metadata: { workspaceId: 'w' }, skip: undefined }),
    ['mode=subscription', 'line_items%5B0%5D%5Bprice%5D=p', 'line_items%5B0%5D%5Bquantity%5D=2', 'metadata%5BworkspaceId%5D=w'])
})

test('a resource price requires configured identity and explicit resource metadata', () => {
  const price = { id: 'price_resource', active: true, currency: 'usd', type: 'recurring', billing_scheme: 'per_unit', unit_amount: 2000,
    recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
    metadata: { mikka_billing_model: 'resource_v1', mikka_plan: 'pro', mikka_monthly_points: '2000' } }
  assert.deepEqual(resourcePrice(price, price.id), { id: price.id, plan: 'pro', monthlyPoints: 2000, amountCents: 2000, currency: 'usd', version: 'resource_v1', seatModel: 'per_workspace' })
  assert.deepEqual(resourcePrice({ ...price, metadata: { mikka_billing_model: 'resource_v1', mikka_plan: 'pro', mikka_pricing_model: 'at_cost_v1', mikka_seat_model: 'per_seat' } }, price.id), { id: price.id, plan: 'pro', monthlyPoints: 2000, amountCents: 2000, currency: 'usd', version: 'resource_v1', seatModel: 'per_seat' })
  assert.throws(() => resourcePrice({ ...price, metadata: { ...price.metadata, mikka_monthly_points: '1000', mikka_pricing_model: 'at_cost_v1' } }, price.id))
  assert.throws(() => resourcePrice({ ...price, metadata: { ...price.metadata, mikka_seat_model: 'org' } }, price.id))
  assert.throws(() => resourcePrice({ ...price, metadata: { ...price.metadata, mikka_billing_model: 'seat' } }, price.id))
  assert.throws(() => resourcePrice(price, 'price_legacy'))
  assert.throws(() => resourcePrice({ ...price, active: false }, price.id))
  assert.equal(resourcePrice({ ...price, active: false }, price.id, { requireActive: false }).plan, 'pro', 'archiving a price does not invalidate already-paid subscriptions')
  assert.throws(() => resourcePrice({ ...price, recurring: { ...price.recurring, interval: 'year' } }, price.id))
})

test('new offers require Stripe-authored 1:1 allowance and retain historical compatibility', () => {
  const metadata = { mikka_billing_model: 'resource_v1', mikka_plan: 'pro' }
  const price = { id: 'price_configured_allowance', active: true, currency: 'usd', type: 'recurring',
    billing_scheme: 'per_unit', unit_amount: 2000,
    recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' }, metadata }
  const priced = resourcePrice({ ...price, metadata: { ...metadata, mikka_monthly_points: '2000' } }, price.id)
  assert.equal(priced.amountCents, 2000)
  assert.equal(priced.monthlyPoints, 2000)
  assert.throws(() => resourcePrice({ ...price, metadata: { ...metadata, mikka_monthly_points: '0' } }, price.id), /billing_resource_price_invalid/)
  assert.throws(() => resourcePrice({ ...price, metadata: { ...metadata, mikka_monthly_points: '1500' } }, price.id), /billing_resource_price_invalid/)
  assert.equal(resourcePrice({ ...price, metadata: { ...metadata, mikka_monthly_points: '1500' } }, price.id, { requireActive: false }).monthlyPoints, 1500)
  assert.throws(() => resourcePrice(price, price.id), /billing_resource_price_invalid/)
  assert.throws(() => resourcePrice({ ...price, metadata: { ...metadata, mikka_monthly_points: '1500', mikka_seat_model: 'per_seat' } }, price.id), /billing_resource_price_invalid/)
  assert.equal(resourcePrice({ ...price, active: false }, price.id, { requireActive: false }).monthlyPoints, 2000)
})

test('top-up grants expire 12 UTC months after purchase including leap days', () => {
  assert.equal(purchasedGrantExpiresAt(new Date('2026-06-15T12:34:56.789Z')).toISOString(), '2027-06-15T12:34:56.789Z')
  assert.equal(purchasedGrantExpiresAt(new Date('2024-02-29T08:00:00.000Z')).toISOString(), '2025-02-28T08:00:00.000Z')
})

const TOP_UP_PRODUCT = { id: 'prod_credits_fixture', object: 'product', active: true, livemode: false, tax_code: 'txcd_10105002' }
const TOP_UP_TERMS = { unit_amount: 735, unit_amount_decimal: '735', custom_unit_amount: null, tax_behavior: 'unspecified' }
const TOP_UP_PRICE = {
  ...TOP_UP_TERMS, id: 'price_credits_fixture', object: 'price', active: true, livemode: false, type: 'one_time',
  currency: 'usd', billing_scheme: 'per_unit', recurring: null, tiers_mode: null, transform_quantity: null,
  currency_options: null, product: TOP_UP_PRODUCT,
}
const TOP_UP_ENV = {
  MIKKA_EDITION: 'cloud', STRIPE_SECRET_KEY: 'sk_test_top_up_fixture', STRIPE_POINTS_PRODUCT_ID: TOP_UP_PRODUCT.id,
  STRIPE_WEBHOOK_SECRET: 'whsec_top_up_fixture',
}
function pricePage(data: readonly unknown[], hasMore = false) {
  return Response.json({ object: 'list', data, has_more: hasMore })
}

test('top-up amounts come from one complete Stripe Product Price list, not the historical denominations', async () => {
  const seen: URL[] = []
  const config = stripeConfig({ ...TOP_UP_ENV, STRIPE_POINTS_PRODUCT_ID: `  ${TOP_UP_PRODUCT.id}  ` })
  assert.equal(config?.pointsProductId, TOP_UP_PRODUCT.id)
  const prices = await resolveStripeTopUpPrices(config, async (input, init) => {
    seen.push(new URL(String(input)))
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer sk_test_top_up_fixture')
    assert.equal(init?.method ?? 'GET', 'GET')
    return pricePage([
      { ...TOP_UP_PRICE, id: 'price_higher_fixture', unit_amount: 4210, unit_amount_decimal: '4210.00' },
      { ...TOP_UP_PRICE, currency_options: { usd: TOP_UP_TERMS } },
    ])
  })
  assert.equal(seen.length, 1)
  assert.equal(seen[0].origin + seen[0].pathname, 'https://api.stripe.com/v1/prices')
  assert.deepEqual(Object.fromEntries(['product', 'active', 'type', 'currency', 'limit'].map(key => [key, seen[0].searchParams.get(key)])), {
    product: TOP_UP_PRODUCT.id, active: 'true', type: 'one_time', currency: 'usd', limit: '100',
  })
  assert.deepEqual(seen[0].searchParams.getAll('expand[]'), ['data.product', 'data.currency_options'])
  assert.deepEqual(prices, [
    { priceId: TOP_UP_PRICE.id, productId: TOP_UP_PRODUCT.id, amountCents: 735, currency: 'usd', livemode: false },
    { priceId: 'price_higher_fixture', productId: TOP_UP_PRODUCT.id, amountCents: 4210, currency: 'usd', livemode: false },
  ])
  const live = stripeConfig({ ...TOP_UP_ENV, STRIPE_SECRET_KEY: 'rk_live_top_up_fixture' })
  assert.equal((await resolveStripeTopUpPrices(live, async () => pricePage([
    { ...TOP_UP_PRICE, livemode: true, product: { ...TOP_UP_PRODUCT, livemode: true } },
  ])))[0]?.livemode, true)
})

test('top-up catalog never falls back on missing configuration, failed or ambiguous Stripe observations', async t => {
  t.mock.method(console, 'error', () => {})
  let outbound = 0
  const countFetch: typeof fetch = async () => { outbound++; return pricePage([TOP_UP_PRICE]) }
  for (const config of [
    null,
    stripeConfig({ ...TOP_UP_ENV, STRIPE_POINTS_PRODUCT_ID: undefined }),
    stripeConfig({ ...TOP_UP_ENV, STRIPE_POINTS_PRODUCT_ID: 'price_not_a_product' }),
    stripeConfig({ ...TOP_UP_ENV, STRIPE_SECRET_KEY: 'not_a_stripe_key' }),
    stripeConfig({ ...TOP_UP_ENV, STRIPE_WEBHOOK_SECRET: undefined }),
  ]) assert.deepEqual(await resolveStripeTopUpPrices(config, countFetch), [])
  assert.equal(outbound, 0)

  const config = stripeConfig(TOP_UP_ENV)
  for (const [name, response] of [
    ['empty', pricePage([])], ['partial', pricePage([TOP_UP_PRICE], true)],
    ['missing completeness', Response.json({ object: 'list', data: [TOP_UP_PRICE] })],
    ['duplicate cents', pricePage([TOP_UP_PRICE, { ...TOP_UP_PRICE, id: 'price_replaced' }])],
    ['duplicate ID', pricePage([TOP_UP_PRICE, { ...TOP_UP_PRICE, unit_amount: 500, unit_amount_decimal: '500' }])],
    ['provider error', new Response(null, { status: 503 })], ['bad JSON', new Response('not JSON')],
  ] as const) assert.deepEqual(await resolveStripeTopUpPrices(config, async () => response), [], name)
  assert.deepEqual(await resolveStripeTopUpPrices(config, async () => { throw new Error('network') }), [])
})

test('a fresh Checkout selection must still be the exact Price disclosed by the catalog', async t => {
  t.mock.method(console, 'error', () => {})
  const config = stripeConfig(TOP_UP_ENV)
  let rows = [TOP_UP_PRICE]
  let reads = 0
  const read: typeof fetch = async (input, init) => {
    assert.equal(new URL(String(input)).pathname, '/v1/prices')
    assert.equal(init?.method ?? 'GET', 'GET')
    reads++
    return pricePage(rows)
  }
  const { topUpPrices: [displayed] } = projectStripeTopUpCatalog(await resolveStripeTopUpPrices(config, read))
  assert.deepEqual(displayed, { priceId: TOP_UP_PRICE.id, amountCents: 735, currency: 'usd' })
  assert.deepEqual(await resolveStripeTopUpPrice(config, displayed.priceId, read), {
    ...displayed, productId: TOP_UP_PRODUCT.id, livemode: false,
  })

  rows = [{ ...TOP_UP_PRICE, id: 'price_replacement_same_cents' }]
  assert.equal(await resolveStripeTopUpPrice(config, displayed.priceId, read), null, 'same amount never substitutes another stripe Price')
  assert.equal((await resolveStripeTopUpPrice(config, rows[0].id, read))?.priceId, rows[0].id)
  assert.equal(await resolveStripeTopUpPrice(config, '735', read), null, 'dollars are not a Checkout selection')
  assert.equal(await resolveStripeTopUpPrice(stripeConfig({ ...TOP_UP_ENV, STRIPE_WEBHOOK_SECRET: undefined }), rows[0].id, read), null)
  assert.equal(reads, 4)
  assert.equal(await resolveStripeTopUpPrice(config, rows[0].id, async () => pricePage(rows, true)), null)
})

test('a malformed, foreign or non-fixed Stripe Price invalidates the dedicated catalog', async t => {
  t.mock.method(console, 'error', () => {})
  const config = stripeConfig(TOP_UP_ENV)
  for (const [name, changes] of [
    ['inactive price', { active: false }], ['inactive product', { product: { ...TOP_UP_PRODUCT, active: false } }],
    ['wrong product', { product: { ...TOP_UP_PRODUCT, id: 'prod_other' } }],
    ['unexpanded product', { product: TOP_UP_PRODUCT.id }],
    ['unverified tax class', { product: { ...TOP_UP_PRODUCT, tax_code: null } }],
    ['wrong Price mode', { livemode: true }], ['wrong Product mode', { product: { ...TOP_UP_PRODUCT, livemode: true } }],
    ['foreign currency', { currency: 'eur' }], ['unincluded alternate currency options', { currency_options: undefined }],
    ['alternative currency', { currency_options: { eur: TOP_UP_TERMS } }],
    ['inconsistent default currency', { currency_options: { usd: { ...TOP_UP_TERMS, unit_amount: 740, unit_amount_decimal: '740' } } }],
    ['custom amount', { custom_unit_amount: { preset: 735 } }], ['fractional cent', { unit_amount_decimal: '735.00001' }],
    ['invalid cents', { unit_amount: 0, unit_amount_decimal: null }], ['fractional integer field', { unit_amount: 735.5 }],
    ['tiered', { billing_scheme: 'tiered' }], ['recurring', { type: 'recurring', recurring: { interval: 'month' } }],
    ['adjusted quantity', { transform_quantity: { divide_by: 2, round: 'down' } }],
    ['tax inclusive', { tax_behavior: 'inclusive' }],
  ] as const) assert.deepEqual(await resolveStripeTopUpPrices(config, async () => pricePage([
    { ...TOP_UP_PRICE, id: 'price_wrong_fixture', unit_amount: 500, unit_amount_decimal: '500', ...changes }, TOP_UP_PRICE,
  ])), [], name)
})

test('paid entitlements expire; unpaid, canceled and unrecognized plans cannot grant access', () => {
  const now = new Date('2026-11-10T00:00:00Z'), end = Math.floor(now.getTime() / 1000) + 86400
  const input = { status: 'active', paid: true, plan: 'pro' as const, periodEnd: end, now }
  assert.equal(subscriptionEntitlement(input).plan, 'pro')
  for (const status of ['canceled', 'unpaid', 'incomplete', 'incomplete_expired', 'paused', 'trialing']) {
    assert.equal(subscriptionEntitlement({ ...input, status }).plan, 'free')
  }
  assert.equal(subscriptionEntitlement({ ...input, paid: false }).plan, 'free')
  assert.equal(subscriptionEntitlement({ ...input, paid: false, previousPaidUntil: new Date((end - 60) * 1000) }).expiresAt?.getTime(), (end - 60) * 1000)
  assert.equal(subscriptionEntitlement({ ...input, periodEnd: null }).plan, 'free')
  assert.equal(subscriptionEntitlement({ ...input, plan: null }).plan, 'free')
  assert.equal(subscriptionEntitlement({ ...input, status: 'past_due', previousPaidUntil: new Date((end - 60) * 1000) }).expiresAt?.getTime(), (end - 60) * 1000)
})

test('requests carry the key as a bearer header; failures keep only the status', async () => {
  const seen: Array<[string, RequestInit]> = []
  const ok = (async (url: string, init: RequestInit) => { seen.push([url, init]); return new Response(JSON.stringify({ url: 'https://billing.stripe.com/s' })) }) as unknown as typeof fetch
  assert.deepEqual(await stripePost({ secretKey: 'sk_test_x', teamPriceId: null, webhookSecret: null }, 'billing_portal/sessions', { customer: 'cus_1' }, ok), { url: 'https://billing.stripe.com/s' })
  assert.equal(seen[0][0], 'https://api.stripe.com/v1/billing_portal/sessions')
  assert.equal((seen[0][1].headers as Record<string, string>).authorization, 'Bearer sk_test_x')
  const failing = (async () => new Response('{"error":{"message":"secret detail"}}', { status: 402 })) as unknown as typeof fetch
  await assert.rejects(stripePost({ secretKey: 'k', teamPriceId: null, webhookSecret: null }, 'x', {}, failing), (error: unknown) => error instanceof StripeRequestError && error.status === 402 && !error.message.includes('secret detail'))
})

test('webhook signatures: valid, tampered, stale and missing', () => {
  const secret = 'whsec_test', body = '{"id":"evt_1"}', now = 1_800_000_000_000
  const t = Math.floor(now / 1000)
  const sig = createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')
  assert.equal(verifyStripeSignature(body, `t=${t},v1=${sig}`, secret, now), true)
  assert.equal(verifyStripeSignature(`${body} `, `t=${t},v1=${sig}`, secret, now), false)
  assert.equal(verifyStripeSignature(body, `t=${t - 1000},v1=${sig}`, secret, now), false)
  assert.equal(verifyStripeSignature(body, null, secret, now), false)
  assert.equal(verifyStripeSignature(body, `t=${t},v1=zz`, secret, now), false)
})

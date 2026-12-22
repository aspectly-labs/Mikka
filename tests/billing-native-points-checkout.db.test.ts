import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { mock, test } from 'node:test'
import { drizzle } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'
import { dbUrl } from './support/workspace-admin-db'

test('native Checkout uses one immutable paid intent on real isolated Postgres', { skip: !dbUrl }, async t => {
  const ns = `native_points_${randomUUID().replaceAll('-', '')}`
  const outer = new Pool({ connectionString: dbUrl, max: 1 })
  // Both Checkout connections and the independent observer use the isolated
  // schema. No application or CI fixture tables can be altered.
  const pool = new Pool({ connectionString: dbUrl, options: `-c search_path=${ns}`, max: 4 })
  const observer = new Pool({ connectionString: dbUrl, options: `-c search_path=${ns}`, max: 2 })
  const appConnections = new Set<object>()
  pool.on('connect', client => { appConnections.add(client) })
  const dbMock = mock.module(new URL('../lib/db/index.ts', import.meta.url).href, { namedExports: { pool, db: drizzle(pool) } })
  class WorkspaceError extends Error { constructor(readonly code: string, options?: ErrorOptions) { super(code, options) } }
  const accessMock = mock.module(new URL('../lib/workspace-access.ts', import.meta.url).href, { namedExports: {
    WorkspaceError, requireWorkspace: async (_tx: unknown, _ws: string, actor: string, admin: boolean) => {
      if (actor !== 'new_user' || admin !== true) throw new WorkspaceError('workspaceAccessDenied')
    },
  } })
  const unattached = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }) }
  const wsMock = mock.module(new URL('../lib/workspace-db.ts', import.meta.url).href, { namedExports: {
    workspaceDb: { transaction: (fn: (tx: unknown) => Promise<unknown>) => fn(unattached) },
  } })
  t.after(async () => {
    await Promise.all([pool.end(), observer.end()])
    await outer.query(`DROP SCHEMA IF EXISTS "${ns}" CASCADE`)
    await outer.end()
    dbMock.restore(); accessMock.restore(); wsMock.restore()
  })
  await outer.query(`CREATE SCHEMA "${ns}"`)
  await pool.query(`
    CREATE TABLE workspace_billing ("workspaceId" uuid PRIMARY KEY, "stripeCustomerId" text UNIQUE);
    CREATE TABLE hosted_verifications ("workspaceId" uuid, "customerId" text);
    CREATE TABLE hosted_setup_intents ("workspaceId" uuid, "customerId" text);
  `)
  for (const migration of ['20261110150013_billing_checkout_requests.sql', '20261222204100_billing_checkout_payment_scope.sql']) {
    await pool.query(await readFile(new URL(`../drizzle/${migration}`, import.meta.url), 'utf8'))
  }

  const [{ startNativePointsCheckout }, { NATIVE_POINTS_PURCHASE_PURPOSE }] = await Promise.all([
    import('../lib/billing/native-points-checkout'), import('../lib/billing/native-points-checkout-contract'),
  ])
  const workspaceId = randomUUID(), customerId = 'cus_native_fixture'
  const initialTime = 1_800_000_000_428
  let now = initialTime
  let providerAccount = 'acct_native_fixture'
  const env = { MIKKA_EDITION: 'cloud', STRIPE_SECRET_KEY: 'fixture-only', STRIPE_WEBHOOK_SECRET: 'fixture-webhook', BETTER_AUTH_URL: 'https://fixture.example' }
  const a = { priceId: 'price_fixture_a', productId: 'prod_fixture_topup', amountCents: 829, currency: 'usd', livemode: false } as const
  const b = { ...a, priceId: 'price_fixture_b', amountCents: 1105 } as const
  let catalog: readonly (typeof a | typeof b)[] = [a, b]
  const resolvedPrices: string[] = []
  let simultaneousFresh: { count: number; both: ReturnType<typeof Promise.withResolvers<void>> } | undefined
  type ProviderSession = {
    id: string; body: string; price: typeof a | typeof b; status: 'open' | 'expired'; metadata: Record<string, string>; created: number; expiry: number
  }
  const posted = new Map<string, { key: string; body: string }[]>()
  const provider = new Map<string, ProviderSession>()
  const errorOnReply = new Map<string, 'timeout' | 'syntax' | '500'>()
  const hiddenFromList = new Set<string>()
  const barrier = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>()
  const stripeCalls: string[] = []
  async function receipt(id: string) {
    return (await observer.query(`SELECT * FROM billing_checkout_requests WHERE id=$1`, [id])).rows[0]
  }
  const send: typeof fetch = async (target, init) => {
    const url = new URL(String(target)), path = url.pathname.replace(/^\/v1\//, '')
    const method = init?.method ?? 'GET'
    assert.equal(url.origin, 'https://api.stripe.com')
    stripeCalls.push(`${method} ${path}`)
    if (path === 'account') return Response.json({ id: providerAccount })
    if (path === 'customers' && method === 'POST') return Response.json({ id: customerId })
    if (path === `customers/${customerId}`) return Response.json({ id: customerId, livemode: false })
    if (path === 'checkout/sessions' && method === 'POST') {
      const body = String(init?.body), form = new URLSearchParams(body)
      const id = form.get('metadata[checkoutRequestId]')!, key = new Headers(init?.headers).get('idempotency-key')!
      const beforeProvider = await receipt(id) // separate Pool: admission is already committed
      assert.equal(beforeProvider?.id, id)
      assert.equal(beforeProvider?.workspaceId, workspaceId)
      assert.equal(beforeProvider?.customerId, customerId)
      assert.equal(beforeProvider?.params?.mode, 'payment')
      assert.equal(key, `points-checkout:${id}`)
      assert.equal(form.get('customer'), customerId)
      assert.equal(form.get('managed_payments[enabled]'), 'true')
      assert.equal(form.has('line_items[0][price_data][unit_amount]'), false)
      const price = [a, b].find(offer => offer.priceId === form.get('line_items[0][price]'))
      assert.ok(price)
      const attempts = posted.get(id) ?? []
      attempts.push({ key, body })
      posted.set(id, attempts)
      let session = provider.get(id)
      if (!session) {
        const metadata = Object.fromEntries([...form.entries()].flatMap(([name, value]) => {
          const match = /^metadata\[([^\]]+)\]$/.exec(name)
          return match ? [[match[1], value]] : []
        }))
        assert.equal(metadata.purpose, NATIVE_POINTS_PURCHASE_PURPOSE)
        assert.deepEqual(metadata, beforeProvider.params.metadata)
        session = { id: `cs_fixture_${provider.size + 1}`, body, price, status: 'open', metadata,
          created: Math.floor(now / 1000), expiry: Number(form.get('expires_at')) }
        provider.set(id, session)
      } else assert.equal(session.body, body, 'Stripe replays same key only for identical encoded Checkout')
      const gate = barrier.get(id)
      if (attempts.length >= 2) gate?.resolve()
      if (gate) await gate.promise
      if (errorOnReply.get(id) === 'timeout') throw new DOMException('synthetic Checkout reply timed out', 'TimeoutError')
      if (errorOnReply.get(id) === 'syntax') return new Response('not valid JSON', { status: 200 })
      if (errorOnReply.get(id) === '500') return Response.json({}, { status: 500 })
      return Response.json({ id: session.id })
    }
    if (path === 'checkout/sessions') {
      assert.equal(url.searchParams.get('customer'), customerId)
      assert.equal(url.searchParams.has('metadata'), false)
      const rows = [...provider.entries()].filter(([id, s]) => !hiddenFromList.has(id)
        && s.created >= Number(url.searchParams.get('created[gte]')) && s.created <= Number(url.searchParams.get('created[lte]')))
      return Response.json({ has_more: false, data: rows.map(([, s]) => ({ id: s.id, metadata: s.metadata })) })
    }
    const sessionId = path.split('/')[2], session = [...provider.values()].find(s => s.id === sessionId)
    assert.ok(session, `Unexpected fixture path ${path}`)
    if (path.endsWith('/line_items')) return Response.json({ has_more: false, data: [{
      quantity: 1, currency: 'usd', amount_subtotal: session.price.amountCents,
      price: { id: session.price.priceId, product: session.price.productId },
    }] })
    return Response.json({ id: session.id, status: session.status, mode: 'payment', customer: customerId, client_reference_id: workspaceId,
      livemode: false, currency: 'usd', expires_at: session.expiry, created: session.created, amount_subtotal: session.price.amountCents,
      url: session.status === 'open' ? `https://checkout.stripe.com/c/pay/${session.id}` : null, metadata: session.metadata })
  }
  const start = (id: string, priceId: string, actor = 'new_user') => startNativePointsCheckout(actor, workspaceId,
    { requestId: id, priceId }, { env, fetchImpl: send, clock: () => now, resolvePrice: async (_config, expected) => {
      resolvedPrices.push(expected)
      if (simultaneousFresh) {
        const gate = simultaneousFresh
        if (++gate.count === 2) gate.both.resolve()
        await gate.both.promise
      }
      return catalog.find(price => price.priceId === expected) ?? null
    } })
  const fails = (promise: Promise<unknown>, code: string, cause?: string) => assert.rejects(promise, (error: unknown) =>
    error instanceof WorkspaceError && error.code === code && (!cause || (error.cause as Error)?.name === cause))

  await t.test('first-user timeout preserves A across catalog rotation and settings form stays identical', async () => {
    const id = randomUUID()
    errorOnReply.set(id, 'timeout')
    hiddenFromList.add(id)
    await fails(start(id, a.priceId), 'billingCheckoutPending', 'TimeoutError')
    const saved = await receipt(id)
    assert.equal(saved.sessionId, null)
    assert.equal(saved.createdAt.getTime(), initialTime)
    assert.equal(saved.expiresAt.getTime(), (Math.floor(initialTime / 1000) + 7200) * 1000)
    assert.equal(saved.params.metadata.points, '829')
    catalog = [b]
    await fails(start(id, b.priceId), 'billingPolicyChanged')
    errorOnReply.delete(id)
    assert.ok((await start(id, a.priceId)).url.endsWith(provider.get(id)!.id))
    assert.deepEqual(posted.get(id), [posted.get(id)![0], posted.get(id)![0]])
    assert.equal((await receipt(id)).sessionId, provider.get(id)?.id)
    assert.equal(resolvedPrices.filter(id => id === a.priceId).length, 1)
    assert.equal(Number(new URLSearchParams(posted.get(id)![0].body).get('expires_at')), saved.params.expires_at)
    assert.ok((await start(randomUUID(), b.priceId)).url.startsWith('https://checkout.stripe.com/'))
    assert.equal(provider.size, 2)
  })

  await t.test('two Checkout callers persist one intent and compare-and-set the same exact Session', { timeout: 4000 }, async () => {
    const id = randomUUID()
    hiddenFromList.add(id)
    barrier.set(id, Promise.withResolvers<void>())
    const [left, right] = await Promise.all([start(id, b.priceId), start(id, b.priceId)])
    assert.deepEqual(left, right)
    assert.equal(posted.get(id)?.length, 2)
    assert.deepEqual(posted.get(id)?.[0], posted.get(id)?.[1])
    const { rows } = await observer.query('SELECT id,"sessionId" FROM billing_checkout_requests WHERE id=$1 OR "sessionId"=$2',
      [id, provider.get(id)?.id])
    assert.deepEqual(rows, [{ id, sessionId: provider.get(id)?.id }])
    assert.ok(appConnections.size >= 2, 'both native callers exercised the multi-connection app pool')
  })

  await t.test('competing selections commit only one Price, alongside a distinct plan receipt', { timeout: 4000 }, async () => {
    const id = randomUUID(), planId = randomUUID()
    await observer.query(
      `INSERT INTO billing_checkout_requests
        (id,"workspaceId","actorId","customerId","priceId",params,"expiresAt")
        VALUES ($1,$2,'new_user',$3,'price_existing_plan','{"mode":"subscription"}',now()+interval '2 hours')`,
      [planId, workspaceId, customerId],
    )
    catalog = [a, b]
    simultaneousFresh = { count: 0, both: Promise.withResolvers<void>() }
    try {
      const competing = await Promise.allSettled([start(id, a.priceId), start(id, b.priceId)])
      assert.equal(competing.filter(result => result.status === 'fulfilled').length, 1)
      const rejected = competing.find(result => result.status === 'rejected')
      assert.ok(rejected?.reason instanceof WorkspaceError)
      assert.equal(rejected.reason.code, 'billingPolicyChanged')
      const chosen = await receipt(id)
      assert.equal(posted.get(id)?.length, 1)
      assert.equal(chosen.priceId, provider.get(id)?.price.priceId)
      assert.equal(chosen.sessionId, provider.get(id)?.id)
      assert.equal((await receipt(planId)).params.mode, 'subscription')
      const calls = stripeCalls.length
      await fails(start(planId, b.priceId), 'billingPolicyChanged')
      assert.equal(stripeCalls.length, calls)
    } finally {
      simultaneousFresh = undefined
      catalog = [b]
    }
  })

  await t.test('malformed JSON and 500 remain pending, then reconcile only the positive Session', async () => {
    for (const [fault, cause] of [['syntax', 'SyntaxError'], ['500', 'StripeRequestError']] as const) {
      const id = randomUUID()
      errorOnReply.set(id, fault)
      await fails(start(id, b.priceId), 'billingCheckoutPending', cause)
      assert.equal((await receipt(id)).sessionId, null)
      assert.ok((await start(id, b.priceId)).url.endsWith(provider.get(id)!.id))
      assert.equal(posted.get(id)?.length, 1)
      assert.equal((await receipt(id)).sessionId, provider.get(id)?.id)
    }
  })

  await t.test('late missing results, changed Stripe account and closed receipts cannot POST again', async () => {
    const id = randomUUID()
    errorOnReply.set(id, '500')
    hiddenFromList.add(id)
    await fails(start(id, b.priceId), 'billingCheckoutPending', 'StripeRequestError')
    now = initialTime + 25 * 3600 * 1000
    await fails(start(id, b.priceId), 'billingCheckoutPending')
    assert.equal(posted.get(id)?.length, 1)
    assert.equal((await receipt(id)).sessionId, null)
    providerAccount = 'acct_other_fixture'
    await fails(start(id, b.priceId), 'billingCheckoutPending')
    providerAccount = 'acct_native_fixture'
    hiddenFromList.delete(id)
    provider.get(id)!.status = 'expired'
    await fails(start(id, b.priceId), 'billingCheckoutPending')
    assert.equal((await receipt(id)).sessionId, provider.get(id)?.id)
    await observer.query('UPDATE billing_checkout_requests SET "closedAt"=now() WHERE id=$1', [id])
    await fails(start(id, b.priceId), 'billingCheckoutPending')
    assert.equal(posted.get(id)?.length, 1)
  })

  await t.test('billing authority and exact active Price guard run before any Checkout write', async () => {
    const id = randomUUID(), before = stripeCalls.length
    await fails(start(id, b.priceId, 'not_admin'), 'workspaceAccessDenied')
    assert.equal(stripeCalls.length, before)
    await fails(start(id, a.priceId), 'billingPolicyChanged')
    assert.equal(posted.has(id), false)
    assert.equal(await receipt(id), undefined)
  })
})

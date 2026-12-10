import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { dbUrl, seedUser, seedWorkspace } from './support/workspace-admin-db'
import { stripePaginationHttp } from './support/stripe-pagination-http'

test('Stripe purchased points ledger', { skip: !dbUrl }, async t => {
  const { Pool } = await import('pg')
  const pool = new Pool({ connectionString: dbUrl, max: 3 })
  const { pool: appPool } = await import('../lib/db')
  const { workspacePool } = await import('../lib/workspace-db')
  const { applyStripeEvent } = await import('../lib/billing/service')
  t.after(async () => { await Promise.all([pool.end(), appPool.end(), workspacePool.end()]) })
  const owner = await seedUser(pool, 'points-owner')
  const workspace = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }])
  const env = { MIKKA_EDITION: 'cloud', STRIPE_SECRET_KEY: 'sk_test_fixture' }
  const id = (prefix: string) => `${prefix}_${randomUUID().replaceAll('-', '')}`
  const session = () => ({ id: id('cs'), mode: 'payment', payment_status: 'paid', payment_intent: id('pi'), amount_total: 1000, currency: 'usd', metadata: { workspaceId: workspace.id, points: '1000', purpose: 'points_purchase' } })
  const event = (type: string, object: unknown) => ({ id: id('evt'), type, data: { object } })
  const fake = (value: unknown) => (async () => Response.json(value)) as typeof fetch
  const payment = { latest_charge: { receipt_url: 'https://pay.stripe.com/receipts/fixture', balance_transaction: { fee: 59, currency: 'usd' } } }
  const options = { env, fetchImpl: fake(payment) }
  const rows = async (paymentId: string) => (await pool.query('SELECT * FROM workspace_credit_grants WHERE "stripePaymentIntentId"=$1 ORDER BY points DESC', [paymentId])).rows
  const charge = (purchase: ReturnType<typeof session>, refunds: Array<{ id: string; amount: number; currency: string; status: string }>) => ({ id: id('ch'), payment_intent: purchase.payment_intent, currency: 'usd', metadata: purchase.metadata, refunds: { data: refunds, has_more: false } })
  const refund = (amount: number) => ({ id: id('re'), amount, currency: 'usd', status: 'succeeded' })

  await t.test('paid sessions credit once across event IDs and concurrent delivery; receipt and fee persist', async () => {
    const purchase = session(), paid = event('checkout.session.completed', purchase)
    assert.equal(await applyStripeEvent(paid, options), true)
    assert.equal(await applyStripeEvent(paid, options), false)
    await Promise.all([applyStripeEvent(event('checkout.session.completed', purchase), options), applyStripeEvent(event('checkout.session.async_payment_succeeded', purchase), options)])
    const grants = await rows(purchase.payment_intent)
    assert.equal(grants.length, 1)
    assert.deepEqual([grants[0].points, grants[0].amountCents, grants[0].externalId, grants[0].reason, grants[0].receiptUrl, grants[0].stripeFeeCents], [1000, 1000, purchase.id, 'purchase', payment.latest_charge.receipt_url, 59])
    assert.ok(grants[0].expiresAt instanceof Date)
    const expectedExpiry = new Date(grants[0].createdAt)
    expectedExpiry.setUTCMonth(expectedExpiry.getUTCMonth() + 12)
    assert.equal(grants[0].expiresAt.getTime(), expectedExpiry.getTime())
  })

  await t.test('unpaid and async pending sessions do not credit; async paid credits once', async () => {
    const purchase = session()
    await applyStripeEvent(event('checkout.session.completed', { ...purchase, payment_status: 'unpaid' }), options)
    await applyStripeEvent(event('checkout.session.async_payment_succeeded', { ...purchase, payment_status: 'unpaid' }), options)
    assert.equal((await rows(purchase.payment_intent)).length, 0)
    await applyStripeEvent(event('checkout.session.async_payment_succeeded', purchase), options)
    assert.equal((await rows(purchase.payment_intent))[0].points, 1000)
  })

  await t.test('payment metadata cannot grant a different amount or unsupported denomination', async () => {
    for (const purchase of [{ ...session(), amount_total: 999 }, { ...session(), amount_total: 1200, metadata: { ...session().metadata, points: '1200' } }]) {
      const invalid = event('checkout.session.completed', purchase)
      await assert.rejects(applyStripeEvent(invalid, options), /Invalid points purchase amount/)
      assert.equal((await rows(purchase.payment_intent)).length, 0)
      assert.equal((await pool.query('SELECT id FROM stripe_webhook_events WHERE id=$1', [invalid.id])).rowCount, 0)
    }
    const otherProduct = { ...session(), metadata: {} }
    await applyStripeEvent(event('checkout.session.completed', otherProduct), options)
    assert.equal((await rows(otherProduct.payment_intent)).length, 0)
  })

  await t.test('partial refunds debit once per refund ID including repeated charge snapshots', async () => {
    const purchase = session(), first = refund(250), second = refund(750)
    await applyStripeEvent(event('checkout.session.completed', purchase), options)
    const partial = event('charge.refunded', charge(purchase, [first]))
    await applyStripeEvent(partial, options)
    await applyStripeEvent(partial, options)
    await Promise.all([applyStripeEvent(event('charge.refunded', charge(purchase, [second, first])), options), applyStripeEvent(event('charge.refunded', charge(purchase, [first])), options)])
    const grants = await rows(purchase.payment_intent)
    assert.equal(grants.length, 3)
    assert.equal(grants.reduce((sum, row) => sum + row.points, 0), 0)
    assert.deepEqual(grants.filter(row => row.reason === 'refund').map(row => [row.points, row.amountCents]), [[-250, -250], [-750, -750]])
    const parentExpiry = grants.find(row => row.reason === 'purchase')!.expiresAt
    assert.ok(grants.filter(row => row.reason === 'refund').every(row => row.expiresAt?.getTime() === parentExpiry?.getTime()))
  })

  await t.test('Managed Payments tax remains on the receipt; proportional refunds cannot erase or mint extra points', async () => {
    const purchase = { ...session(), amount_subtotal: 1000, amount_total: 1080,
      total_details: { amount_tax: 80, amount_discount: 0, amount_shipping: 0 } }
    await applyStripeEvent(event('checkout.session.completed', purchase), options)
    assert.deepEqual((await rows(purchase.payment_intent)).map(row => [row.points, row.amountCents]), [[1000, 1080]])
    const first = refund(540), second = refund(540)
    await applyStripeEvent(event('charge.refunded', charge(purchase, [first])), options)
    assert.equal((await rows(purchase.payment_intent)).reduce((sum, row) => sum + row.points, 0), 500)
    await applyStripeEvent(event('charge.refunded', charge(purchase, [first, second])), options)
    const settled = await rows(purchase.payment_intent)
    assert.equal(settled.reduce((sum, row) => sum + row.points, 0), 0)
    assert.equal(settled.reduce((sum, row) => sum + row.amountCents, 0), 0)
    assert.equal(settled.filter(row => row.reason === 'refund').every(row => row.parentGrantId === settled.find(row => row.reason === 'purchase').id), true)
  })

  await t.test('refund delivered before its purchase stays retryable and later applies', async () => {
    const purchase = session(), refunded = event('charge.refunded', charge(purchase, [refund(100)]))
    await assert.rejects(applyStripeEvent(refunded, options), /purchase has not arrived/)
    assert.equal((await pool.query('SELECT id FROM stripe_webhook_events WHERE id=$1', [refunded.id])).rowCount, 0)
    await applyStripeEvent(event('checkout.session.completed', purchase), options)
    await applyStripeEvent(refunded, options)
    assert.equal((await rows(purchase.payment_intent)).reduce((sum, row) => sum + row.points, 0), 900)
  })

  await t.test('all refund pages are read and pending/oversized refunds roll back', async () => {
    const purchase = session(), first = refund(100), second = refund(150)
    await applyStripeEvent(event('checkout.session.completed', purchase), options)
    const object = charge(purchase, [first])
    object.refunds.has_more = true
    const seen: string[] = []
    await applyStripeEvent(event('charge.refunded', object), { env, fetchImpl: (async (url: string | URL | Request) => { seen.push(String(url)); return Response.json({ data: [second], has_more: false }) }) as typeof fetch })
    assert.equal(seen.length, 1)
    assert.match(seen[0], new RegExp(`starting_after=${first.id}$`))
    for (const item of [{ ...refund(100), status: 'pending' }, refund(751)]) {
      const refused = event('charge.refunded', charge(purchase, [item]))
      await assert.rejects(applyStripeEvent(refused, { env, fetchImpl: fake(item) }), /retry refund|exceeds purchased points/)
      assert.equal((await pool.query('SELECT id FROM stripe_webhook_events WHERE id=$1', [refused.id])).rowCount, 0)
    }
    assert.equal((await rows(purchase.payment_intent)).reduce((sum, row) => sum + row.points, 0), 750)
  })

  for (const embedded of [true, false]) {
    for (const fault of ['repeated', 'cycle', 'unending', 'empty'] as const) {
      await t.test(`refund pagination ${fault} with ${embedded ? 'embedded' : 'fetched'} first page rolls back and retries once`, async tt => {
        const purchase = session(), foreignPurchase = session()
        const foreign = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }])
        foreignPurchase.metadata.workspaceId = foreign.id
        await applyStripeEvent(event('checkout.session.completed', purchase), options)
        await applyStripeEvent(event('checkout.session.completed', foreignPurchase), options)
        const items = Array.from({ length: 24 }, () => refund(1))
        const object: Record<string, unknown> = charge(purchase, [items[0]])
        if (embedded) object.refunds = { data: [items[0]], has_more: true }
        else delete object.refunds
        const delivery = event('charge.refunded', object)
        const before = await rows(purchase.payment_intent), foreignBefore = await rows(foreignPurchase.payment_intent)
        const billingState = async () => {
          const [billingRows, entitlements] = await Promise.all([
            pool.query('select * from workspace_billing where "workspaceId"=any($1::uuid[]) order by "workspaceId"', [[workspace.id, foreign.id]]),
            pool.query('select * from mikka_workspace_entitlements where "workspaceId"=any($1::uuid[]) order by "workspaceId"', [[workspace.id, foreign.id]]),
          ])
          return { billing: billingRows.rows, workspaceEntitlements: entitlements.rows }
        }
        const billingBefore = await billingState()
        let listGets = 0, breakerHit = false, recovering = false, lockWasHeld = false
        const probePurchaseLock = async (held: boolean) => {
          const client = await pool.connect()
          try {
            await client.query('begin')
            const query = () => client.query('select id from workspace_credit_grants where id=$1 for update nowait', [before[0].id])
            if (held) await assert.rejects(query(), (error: unknown) => (error as { code?: string }).code === '55P03')
            else assert.equal((await query()).rowCount, 1)
          } finally { await client.query('rollback'); client.release() }
        }
        const fixture = await stripePaginationHttp(env.STRIPE_SECRET_KEY, async url => {
          assert.equal(url.pathname, '/v1/refunds')
          assert.equal(url.searchParams.get('charge'), object.id)
          assert.equal(url.searchParams.get('limit'), '100')
          listGets++
          if (!recovering && listGets === 1) {
            await probePurchaseLock(true)
            lockWasHeld = true
          }
          // Independent emergency exit for the unfixed implementation, never a product pass.
          if (listGets > 22) { breakerHit = true; return Response.json({ error: 'fixture_safety_breaker' }, { status: 503 }) }
          const pageNumber = listGets + (embedded ? 1 : 0)
          if (recovering) return Response.json({ data: [items[pageNumber - 1]], has_more: pageNumber < 2 })
          const data = fault === 'empty' && pageNumber > 1 ? []
            : [items[fault === 'repeated' ? 0 : fault === 'cycle' ? (pageNumber - 1) % 2 : pageNumber - 1]]
          return Response.json({ data, has_more: true })
        })
        tt.after(() => fixture.close())
        const result = await applyStripeEvent(delivery, { env, fetchImpl: fixture.fetchImpl }).then(() => null, (error: Error) => error)
        fixture.assertHealthy()
        const after = await rows(purchase.payment_intent), foreignAfter = await rows(foreignPurchase.payment_intent)
        assert.deepEqual(after, before)
        assert.deepEqual(foreignAfter, foreignBefore)
        assert.deepEqual(await billingState(), billingBefore)
        assert.equal((await pool.query('select id from stripe_webhook_events where id=$1', [delivery.id])).rowCount, 0)
        assert.equal((await pool.query('select id from billing_refund_receipts where "sourceEventId"=$1', [delivery.id])).rowCount, 0)
        assert.equal((await pool.query('select "eventId" from billing_entitlement_outbox where "eventId"=$1', [delivery.id])).rowCount, 0)
        await probePurchaseLock(false)
        tt.diagnostic(JSON.stringify({ event: delivery.id, paymentIntent: purchase.payment_intent, workspace: workspace.id,
          embedded, fault, error: result?.message, listGets, breakerHit, lockWasHeld, lockReleased: true,
          before, after, foreignBefore, foreignAfter, billingBefore, billingAfter: await billingState(), requests: fixture.requests }))
        assert.equal(lockWasHeld, true)
        assert.ok(result instanceof Error)
        assert.equal(result.message, fault === 'empty' ? 'Stripe refund pagination is empty' : 'billing_refund_pagination_incomplete')
        assert.equal(breakerHit, false)
        const expectedPages = fault === 'repeated' || fault === 'empty' ? 2 : fault === 'cycle' ? 3 : 20
        assert.equal(listGets, expectedPages - (embedded ? 1 : 0))
        recovering = true
        listGets = 0
        const restored = await Promise.all([
          applyStripeEvent(delivery, { env, fetchImpl: fixture.fetchImpl }),
          applyStripeEvent(delivery, { env, fetchImpl: fixture.fetchImpl }),
        ])
        assert.deepEqual(restored.sort(), [false, true])
        assert.equal(await applyStripeEvent(delivery, { env, fetchImpl: fixture.fetchImpl }), false)
        assert.equal(listGets, embedded ? 1 : 2)
        const settled = await rows(purchase.payment_intent)
        assert.equal(settled.length, 3)
        assert.equal(settled.reduce((sum, row) => sum + row.points, 0), 998)
        assert.equal(settled.filter(row => row.reason === 'refund').every(row => row.parentGrantId === before[0].id), true)
        assert.equal((await pool.query('select id from stripe_webhook_events where id=$1', [delivery.id])).rowCount, 1)
        assert.deepEqual(await rows(foreignPurchase.payment_intent), foreignBefore)
        fixture.assertHealthy()
        tt.diagnostic(JSON.stringify({ event: delivery.id, recovered: restored, recoveryListGets: listGets, settled }))
      })
    }

    await t.test(`refund pagination accepts terminal page twenty with ${embedded ? 'embedded' : 'fetched'} first page`, async tt => {
      const purchase = session(), items = Array.from({ length: 20 }, () => refund(1))
      await applyStripeEvent(event('checkout.session.completed', purchase), options)
      const object: Record<string, unknown> = charge(purchase, [items[0]])
      if (embedded) object.refunds = { data: [items[0]], has_more: true }
      else delete object.refunds
      let listGets = 0, detailGets = 0
      const fixture = await stripePaginationHttp(env.STRIPE_SECRET_KEY, url => {
        if (url.pathname === `/v1/refunds/${items[19].id}`) { detailGets++; return Response.json(items[19]) }
        assert.equal(url.pathname, '/v1/refunds')
        const pageNumber = ++listGets + (embedded ? 1 : 0)
        assert.ok(pageNumber <= 20)
        assert.equal(url.searchParams.get('starting_after'), pageNumber === 1 ? null : items[pageNumber - 2].id)
        // A legitimate duplicate on the terminal page remains idempotent.
        return Response.json({ data: pageNumber === 20 ? [items[0], { ...items[19], status: 'pending' }] : [items[pageNumber - 1]], has_more: pageNumber < 20 })
      })
      tt.after(() => fixture.close())
      const delivery = event('charge.refunded', object)
      assert.equal(await applyStripeEvent(delivery, { env, fetchImpl: fixture.fetchImpl }), true)
      assert.equal(await applyStripeEvent(delivery, { env, fetchImpl: fixture.fetchImpl }), false)
      fixture.assertHealthy()
      assert.equal(listGets, embedded ? 19 : 20)
      assert.equal(detailGets, 1)
      const settled = await rows(purchase.payment_intent)
      assert.equal(settled.length, 21)
      assert.equal(settled.reduce((sum, row) => sum + row.points, 0), 980)
      tt.diagnostic(JSON.stringify({ event: delivery.id, embedded, listGets, detailGets, refunds: settled.length - 1, balance: 980, requests: fixture.requests }))
    })
  }

  await t.test('replayed pending refund reads current Stripe state before applying the debit', async () => {
    const purchase = session(), pending = { ...refund(100), status: 'pending' }
    await applyStripeEvent(event('checkout.session.completed', purchase), options)
    const original = event('charge.refunded', charge(purchase, [pending]))
    await assert.rejects(applyStripeEvent(original, { env, fetchImpl: fake(pending) }), /refund is pending/)
    const seen: string[] = []
    await applyStripeEvent(original, { env, fetchImpl: (async (url: string | URL | Request) => { seen.push(String(url)); return Response.json({ ...pending, status: 'succeeded' }) }) as typeof fetch })
    assert.deepEqual(seen, [`https://api.stripe.com/v1/refunds/${pending.id}`])
    assert.equal((await rows(purchase.payment_intent)).reduce((sum, row) => sum + row.points, 0), 900)
  })

  await t.test('refund.updated settles a long-pending refund once across both event types', async () => {
    const purchase = session(), item = refund(100)
    await applyStripeEvent(event('checkout.session.completed', purchase), options)
    const updated = { ...item, charge: id('ch'), payment_intent: purchase.payment_intent }
    await applyStripeEvent(event('refund.updated', { ...updated, status: 'pending' }), options)
    assert.equal((await rows(purchase.payment_intent)).length, 1)
    const succeeded = event('refund.updated', updated)
    await applyStripeEvent(succeeded, options)
    assert.equal(await applyStripeEvent(succeeded, options), false)
    await applyStripeEvent(event('refund.updated', updated), options)
    await applyStripeEvent(event('charge.refunded', charge(purchase, [item])), options)
    assert.equal((await rows(purchase.payment_intent)).length, 2)
    assert.equal((await rows(purchase.payment_intent)).reduce((sum, row) => sum + row.points, 0), 900)
  })

  await t.test('refund.updated arriving before the purchase keeps the event retryable', async () => {
    const purchase = session(), item = { ...refund(100), charge: id('ch'), payment_intent: purchase.payment_intent }
    const succeeded = event('refund.updated', item)
    const metadataOptions = { env, fetchImpl: fake({ metadata: purchase.metadata }) }
    await assert.rejects(applyStripeEvent(succeeded, metadataOptions), /purchase has not arrived/)
    assert.equal((await pool.query('SELECT id FROM stripe_webhook_events WHERE id=$1', [succeeded.id])).rowCount, 0)
    await applyStripeEvent(event('checkout.session.completed', purchase), options)
    await applyStripeEvent(succeeded, options)
    assert.equal((await rows(purchase.payment_intent)).reduce((sum, row) => sum + row.points, 0), 900)
  })

  await t.test('a foreign pending entitlement projection cannot fail this webhook', async () => {
    const foreign = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }])
    const trigger = `synthetic_billing_${randomUUID().replaceAll('-', '')}`
    await pool.query(`create function ${trigger}() returns trigger language plpgsql as $$ begin if NEW."workspaceId"='${foreign.id}'::uuid then raise exception 'synthetic_workspace_outage'; end if; return NEW; end $$;
      create trigger ${trigger} before insert or update on mikka_workspace_entitlements for each row execute function ${trigger}()`)
    const foreignEvent = id('evt')
    try {
      await pool.query(`insert into stripe_webhook_events (id,type) values ($1,'customer.subscription.updated')`, [foreignEvent])
      await pool.query(`insert into billing_entitlement_outbox ("eventId","workspaceId","subscriptionId",plan,"expiresAt",revision,"billingModel")
        values ($1,$2,$3,'pro',$4,1,'resource_v1')`, [foreignEvent, foreign.id, id('sub'), new Date(Date.now() + 86_400_000)])
      // The drain attempts the foreign row, but only this event's own failure may fail this webhook.
      const purchase = session()
      assert.equal(await applyStripeEvent(event('checkout.session.completed', purchase), options), true)
      assert.equal((await rows(purchase.payment_intent)).length, 1)
      assert.equal((await pool.query('select count(*)::int n from billing_entitlement_outbox where "eventId"=$1 and "deliveredAt" is null', [foreignEvent])).rows[0].n, 1)
    } finally {
      await pool.query(`drop trigger if exists ${trigger} on mikka_workspace_entitlements; drop function if exists ${trigger}()`)
    }
    // Any later webhook drains the durable row once the foreign Workspace recovers.
    await applyStripeEvent(event('checkout.session.completed', session()), options)
    assert.equal((await pool.query('select count(*)::int n from billing_entitlement_outbox where "eventId"=$1 and "deliveredAt" is not null', [foreignEvent])).rows[0].n, 1)
  })

  await t.test('a foreign failing refund receipt cannot fail this webhook', async () => {
    const foreign = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }])
    const paymentIntent = id('pi'), sourceEvent = id('evt'), receipt = id('re')
    await pool.query(`insert into stripe_webhook_events (id,type) values ($1,'refund.updated')`, [sourceEvent])
    await pool.query(`insert into workspace_credit_grants (id,"workspaceId",bucket,points,reason,"externalId","paymentAllocations","amountCents",currency,"stripeInvoiceId")
      values ($1,$2,'plan',1000,'subscription',$3,$4::jsonb,1000,'usd',$5)`,
      [randomUUID(), foreign.id, 'plan:' + sourceEvent, JSON.stringify({ [paymentIntent]: { paidCents: 1000, totalCents: 1000 } }), id('in')])
    await pool.query(`insert into billing_refund_receipts (id,"paymentIntentId","chargeId","amountCents",currency,"sourceEventId") values ($1,$2,$3,100,'usd',$4)`,
      [receipt, paymentIntent, id('ch'), sourceEvent])
    const trigger = `synthetic_refund_${randomUUID().replaceAll('-', '')}`
    await pool.query(`create function ${trigger}() returns trigger language plpgsql as $$ begin if NEW."workspaceId"='${foreign.id}'::uuid and NEW.reason='refund' then raise exception 'synthetic_refund_outage'; end if; return NEW; end $$;
      create trigger ${trigger} before insert on workspace_credit_grants for each row execute function ${trigger}()`)
    try {
      // A different tenant's webhook succeeds and leaves the receipt for its own retry.
      const purchase = session()
      assert.equal(await applyStripeEvent(event('checkout.session.completed', purchase), options), true)
      assert.equal((await pool.query('select "reconciledAt" from billing_refund_receipts where id=$1', [receipt])).rows[0].reconciledAt, null)
      // The receipt's own event is the one allowed to fail its webhook.
      await assert.rejects(applyStripeEvent({ id: sourceEvent, type: 'refund.updated', data: { object: {} } }, options),
        (error: Error & { cause?: Error }) => /synthetic_refund_outage/.test(`${error.message} ${error.cause?.message ?? ''}`))
    } finally {
      await pool.query(`drop trigger if exists ${trigger} on workspace_credit_grants; drop function if exists ${trigger}()`)
    }
    // Its durable receipt still reconciles from a later webhook after recovery.
    await applyStripeEvent(event('checkout.session.completed', session()), options)
    assert.ok((await pool.query('select "reconciledAt" from billing_refund_receipts where id=$1', [receipt])).rows[0].reconciledAt)
  })

  await t.test('a full failing foreign refund backlog cannot starve the caller event refund receipt', async () => {
    const { drainPlanRefundReceipts } = await import('../lib/billing/plan-refunds')
    const foreign = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }])
    const own = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }])
    const foreignPi = id('pi'), ownPi = id('pi'), foreignPrefix = id('evtref'), ownEvent = id('evtrefown'), ownReceipt = id('re')
    await pool.query(`insert into stripe_webhook_events (id,type)
      select $1||g,'refund.updated' from generate_series(1,100) g`, [foreignPrefix])
    await pool.query(`insert into stripe_webhook_events (id,type) values ($1,'refund.updated')`, [ownEvent])
    await pool.query(`insert into workspace_credit_grants (id,"workspaceId",bucket,points,reason,"externalId","paymentAllocations","amountCents",currency,"stripeInvoiceId")
      values ($1,$2,'plan',1000,'subscription',$3,$4::jsonb,1000,'usd',$5),
             ($6,$7,'plan',1000,'subscription',$8,$9::jsonb,1000,'usd',$10)`, [
      randomUUID(), foreign.id, 'plan:' + foreignPrefix, JSON.stringify({ [foreignPi]: { paidCents: 1000, totalCents: 1000 } }), id('in'),
      randomUUID(), own.id, 'plan:' + ownEvent, JSON.stringify({ [ownPi]: { paidCents: 1000, totalCents: 1000 } }), id('in'),
    ])
    await pool.query(`insert into billing_refund_receipts (id,"paymentIntentId","chargeId","amountCents",currency,"sourceEventId","createdAt")
      select $1||g,$2,$3,1,'usd',$4||g,now()-interval '10 minutes'+(g*interval '1 second') from generate_series(1,100) g`,
      [id('reforeign'), foreignPi, id('ch'), foreignPrefix])
    await pool.query(`insert into billing_refund_receipts (id,"paymentIntentId","chargeId","amountCents",currency,"sourceEventId","createdAt")
      values ($1,$2,$3,100,'usd',$4,now())`, [ownReceipt, ownPi, id('ch'), ownEvent])
    const foreignPending = async () => (await pool.query(
      'select count(*)::int n from billing_refund_receipts where "paymentIntentId"=$1 and "reconciledAt" is null',
      [foreignPi],
    )).rows[0].n
    const trigger = `synthetic_refund_backlog_${randomUUID().replaceAll('-', '')}`
    await pool.query(`create function ${trigger}() returns trigger language plpgsql as $$ begin if NEW."workspaceId"='${foreign.id}'::uuid and NEW.reason='refund' then raise exception 'synthetic_refund_backlog_outage'; end if; return NEW; end $$;
      create trigger ${trigger} before insert on workspace_credit_grants for each row execute function ${trigger}()`)
    try {
      await drainPlanRefundReceipts(ownEvent)
      assert.ok((await pool.query('select "reconciledAt" from billing_refund_receipts where id=$1', [ownReceipt])).rows[0].reconciledAt)
      const refundGrant = (await pool.query(
        'select points,"amountCents" from workspace_credit_grants where "workspaceId"=$1 and reason=\'refund\'',
        [own.id],
      )).rows[0]
      assert.deepEqual(refundGrant, { points: -100, amountCents: -100 })
      assert.equal(await foreignPending(), 100)
    } finally {
      await pool.query(`drop trigger if exists ${trigger} on workspace_credit_grants; drop function if exists ${trigger}()`)
    }
    for (let attempt = 0; attempt < 3 && await foreignPending() > 0; attempt++) {
      try { await drainPlanRefundReceipts() }
      catch (error) { assert.match(String(error), /billing_refund_delivery_backlog/) }
    }
    assert.equal(await foreignPending(), 0)
  })

  await t.test('a foreign entitlement backlog cannot fail this webhook', async () => {
    const foreign = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }])
    const prefix = 'evt' + randomUUID().replaceAll('-', '')
    await pool.query(`insert into stripe_webhook_events (id,type) select $1||g,'customer.subscription.updated' from generate_series(1,100) g`, [prefix])
    // Revisions are unique per Workspace, so the full batch must differ by revision.
    await pool.query(`insert into billing_entitlement_outbox ("eventId","workspaceId","subscriptionId",plan,"expiresAt",revision,"billingModel")
      select $1||g,$2,$3,'pro',now()+interval '30 days',g,'resource_v1' from generate_series(1,100) g`, [prefix, foreign.id, id('sub')])
    const pending = async () => (await pool.query('select count(*)::int n from billing_entitlement_outbox where "eventId" like $1 and "deliveredAt" is null', [prefix + '%'])).rows[0].n
    const delivered = async () => (await pool.query('select count(*)::int n from billing_entitlement_outbox where "eventId" like $1 and "deliveredAt" is not null', [prefix + '%'])).rows[0].n
    const trigger = `synthetic_billing_${randomUUID().replaceAll('-', '')}`
    await pool.query(`create function ${trigger}() returns trigger language plpgsql as $$ begin if NEW."workspaceId"='${foreign.id}'::uuid then raise exception 'synthetic_workspace_outage'; end if; return NEW; end $$;
      create trigger ${trigger} before insert or update on mikka_workspace_entitlements for each row execute function ${trigger}()`)
    try {
      // A full batch of 100 foreign rows all fails but is swallowed; this webhook still succeeds.
      assert.equal(await applyStripeEvent(event('checkout.session.completed', session()), options), true)
      assert.equal(await pending(), 100)
    } finally {
      await pool.query(`drop trigger if exists ${trigger} on mikka_workspace_entitlements; drop function if exists ${trigger}()`)
    }
    // The same full batch now delivers; no own row remains, so it is not a backlog failure.
    for (let attempt = 0; attempt < 3 && await delivered() < 100; attempt++)
      assert.equal(await applyStripeEvent(event('checkout.session.completed', session()), options), true)
    assert.equal(await delivered(), 100)
  })
})

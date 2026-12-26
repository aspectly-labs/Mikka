import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { Socket } from 'node:net'
import test from 'node:test'
import { assertE2eTarget, disposableDatabase } from '../../tests/helpers/e2e-target.mjs'
import type { EveScope } from './scope'
import type { deliverEveEvent as deliveryEntry } from './submission'

const target = process.env.E2E_DATABASE_URL
const isolated = disposableDatabase() && target === process.env.MIKKA_DATABASE_URL && target === process.env.DATABASE_URL
if (process.env.REQUIRE_DB === '1' && !isolated) throw new Error('Ordinary Eve claim tests require matching isolated loopback _e2e databases')

type Session = Parameters<typeof deliveryEntry>[1]
type Transport = (text: string, options: { idempotencyKey: string; auth: {
  principalId: string; attributes: Record<string, unknown>
} }) => Promise<{ sessionId: string; deliveryId: string }>

/** Fence this test worker's HTTP and sockets before any app module loads. */
function isolateFixtureTransport(target: string) {
  const endpoint = assertE2eTarget(target)
  assert.equal(endpoint.hostname, '127.0.0.1', 'Ordinary Eve fixture requires a numeric loopback database')
  const port = endpoint.port || '5432'
  const env = process.env, fetch = globalThis.fetch, connect = Socket.prototype.connect
  let attempts = 0
  const deny = () => { attempts++; throw new Error('Unexpected network transport in ordinary Eve fixture') }
  // Do not pass inherited provider settings or credentials to application imports.
  process.env = { NODE_ENV: 'test', E2E_DATABASE_URL: target, MIKKA_DATABASE_URL: target, DATABASE_URL: target }
  globalThis.fetch = async () => deny()
  Socket.prototype.connect = function (this: Socket, ...input: unknown[]) {
    const [address, host] = Array.isArray(input[0]) ? input[0] : input
    const options = typeof address === 'object' && address !== null
      ? address as { host?: unknown; port?: unknown; path?: unknown; fd?: unknown }
      : { host, port: address, path: undefined, fd: undefined }
    if (options.path !== undefined || options.fd !== undefined || options.host !== endpoint.hostname ||
      (options.port !== port && options.port !== Number(port))) deny()
    return Reflect.apply(connect, this, input)
  } as typeof Socket.prototype.connect
  return () => {
    Socket.prototype.connect = connect
    globalThis.fetch = fetch
    process.env = env
    assert.equal(attempts, 0, 'no network attempts outside the disposable PostgreSQL transport')
  }
}

test('ordinary Eve recovery only sends newly claimed, scoped input', { skip: !isolated, timeout: 20_000 }, async t => {
  const restoreTransport = isolateFixtureTransport(target!)
  let cleanup = async () => {}
  let restoreNotifications = () => {}
  t.after(async () => {
    try { await cleanup() }
    finally {
      try { restoreNotifications() }
      finally { restoreTransport() }
    }
  })
  // Keep real commit effects and SQL, but never dispatch this fixture's invalidations to a configured gateway.
  const background = await import('../background')
  const notifications = t.mock.module(new URL('../background.ts', import.meta.url).href, {
    namedExports: { ...background, afterJob: (...args: Parameters<typeof background.afterJob>) => {
      if (args[0] !== 'after:live-notify' && args[0] !== 'after:device-wake') background.afterJob(...args)
    } },
  })
  restoreNotifications = () => notifications.restore()

  const [{ pool }, { workspacePool }, { seedUser }, { registerSession }, { setOwnedBotArchived },
    { acceptEveMessage, commitEveIngress, deliverEveEvent }] = await Promise.all([
    import('../db'), import('../workspace-db'), import('../../tests/support/workspace-admin-db'), import('./scope'),
    import('../bot-lifecycle'), import('./submission'),
  ])
  const closePools = async () => { await Promise.all([pool.end(), workspacePool.end()]) }
  cleanup = closePools
  const ownerId = await seedUser(pool, 'ordinary-eve-claim')
  const workspaceId = randomUUID(), botId = randomUUID()
  // App and Workspace are separate ownership domains; owner deletion alone does not remove the Workspace rows.
  cleanup = async () => {
    try {
      await pool.query('DELETE FROM bots WHERE id=$1 AND "ownerId"=$2 AND "workspaceId"=$3', [botId, ownerId, workspaceId])
      await workspacePool.query('DELETE FROM mikka_workspace_members WHERE "workspaceId"=$1 AND "userId"=$2', [workspaceId, ownerId])
      await workspacePool.query('DELETE FROM mikka_workspaces WHERE id=$1 AND "userId"=$2', [workspaceId, ownerId])
      await pool.query('DELETE FROM "user" WHERE id=$1', [ownerId])
    } finally { await closePools() }
  }
  await workspacePool.query(`INSERT INTO mikka_workspaces(id,"userId",name,slug) VALUES($1,$2,'Eve claim fixture',$3)`,
    [workspaceId, ownerId, 'eve-claim-' + workspaceId])
  await workspacePool.query(`INSERT INTO mikka_workspace_members("workspaceId","userId",name,email,role,status)
    VALUES($1,$2,'Owner',$3,'admin','active')`, [workspaceId, ownerId, ownerId + '@example.invalid'])
  await pool.query(`INSERT INTO bots(id,"ownerId","workspaceId",name) VALUES($1,$2,$3,'Eve claim fixture')`, [botId, ownerId, workspaceId])
  const scope: EveScope = { ownerId, botId, workspaceId, surface: 'web' }
  const sessionId = 'ordinary-claim-' + randomUUID()
  await registerSession(scope, sessionId)
  const pending = { sessionId, deliveryId: '', deferred: true }
  const session = (send: Transport, id = sessionId) => ({ id, send }) as unknown as Session
  const noSend = session(async () => assert.fail('an unclaimed ordinary input cannot reach Eve'))
  const record = async (text: string) => {
    const submissionId = randomUUID()
    const request = new Request('https://fixture.invalid/eve/v1/session', {
      method: 'POST', headers: { 'x-mikka-submission-id': submissionId },
    })
    const { eventId } = await acceptEveMessage(scope, text, {}, request, undefined, sessionId)
    return { eventId, submissionId, request }
  }
  const state = async (eventId: string) => (await pool.query<{
    deliveredAt: Date | null; wakeLeaseUntil: Date | null; nextWakeAt: Date; wakeAttempts: number; wakeLastError: string | null
    payload: Record<string, unknown>
  }>('SELECT "deliveredAt","wakeLeaseUntil","nextWakeAt","wakeAttempts","wakeLastError",payload FROM coordinator_events WHERE id=$1', [eventId])).rows[0]!
  const projection = async (eventId: string) => (await pool.query<{ accepted: string }>(`SELECT message->>'mikkaEveAccepted' AS accepted
    FROM coordinator_messages WHERE "userId"=$1 AND "botId"=$2 AND message#>>'{mikkaUserEvent,id}'=$3`,
  [ownerId, botId, eventId])).rows

  await t.test('already-accepted input returns a no-delivery acknowledgement without changing its attribution', async () => {
    const { eventId, submissionId, request } = await record('Already admitted fixture')
    await commitEveIngress(request, sessionId, Response.json({ sessionId, deliveryId: 'fixture-direct' }, { status: 202 }))
    const accepted = await state(eventId)
    assert.ok(accepted.deliveredAt)
    assert.equal(accepted.payload.submissionId, submissionId)
    assert.equal(accepted.payload.source, 'person')
    assert.deepEqual(await deliverEveEvent(scope, noSend, eventId), pending)
    assert.deepEqual(await state(eventId), accepted, 'the recovery acknowledgement is not an original receipt or a fresh lease')
    assert.deepEqual(await projection(eventId), [{ accepted: 'true' }])
  })

  await t.test('a live claim keeps its lease and is the only attempt handed to Eve', async () => {
    const { eventId } = await record('Claimed input fixture')
    const entered = Promise.withResolvers<void>()
    const receipt = { sessionId, deliveryId: 'fixture-outbox' }
    const accept = Promise.withResolvers<typeof receipt>()
    const inFlight = deliverEveEvent(scope, session(async (text, options) => {
      assert.equal(text, 'Claimed input fixture')
      assert.equal(options.idempotencyKey, 'mikka-event:' + eventId)
      assert.equal(options.auth.principalId, ownerId)
      assert.deepEqual(options.auth.attributes, { botId, workspaceId, surface: 'web', sourceEventId: eventId })
      entered.resolve()
      return await accept.promise
    }), eventId)
    try {
      await Promise.race([entered.promise, inFlight.then(() => assert.fail('the initial claim must be sent'))])
      const owned = await state(eventId)
      assert.ok(owned.wakeLeaseUntil)
      assert.equal(owned.deliveredAt, null)
      assert.deepEqual(await deliverEveEvent(scope, noSend, eventId), pending)
      assert.deepEqual(await state(eventId), owned, 'a deferred attempt cannot extend the current lease')
      assert.deepEqual(await projection(eventId), [])
    } finally {
      accept.resolve(receipt)
      assert.deepEqual(await inFlight, receipt)
    }
    assert.ok((await state(eventId)).deliveredAt)
    assert.deepEqual(await projection(eventId), [{ accepted: 'true' }])
  })

  await t.test('a failed attempt stays pending until the existing recovery lease expires', async () => {
    const { eventId } = await record('Retryable input fixture')
    const keys: string[] = []
    const fail = session(async (_text, options) => {
      keys.push(options.idempotencyKey)
      throw new Error('synthetic Eve transport failure')
    })
    await assert.rejects(deliverEveEvent(scope, fail, eventId), /synthetic Eve transport failure/)
    const failed = await state(eventId)
    assert.ok(failed.wakeLeaseUntil)
    assert.equal(failed.deliveredAt, null)
    assert.deepEqual(await deliverEveEvent(scope, noSend, eventId), pending)
    assert.deepEqual(await state(eventId), failed)

    // Advance only this synthetic event's existing retry state without sleeping through the lease.
    await pool.query('UPDATE coordinator_events SET "wakeLeaseUntil"=statement_timestamp()-interval \'1 second\' WHERE id=$1', [eventId])
    const receipt = { sessionId, deliveryId: 'fixture-retry' }
    const retry = session(async (_text, options) => {
      keys.push(options.idempotencyKey)
      return receipt
    })
    assert.deepEqual(await deliverEveEvent(scope, retry, eventId), receipt)
    assert.deepEqual(keys, ['mikka-event:' + eventId, 'mikka-event:' + eventId])
    assert.ok((await state(eventId)).deliveredAt)
    assert.deepEqual(await projection(eventId), [{ accepted: 'true' }])
  })

  await t.test('an archived Bot retains its pending input but takes no new work', async () => {
    const { eventId } = await record('Archive retains pending fixture')
    const before = await state(eventId)
    const owner = { ownerId, workspaceId }
    await setOwnedBotArchived(owner, botId, true)
    try {
      assert.deepEqual(await deliverEveEvent(scope, noSend, eventId), pending)
      assert.deepEqual(await state(eventId), before)
      assert.deepEqual(await projection(eventId), [])
    } finally {
      await setOwnedBotArchived(owner, botId, false)
    }
    const receipt = { sessionId, deliveryId: 'fixture-restored' }
    assert.deepEqual(await deliverEveEvent(scope, session(async (_text, options) => {
      assert.equal(options.idempotencyKey, 'mikka-event:' + eventId)
      return receipt
    }), eventId), receipt)
    assert.ok((await state(eventId)).deliveredAt)
    assert.deepEqual(await projection(eventId), [{ accepted: 'true' }])
  })

  // Seed via the real persistence owner; mount the service-signed recovery
  // handler, not the human Web submission endpoint or an Eve network listener.
  await t.test('signed ordinary recovery denies a foreign signer and cannot resend a leased or accepted input', async () => {
    const fixtureKey = randomBytes(32).toString('hex')
    const previousKey = process.env.BETTER_AUTH_SECRET
    process.env.BETTER_AUTH_SECRET = fixtureKey
    try {
      const { mikkaEveChannel } = await import('./channel')
      const { internalEveAuthorization } = await import('./auth')
      const { signInternalEveAuthorization } = await import('./host-authorization.mjs')
      const { conversationAddress } = await import('./scope')
      const path = '/eve/v1/mikka/events'
      const route = mikkaEveChannel().routes.find(entry => entry.transport !== 'websocket' && entry.method === 'POST' && entry.path === path)
      assert.ok(route && route.transport !== 'websocket')
      const message = 'Synthetic signed ordinary recovery'
      const { eventId, submissionId } = await record(message)
      const registered = () => pool.query(`SELECT session_id,owner_id,bot_id,workspace_id,surface
        FROM eve_sessions WHERE session_id=$1`, [sessionId]).then(result => result.rows)
      const snapshot = async () => ({ event: await state(eventId), projections: await projection(eventId), sessions: await registered() })
      const initial = await snapshot()
      assert.deepEqual(initial.sessions, [{ session_id: sessionId, owner_id: ownerId, bot_id: botId, workspace_id: workspaceId, surface: 'web' }])
      assert.equal(initial.event.payload.submissionId, submissionId)
      assert.equal(initial.event.payload.source, 'person')
      assert.equal(initial.event.deliveredAt, null)
      assert.equal(initial.event.wakeLeaseUntil, null)
      assert.deepEqual(initial.projections, [])
      let sends = 0, factories = 0
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const receipt = { sessionId, deliveryId: 'fixture-signed-recovery' }
      const fake = session(async (text, options) => {
        assert.equal(++sends, 1)
        assert.equal(text, message)
        assert.equal(options.idempotencyKey, 'mikka-event:' + eventId)
        assert.equal(options.auth.principalId, ownerId)
        assert.deepEqual(options.auth.attributes, { botId, workspaceId, surface: 'web', sourceEventId: eventId })
        entered.resolve()
        await release.promise
        return receipt
      })
      const args = { from(address: string) {
        assert.equal(address, conversationAddress(scope))
        factories++
        return { create: async () => ({ session: fake }) }
      } } as unknown as Parameters<typeof route.handler>[1]
      const call = (authorization: string) => route.handler(new Request('https://fixture.invalid' + path, {
        method: 'POST', headers: { authorization, 'content-type': 'application/json' }, body: JSON.stringify({ eventId }),
      }), args)
      const denied = await call(signInternalEveAuthorization(scope, randomBytes(32).toString('hex')))
      assert.equal(denied.status, 401)
      assert.deepEqual(await denied.json(), { ok: false, error: 'authRequired' })
      assert.deepEqual([factories,sends], [0,0])
      assert.deepEqual(await snapshot(), initial)

      const first = call(internalEveAuthorization(scope))
      try {
        await Promise.race([entered.promise, Promise.resolve(first).then(() => assert.fail('signed request must first enter the fake send'))])
        const held = await snapshot()
        assert.ok(held.event.wakeLeaseUntil instanceof Date)
        assert.deepEqual({ ...held, event: { ...held.event, wakeLeaseUntil: null } }, initial)
        const replay = await call(internalEveAuthorization(scope))
        assert.equal(replay.status, 200)
        assert.deepEqual(await replay.json(), { ok: true, ...pending })
        assert.deepEqual(await snapshot(), held)
        assert.equal(sends, 1)
      } finally { release.resolve(); await first }
      const accepted = await first
      assert.equal(accepted.status, 200)
      assert.deepEqual(await accepted.json(), { ok: true, ...receipt })
      const post = await snapshot()
      assert.ok(post.event.deliveredAt instanceof Date)
      assert.deepEqual(post.event.payload, initial.event.payload)
      assert.deepEqual(post.sessions, initial.sessions)
      assert.deepEqual(post.projections, [{ accepted: 'true' }])

      const replay = await call(internalEveAuthorization(scope))
      assert.equal(replay.status, 200)
      assert.deepEqual(await replay.json(), { ok: true, ...pending })
      assert.equal(sends, 1)
      assert.deepEqual(await snapshot(), post)
    } finally {
      if (previousKey === undefined) delete process.env.BETTER_AUTH_SECRET
      else process.env.BETTER_AUTH_SECRET = previousKey
    }
  })

  await t.test('without a registered session, no lease is taken and no work is sent', async () => {
    const { eventId } = await record('Not yet sent fixture')
    const before = await state(eventId)
    const missingId = 'ordinary-unregistered-' + randomUUID()
    const missing = session(async () => assert.fail('a missing scoped session cannot claim an ordinary input'), missingId)
    assert.deepEqual(await deliverEveEvent(scope, missing, eventId), { ...pending, sessionId: missingId })
    assert.deepEqual(await state(eventId), before)
    assert.deepEqual(await projection(eventId), [])
  })
})

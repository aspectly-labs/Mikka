// G06-002 red acceptance: Eve delivery must inherit the caller's cancellation
// and the sweep's absolute remaining budget across both response headers and
// body reads. Uses real PostgreSQL scope validation and a real loopback HTTP server.
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Socket } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { disposableDatabase } from '../../tests/helpers/e2e-target.mjs'

const valid = disposableDatabase() && process.env.E2E_DATABASE_URL === process.env.MIKKA_DATABASE_URL && process.env.E2E_DATABASE_URL === process.env.DATABASE_URL
if (process.env.REQUIRE_DB === '1' && !valid) throw new Error('Eve HTTP deadline tests require matching isolated loopback _e2e databases')

type Scope = { ownerId: string; botId: string; workspaceId: string; surface: 'web' }

test('sendEveEvent cancellation and absolute deadline cover stalled headers and body', { skip: !valid, timeout: 20_000 }, async t => {
  const priorSecret = process.env.BETTER_AUTH_SECRET
  const priorEve = process.env.MIKKA_EVE_ORIGIN
  process.env.BETTER_AUTH_SECRET = randomBytes(32).toString('hex')
  t.after(() => {
    if (priorSecret === undefined) delete process.env.BETTER_AUTH_SECRET; else process.env.BETTER_AUTH_SECRET = priorSecret
    if (priorEve === undefined) delete process.env.MIKKA_EVE_ORIGIN; else process.env.MIKKA_EVE_ORIGIN = priorEve
  })

  const { pool } = await import('../db')
  const ownerId = 'eve-deadline-' + randomUUID()
  const workspaceId = randomUUID(), botId = randomUUID()
  await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,\'Eve deadline fixture\',$2,true,now(),now())', [ownerId, ownerId + '@example.invalid'])
  await pool.query('INSERT INTO mikka_workspaces(id,"userId",name)VALUES($1,$2,\'Eve deadline fixture\')', [workspaceId, ownerId])
  await pool.query('INSERT INTO mikka_workspace_members("workspaceId","userId",name,email,role)VALUES($1,$2,\'Owner\',$3,\'admin\')', [workspaceId, ownerId, ownerId + '@example.invalid'])
  await pool.query('INSERT INTO bots(id,"ownerId","workspaceId",name)VALUES($1,$2,$3,\'Eve deadline bot\')', [botId, ownerId, workspaceId])
  t.after(async () => {
    await pool.query('DELETE FROM bots WHERE id=$1', [botId])
    await pool.query('DELETE FROM mikka_workspace_members WHERE "workspaceId"=$1', [workspaceId])
    await pool.query('DELETE FROM mikka_workspaces WHERE id=$1', [workspaceId])
    await pool.query('DELETE FROM "user" WHERE id=$1', [ownerId])
    await pool.end()
  })

  let stall: 'headers' | 'body' | '401' | '403' = 'headers'
  let recordRequest: ((at: number) => void) | undefined
  let recordBodyRead: ((at: number) => void) | undefined
  const readJson = Response.prototype.json
  // Observe the real fetch response entering its body read before aborting it.
  t.mock.method(Response.prototype, 'json', function (this: Response) {
    const result = readJson.call(this)
    recordBodyRead?.(Date.now())
    return result
  })

  const sockets = new Set<Socket>()
  const requests: string[] = []
  const server: Server = createServer((request, response) => {
    requests.push(request.url ?? '')
    recordRequest?.(Date.now())
    if (stall === '401' || stall === '403') {
      response.writeHead(Number(stall), { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: 'synthetic denial' }))
      return
    }
    if (stall === 'body') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.write('{"sessionId":"stalled"')
    }
    // Neither mode writes the rest of the response. The transport under test
    // must abort both the header wait and the body read.
  })
  server.on('connection', socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise(resolve => server.close(resolve))
  })
  process.env.MIKKA_EVE_ORIGIN = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  const { sendEveEvent } = await import('./server-client')
  const { assertEveScope } = await import('./scope')
  const scope: Scope = { ownerId, botId, workspaceId, surface: 'web' }
  await assertEveScope(scope)

  async function expectSettled(mode: 'headers' | 'body', cancellation: 'caller' | 'deadline') {
    stall = mode
    const probe = `${mode}/${cancellation}`
    const requestCount = requests.length
    const received = Promise.withResolvers<number>()
    const readingBody = Promise.withResolvers<number>()
    recordRequest = received.resolve
    recordBodyRead = readingBody.resolve
    const ready = mode === 'headers'
      ? received.promise
      : Promise.all([received.promise, readingBody.promise]).then(([, at]) => at)

    const controller = new AbortController()
    // Leave room for the real PG checks and loopback connection on loaded CI
    // runners. The absolute budget still starts before either operation.
    const deadline = Date.now() + (cancellation === 'caller' ? 10_000 : 1_000)
    const settled = sendEveEvent(scope, randomUUID(), { signal: controller.signal, deadline }).then(
      () => ({ name: 'resolved', at: Date.now() }),
      (error: unknown) => ({ name: error instanceof Error ? error.name : 'non-Error rejection', at: Date.now() }),
    )
    const readyAt = await Promise.race([
      ready,
      settled.then(({ name }) => assert.fail(`${probe} settled as ${name} before reaching its stall`)),
    ])
    assert.ok(readyAt < deadline, `${probe} must reach its stall before the deadline`)
    recordRequest = undefined
    recordBodyRead = undefined

    const controlAt = cancellation === 'caller' ? Date.now() : deadline
    if (cancellation === 'caller') controller.abort()
    const result = await Promise.race([
      settled,
      delay(Math.max(0, controlAt + 1_000 - Date.now()), undefined, { ref: false }),
    ])
    assert.ok(result, `${probe} delivery is still in flight after its cancellation`)
    assert.equal(result.name, cancellation === 'caller' ? 'AbortError' : 'TimeoutError', probe)
    // Account for wall clock and timer rounding while rejecting early expiry.
    assert.ok(result.at >= controlAt - 20 && result.at < controlAt + 1_000,
      `${probe} settled ${result.at - controlAt}ms from cancellation`)
    assert.equal(requests.length, requestCount + 1, `${probe} must reach the real server exactly once`)
  }

  await expectSettled('headers', 'caller')
  await expectSettled('headers', 'deadline')
  await expectSettled('body', 'caller')
  await expectSettled('body', 'deadline')
  for (const status of ['401', '403'] as const) {
    stall = status
    const requestCount = requests.length
    await assert.rejects(sendEveEvent(scope, randomUUID(), { deadline: Date.now() + 2_000 }), /coordinatorUnavailable/)
    assert.equal(requests.length, requestCount + 1, `HTTP ${status} must reach the real server exactly once`)
  }
  assert.equal(requests.length, 6, 'each probe reached the real HTTP server once; 401/403 and stalls have no hidden retry layer')
})

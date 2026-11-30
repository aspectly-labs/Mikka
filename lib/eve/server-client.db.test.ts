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
type DesiredSend = (scope: Scope, eventId: string, options: { signal?: AbortSignal; deadline?: number }) => Promise<unknown>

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
  const sockets = new Set<Socket>()
  const requests: string[] = []
  const server: Server = createServer((request, response) => {
    requests.push(request.url ?? '')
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
  const send = sendEveEvent as unknown as DesiredSend
  const scope: Scope = { ownerId, botId, workspaceId, surface: 'web' }
  await assertEveScope(scope) // warm isolated PG scope validation; probes measure transport cleanup

  async function expectSettled(mode: 'headers' | 'body', cancellation: 'caller' | 'deadline') {
    stall = mode
    const controller = new AbortController()
    const started = Date.now()
    const options = cancellation === 'caller'
      ? { signal: controller.signal, deadline: started + 10_000 }
      : { signal: controller.signal, deadline: started + 120 }
    const controlAt = cancellation === 'caller' ? started + 100 : options.deadline
    let outcome: 'pending' | 'resolved' | Error = 'pending'
    const promise = send(scope, randomUUID(), options)
    promise.then(() => { outcome = 'resolved' }, error => { outcome = error instanceof Error ? error : new Error(String(error)) })
    if (cancellation === 'caller') setTimeout(() => controller.abort(), 100).unref()
    const limit = started + 1_500
    while (outcome === 'pending' && Date.now() < limit) await delay(10)
    assert.notEqual(outcome, 'pending', `${mode}/${cancellation} delivery is still in flight after its cancellation`)
    assert.notEqual(outcome, 'resolved', `${mode}/${cancellation} delivery cannot succeed while the server stalls`)
    assert.ok(Date.now() - controlAt < 1_000, `${mode}/${cancellation} cleanup exceeded the approved one-second tolerance`)
  }

  await expectSettled('headers', 'caller')
  await expectSettled('headers', 'deadline')
  await expectSettled('body', 'caller')
  await expectSettled('body', 'deadline')
  for (const status of ['401', '403'] as const) {
    stall = status
    await assert.rejects(send(scope, randomUUID(), { deadline: Date.now() + 2_000 }), /coordinatorUnavailable/)
  }
  assert.equal(requests.length, 6, 'each probe reached the real HTTP server once; 401/403 and stalls have no hidden retry layer')
})

// G07-001 acceptance: the current daemon HttpServerLink and Outbox against the
// real events/complete routes over loopback HTTP and isolated PostgreSQL.
// No transport or database fake: the only test seam is Next's after() scheduler.
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mock, test } from 'node:test'
import { emptyRunReport } from '@mikka/protocol'
import { DAEMON_PROTOCOL_VERSION } from '@mikka/protocol/daemon'
import { MIN_DAEMON_VERSION, RUN_EVENT_BATCH_MAX_CHUNKS } from '@mikka/protocol/device'
import { dbUrl, seedBot, seedUser, seedWorkspace } from './support/workspace-admin-db'

test('daemon outbox shards a 1001-chunk offline backlog through real HTTP and PostgreSQL', { skip: !dbUrl, timeout: 60_000 }, async t => {
  const savedSecret = process.env.BETTER_AUTH_SECRET
  process.env.BETTER_AUTH_SECRET ??= randomBytes(32).toString('hex')
  t.after(() => { if (savedSecret === undefined) delete process.env.BETTER_AUTH_SECRET; else process.env.BETTER_AUTH_SECRET = savedSecret })
  const runtime = await import('@/lib/server-runtime/server')
  mock.module('@/lib/server-runtime/server', { namedExports: { ...runtime, after: () => {} } })
  const { Pool } = await import('pg')
  const pool = new Pool({ connectionString: dbUrl, max: 3 })
  const { pool: appPool } = await import('../lib/db')
  const { workspacePool } = await import('../lib/workspace-db')
  const eventsRoute = await import('../app/v1/runs/[runId]/events/route')
  const completeRoute = await import('../app/v1/runs/[runId]/complete/route')
  const registerRoute = await import('../app/v1/devices/register/route')
  const { hashDeviceToken } = await import('../lib/device-link')
  const { HttpServerLink } = await import('../packages/daemon/src/server-link-http')
  const { Outbox } = await import('../packages/daemon/src/outbox')
  const { createLogger } = await import('../packages/daemon/src/log')

  const owner = await seedUser(pool, 'g07-outbox')
  const ws = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }])
  const botId = await seedBot(pool, ws.id, owner)
  const deviceId = randomUUID(), agentId = randomUUID(), runId = randomUUID(), tokenId = randomUUID()
  const token = `orv_test_${randomUUID()}`
  await pool.query(`INSERT INTO devices (id,"ownerId",name,kind,enabled,"daemonVersion","protocolVersion","lastSeenAt",harnesses,"sessionOpenedAt") VALUES ($1,$2,'G07','local',true,$3,$4,now(),'[]'::jsonb,now())`, [deviceId, owner, MIN_DAEMON_VERSION, DAEMON_PROTOCOL_VERSION])
  await pool.query('INSERT INTO agents (id,"userId","deviceId",harness,name) VALUES ($1,$2,$3,\'codex\',$4)', [agentId, owner, deviceId, `g07-${agentId.slice(0, 8)}`])
  await pool.query('INSERT INTO agent_runs (id,"userId","agentId","workspaceId","botId","deviceId",status,"startedAt") VALUES ($1,$2,$3,$4,$5,$6,\'running\',now())', [runId, owner, agentId, ws.id, botId, deviceId])
  await pool.query('INSERT INTO device_tokens (id,"userId","tokenHash") VALUES ($1,$2,$3)', [tokenId, owner, hashDeviceToken(token)])

  let server: Server | undefined
  const outboxDir = mkdtempSync(join(tmpdir(), 'g07-outbox-'))
  t.after(async () => {
    if (server) await new Promise(resolve => server!.close(resolve))
    rmSync(outboxDir, { recursive: true, force: true })
    await pool.query('DELETE FROM run_chunks WHERE "runId"=$1', [runId])
    await pool.query('DELETE FROM agent_runs WHERE id=$1', [runId])
    await pool.query('DELETE FROM agents WHERE id=$1', [agentId])
    await pool.query('DELETE FROM device_tokens WHERE id=$1', [tokenId])
    await pool.query('DELETE FROM devices WHERE id=$1', [deviceId])
    await pool.query('DELETE FROM bots WHERE id=$1', [botId])
    await pool.query('DELETE FROM mikka_workspace_members WHERE "workspaceId"=$1', [ws.id])
    await pool.query('DELETE FROM mikka_workspaces WHERE id=$1', [ws.id])
    await pool.query('DELETE FROM "user" WHERE id=$1', [owner])
    await Promise.all([pool.end(), appPool.end(), workspacePool.end()])
  })

  const dispatch = async (request: Request) => {
    const path = new URL(request.url).pathname
    const runMatch = path.match(/^\/v1\/runs\/([^/]+)\/(events|complete)$/)
    if (path === '/v1/devices/register') return registerRoute.POST(request)
    if (runMatch?.[2] === 'events') return eventsRoute.POST(request, { params: Promise.resolve({ runId: runMatch[1]! }) })
    if (runMatch?.[2] === 'complete') return completeRoute.POST(request, { params: Promise.resolve({ runId: runMatch[1]! }) })
    return new Response(null, { status: 404 })
  }
  server = createServer((req, res) => {
    void (async () => {
      const body = Buffer.concat(await Array.fromAsync(req as unknown as AsyncIterable<Buffer>))
      const headers = new Headers(req.headers as Record<string, string>)
      for (const name of ['host', 'connection', 'content-length']) headers.delete(name)
      const response = await dispatch(new Request(`http://127.0.0.1${req.url}`, { method: req.method, headers, body }))
      res.writeHead(response.status, Object.fromEntries(response.headers.entries()))
      res.end(Buffer.from(await response.arrayBuffer()))
    })().catch(error => {
      res.writeHead(500); res.end(String(error instanceof Error ? error.stack : error))
    })
  })
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  const link = new HttpServerLink(origin)
  await link.registerDevice(token, { name: 'G07', platform: 'linux', arch: 'x64', daemonVersion: MIN_DAEMON_VERSION, protocolVersion: DAEMON_PROTOCOL_VERSION, harnesses: [] }, deviceId)
  const outbox = new Outbox(outboxDir, link, createLogger(), 30_000)
  const count = RUN_EVENT_BATCH_MAX_CHUNKS + 1
  for (let seq = 1; seq <= count; seq++) outbox.push(runId, { kind: 'chunk', seq, chunk: { type: 'text-delta', delta: `x${seq}` } as never })
  outbox.push(runId, { kind: 'complete', completion: { stopReason: 'cancelled', report: emptyRunReport('cancelled') } })
  // The pushes were appended synchronously. One reconnect flush is the offline recovery under test.
  await outbox.flush(runId)
  await outbox.close()

  const { rows } = await pool.query<{ seq: number; type: string }>('SELECT seq,chunk->>\'type\' AS type FROM run_chunks WHERE "runId"=$1 ORDER BY seq', [runId])
  assert.equal(rows.length, count, 'every legal chunk lands exactly once')
  assert.deepEqual(rows.map(row => row.seq), Array.from({ length: count }, (_, index) => index + 1), 'server sequence is exact and ordered')
  const duplicates = await pool.query('SELECT seq,COUNT(*) FROM run_chunks WHERE "runId"=$1 GROUP BY seq HAVING COUNT(*)>1', [runId])
  assert.equal(duplicates.rowCount, 0)
  const completion = await pool.query('SELECT status,"stopReason" FROM agent_runs WHERE id=$1', [runId])
  assert.equal(completion.rows[0]?.stopReason, 'cancelled', 'terminal completion is delivered after the chunks')
})

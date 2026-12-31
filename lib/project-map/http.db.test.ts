import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mock, test } from 'node:test'
import { RUN_DECISION_CATALOGUE } from './mcp-tool'
import { dbUrl, seedAgent, seedIssue, seedPersonalWorkspace, seedProject, seedProjectTasks, seedRun, seedUser, seedWorkspace } from '../../tests/support/workspace-admin-db'
import { createApiHandler } from '../../apps/api/src/application'
import * as apiServer from '../../lib/server-runtime/server'
import { ownLiveRuntime } from '../../tests/support/live-runtime'

test('decision GET bridge and worker MCP persist through real token authorization', { skip: !dbUrl }, async t => {
  mock.module('@/lib/server-runtime/server', { namedExports: apiServer })
  const live = await ownLiveRuntime(t)
  mock.module('@/lib/auth', { namedExports: {
    MOBILE_APP_ORIGIN: 'mikka://', auth: { api: { getSession: async () => null } },
  } })
  const { Pool } = await import('pg')
  const connection = new Pool({ connectionString: dbUrl, max: 2 })
  const { pool } = await import('@/lib/db')
  const { workspacePool } = await import('@/lib/workspace-db')
  const { createLegacyPersonalAccessToken } = await import('@/lib/tokens/store')
  const { issueRunToken } = await import('@/lib/mcp/worker')
  const route = await import('../../app/api/projects/[projectId]/decisions/route')
  const mcp = await import('../../app/api/mcp/route')
  // Exercise the real API request scope used by MCP's retained tool callbacks.
  const api = createApiHandler([
    { path: '/mikka/api/mcp', template: '/api/mcp', source: 'app/api/mcp/route.ts', methods: ['POST'], load: async () => mcp },
    { path: '/mikka/api/projects/[projectId]/decisions', template: '/api/projects/[projectId]/decisions', source: 'app/api/projects/[projectId]/decisions/route.ts', methods: ['GET'], load: async () => route },
  ])
  const owner = await seedUser(connection, 'decision-http-owner'), other = await seedUser(connection, 'decision-http-other')
  const workspace = { id: await seedPersonalWorkspace(connection, owner) }
  const foreign = await seedWorkspace(connection, other, [{ userId: other, role: 'admin' }])
  const projectId = await seedProject(connection, owner, [])
  const issueId = await seedIssue(connection, owner)
  await seedProjectTasks(connection, projectId, [issueId])
  const token = await createLegacyPersonalAccessToken(owner, workspace.id, { name: 'Project decisions HTTP test' })
  const otherToken = await createLegacyPersonalAccessToken(other, foreign.id, { name: 'Foreign project decisions HTTP test' })
  const agentId = await seedAgent(connection, owner)
  const runId = await seedRun(connection, { userId: owner, agentId, issueId, status: 'running' })
  const runToken = await issueRunToken({ id: runId, userId: owner })
  const server = createServer(async (incoming, outgoing) => {
    try {
      const chunks: Buffer[] = []
      for await (const chunk of incoming) chunks.push(Buffer.from(chunk))
      const request = new Request('http://127.0.0.1' + incoming.url, {
        method: incoming.method, headers: Object.fromEntries(Object.entries(incoming.headers).filter((entry): entry is [string, string] => typeof entry[1] === 'string')),
        ...(incoming.method !== 'GET' ? { body: Buffer.concat(chunks).toString('utf8') } : {}),
      })
      const response = await api.fetch(request)
      outgoing.writeHead(response.status, Object.fromEntries(response.headers))
      outgoing.end(await response.text())
    } catch { outgoing.writeHead(500); outgoing.end('handlerFailed') }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const origin = 'http://127.0.0.1:' + address.port
  t.after(async () => { server.close(); server.closeAllConnections(); try { await live.close() } finally { await Promise.all([connection.end(), pool.end(), workspacePool.end()]) } })
  const path = '/mikka/api/projects/' + projectId + '/decisions'
  const input = { workspaceId: workspace.id, kind: 'confirm', title: 'Retain the history', summary: 'Keep earlier reasons', reason: 'A later correction must remain auditable', idempotencyKey: 'mcp-real-write' }
  const send = (pathname: string, bearer: string | null, body?: unknown) => fetch(origin + pathname, {
    method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(10_000),
    headers: { ...(bearer ? { authorization: 'Bearer ' + bearer } : {}), 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  const rpc = async (bearer: string, method: string, params: unknown) => {
    const response = await send('/mikka/api/mcp', bearer, { jsonrpc: '2.0', id: 1, method, params })
    const text = await response.text()
    const payload = text.trim().startsWith('{') ? JSON.parse(text) : JSON.parse(text.split('\n').find(line => line.startsWith('data: '))!.slice(6))
    return { response, payload }
  }
  await t.test('exported worker MCP lists and actually calls record_decision; GET reads back the recorded row and retired POST fails', async () => {
    const listed = await rpc(runToken.token, 'tools/list', {})
    assert.equal(listed.response.status, 200)
    assert.deepEqual(listed.payload.result.tools.find((tool: { name: string }) => tool.name === 'record_decision'), RUN_DECISION_CATALOGUE.tool)
    const args = { ...input, projectId, issueId }
    const called = await rpc(runToken.token, 'tools/call', { name: 'record_decision', arguments: args })
    assert.equal(called.response.status, 200)
    assert.notEqual(called.payload.result.isError, true)
    const { rows } = await connection.query('select id,"captureMode","recordedBy" from project_decisions where "runId"=$1', [runId])
    assert.equal(rows.length, 1)
    assert.equal(rows[0].captureMode, 'live')
    assert.equal(rows[0].recordedBy.id, runId)
    const second = await rpc(runToken.token, 'tools/call', { name: 'record_decision', arguments: args })
    assert.equal(second.response.status, 200)
    assert.equal((await connection.query('select count(*)::int as count from project_decisions where "runId"=$1', [runId])).rows[0].count, 1)
    const read = await send(path + '?workspaceId=' + workspace.id, token.token)
    assert.equal(read.status, 200)
    assert.equal(read.headers.get('cache-control'), 'private, no-store')
    const data = await read.json()
    assert.equal(data.projectId, projectId)
    assert.equal(data.decisions.length, 1)
    assert.equal(data.decisions[0].id, rows[0].id)
    assert.equal((await send(path + '?workspaceId=' + workspace.id, null)).status, 401)
    assert.equal((await send(path + '?workspaceId=' + foreign.id, otherToken.token)).status, 404)
    assert.equal((await send(path, token.token, input)).status, 405)
    assert.equal((await send(path + '/from-message', token.token, input)).status, 404)
    await connection.query('update run_tokens set "revokedAt"=now() where "runId"=$1', [runId])
    const denied = await send('/mikka/api/mcp', runToken.token, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'record_decision', arguments: { ...args, idempotencyKey: 'revoked' } } })
    assert.equal(denied.status, 401)
  })
})

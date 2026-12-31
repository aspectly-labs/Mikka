import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { configureTaskBridge, taskMachine } from './task-machine.mjs'

const grant = { ownerId: 'owner', workspaceId: randomUUID(), taskId: randomUUID(), runId: randomUUID(),
  operationId: randomUUID(), repositoryKey: 'v2/github.com/owner/repo', expiresAt: Date.now() + 300_000 }

const request = path => new Request('http://task-machine.internal' + path, {
  method: 'POST',
  headers: { authorization: 'Bearer fixture-token', 'content-type': 'application/json' },
  body: JSON.stringify({ grant }),
})
const open = (machine) => taskMachine(request('/v1/open'), { TASK_MACHINE: machine }, { params: { token: 'fixture-token' } })

test('a full workspace capacity pool rejects admission as retryable capacity, not a generic failure', async () => {
  const response = await open({ async open() { throw new Error('Workspace task machine capacity exhausted') } })
  assert.equal(response.status, 429)
  assert.deepEqual(await response.json(), { error: 'capacity' })
})

test('grant, lease and writer failures keep their distinct refusal codes', async () => {
  for (const [message, status, code] of [
    ['Invalid task machine grant', 400, 'invalid_grant'],
    ['Task machine lease expired', 410, 'lease_expired'],
    ['Task machine already has a writer', 409, 'machine_unavailable'],
    ['provider exploded', 503, 'machine_unavailable'],
  ]) {
    const response = await open({ async open() { throw new Error(message) } })
    assert.deepEqual([response.status, await response.json()], [status, { error: code }], message)
  }
})

test('a valid open passes the grant to the machine and returns its receipt', async () => {
  const seen = []
  const response = await open({ async open(identity) { seen.push(identity); return { state: 'running', instanceId: 'a'.repeat(64) } } })
  assert.equal(response.status, 200)
  assert.deepEqual(seen, [grant])
  assert.equal((await response.json()).state, 'running')
})

test('portable archive bytes stream only through an authenticated task bridge', async () => {
  const payload = Uint8Array.from([0, 1, 255])
  const receipt = { size: payload.length, sha256: 'b'.repeat(64), headSha: 'c'.repeat(40) }
  const identity = { ...grant, portableWorkspace: receipt }
  const id = randomUUID()
  const machine = {
    async stagePortableArchive(received, body) {
      assert.deepEqual(received, identity)
      assert.deepEqual(new Uint8Array(await new Response(body).arrayBuffer()), payload)
      return receipt
    },
    async portableArchive(received, operation, archiveId) {
      assert.deepEqual(received, grant)
      assert.equal(operation, 'read')
      assert.equal(archiveId, id)
      return new Response(payload)
    },
  }
  const stage = (authorization, encodedGrant = Buffer.from(JSON.stringify(identity)).toString('base64')) =>
    taskMachine(new Request('http://task-machine.internal/v1/stage-portable-archive', {
      method: 'POST', headers: { authorization, 'content-type': 'application/octet-stream', 'x-mikka-task-grant': encodedGrant },
      body: payload,
    }), { TASK_MACHINE: machine }, { params: { token: 'fixture-token' } })
  assert.equal((await stage('Bearer wrong')).status, 403)
  assert.equal((await stage('Bearer fixture-token', 'invalid')).status, 400)
  assert.deepEqual(await (await stage('Bearer fixture-token')).json(), receipt)
  const request = new Request('http://task-machine.internal/v1/portable-archive', {
    method: 'POST',
    headers: { authorization: 'Bearer fixture-token', 'content-type': 'application/json' },
    body: JSON.stringify({ grant, operation: 'read', id }),
  })
  const read = await taskMachine(request, { TASK_MACHINE: machine }, { params: { token: 'fixture-token' } })
  assert.deepEqual(new Uint8Array(await read.arrayBuffer()), payload)
})

test('a DO reconnect keeps its own bridge capability and a different DO gets another', async () => {
  const start = async (state) => {
    let configured
    let ready
    const host = { envVars: {}, async setOutboundByHost(...params) { configured = params } }
    configureTaskBridge(host, { storage: { kv: { get: k => state.get(k), put: (k,v) => state.set(k,v) } }, blockConcurrencyWhile(fn) { ready = fn() } })
    await ready
    const token = host.envVars.MIKKA_TASK_MACHINE_BRIDGE_TOKEN
    assert.deepEqual(configured, ['task-machine.internal', 'taskMachine', { token }])
    assert.ok(token.length > 60)
    return token
  }
  const storage = new Map()
  const token = await start(storage)
  assert.equal(await start(storage), token)
  assert.notEqual(await start(new Map()), token)
})

test('task bridge fixes the authority and methods and forwards only a grant and chosen arguments', async () => {
  const seen = []
  const machine = {
    async status(...args) { seen.push(args); return { running: true } },
    async writeFile(...args) { seen.push(args); return { checkpoint: true } },
    async readFile(grant, path) { return path === '/missing' ? null : Uint8Array.of(0, 42, 255) },
    async removePath(...args) { seen.push(args) },
    async park() { throw new Error('Task machine scope mismatch') },
  }
  const token = 'fixture', grant = { ownerId: 'one' }, env = { TASK_MACHINE: machine }, context = { params: { token } }
  const call = (path, data, options = {}) => taskMachine(new Request('http://task-machine.internal' + path, {
    method: 'POST', headers: { authorization: 'Bearer '+token, 'content-type': 'application/json', 'x-untrusted': 'unused' }, body: JSON.stringify(data), ...options
  }), env, context)
  assert.deepEqual(await (await call('/v1/status', { grant })).json(), { running: true })
  assert.deepEqual(await (await call('/v1/write-file', { grant, path: '/bin', base64: 'ACr/' })).json(), { checkpoint: true })
  assert.deepEqual(seen, [[grant], [grant, '/bin', Uint8Array.of(0, 42, 255)]])
  assert.equal((await call('/v1/remove-path', { grant, path:'/f' })).status, 200)
  assert.deepEqual(seen.at(-1), [grant, '/f', { force:false, recursive:false }])
  assert.equal((await call('/v1/remove-path', { grant, path:'/f', recursive:true })).status, 200)
  assert.deepEqual(seen.at(-1), [grant, '/f', { force:false, recursive:true }])
  assert.equal((await call('/v1/remove-path', { grant, path:'/f', force:null })).status, 400)
  assert.deepEqual(new Uint8Array(await (await call('/v1/read-file', { grant, path: '/bin' })).arrayBuffer()), Uint8Array.of(0, 42, 255))
  assert.equal((await call('/v1/read-file', { grant, path:'/missing' })).status, 204)
  assert.equal((await call('/v1/park', { grant })).status, 404)
  assert.equal((await call('/v1/status', { grant }, { headers: {} })).status, 403)
  assert.equal((await call('/v1/status?next=elsewhere', { grant })).status, 404)
  assert.equal((await call('/v1/unchecked', { grant })).status, 404)
  assert.equal((await call('/v1/write-file', { grant, path: '/f', base64: '!' })).status, 400)
  assert.equal((await call('/v1/open', { grant, junk: 'x'.repeat(17*1024) })).status, 413)
  assert.equal((await taskMachine(new Request('https://outside.example/v1/status'), env, context)).status, 404)
})

test('the task process handshake requires the private host capability, binding and an exact WebSocket upgrade', async () => {
  const token = 'per-shared-host', url = 'http://task-machine.internal/v1/process'
  const context = { params: { token } }, env = { TASK_MACHINE: {} }
  const headers = { authorization: 'Bearer ' + token, upgrade: 'websocket' }
  const send = (target, options, bindings = env) => taskMachine(new Request(target, options), bindings, context)
  assert.equal((await send(url, { headers: { upgrade: 'websocket' } })).status, 403)
  assert.equal((await send(url, { headers: { ...headers, authorization: 'Bearer other' } })).status, 403)
  assert.equal((await send(url, { headers: { authorization: headers.authorization } })).status, 400)
  assert.equal((await send(url, { method: 'POST', headers })).status, 400)
  assert.equal((await send(url + '?run=x', { headers })).status, 404)
  assert.equal((await send(url.replace('task-machine.internal', 'another.internal'), { headers })).status, 404)
  assert.equal((await send(url, { headers }, {})).status, 503)
})

test('archive capture forwards the selected checkout only for capture', async () => {
  const id = randomUUID(), worktreeRunId = randomUUID()
  const calls = []
  const TASK_MACHINE = { async portableArchive(...args) { calls.push(args); return { id } } }
  for (const operation of ['capture', 'read', 'delete']) {
    const response = await taskMachine(new Request('http://task-machine.internal/v1/portable-archive', {
      method: 'POST', headers: { authorization: 'Bearer fixture-token', 'content-type': 'application/json' },
      body: JSON.stringify({ grant, id, operation, worktreeRunId }),
    }), { TASK_MACHINE }, { params: { token: 'fixture-token' } })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { id })
    assert.deepEqual(calls.shift(), [grant, operation, id, operation === 'capture' ? worktreeRunId : undefined])
  }
})

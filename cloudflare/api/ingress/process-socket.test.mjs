import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'

class SocketFixture {
  constructor() {
    this.listeners = new Map()
  }
  accept() {}
  addEventListener(type, listener) { this.listeners.set(type, listener) }
  fire(type) { this.listeners.get(type)?.() }
}

function pairFixture() {
  const client = new SocketFixture(), server = new SocketFixture()
  return { 0: client, 1: server, client, server }
}

function workerdResponse101(t) {
  const previous = globalThis.Response
  globalThis.Response = class WorkerResponse {
    constructor(body, init = {}) {
      this.status = init.status ?? 200
      this.webSocket = init.webSocket
    }
  }
  t.after(() => { globalThis.Response = previous })
}

async function processSocketModule(t, sessions) {
  const hooks = (await import('node:module')).registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier !== 'capnweb') return nextResolve(specifier, context)
      const source = `export class RpcTarget {}\nexport function newWebSocketRpcSession(server, api) { globalThis.__taskProcessSessions.push({ server, api }) }`
      return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true }
    },
  })
  t.after(() => hooks.deregister())
  globalThis.__taskProcessSessions = sessions
  t.after(() => { delete globalThis.__taskProcessSessions })
  return import('./process-socket.mjs')
}

function grant() {
  return { ownerId: 'owner', workspaceId: randomUUID(), taskId: randomUUID(), runId: randomUUID(),
    operationId: randomUUID(), repositoryKey: 'v2/github.com/OWNER/Repo', expiresAt: Date.now() + 300_000 }
}

function socketRequest() {
  return new Request('http://task-machine.internal/v1/process', { headers: { upgrade: 'websocket' } })
}

test('the ingress process socket admits one scoped spawn, canonicalizes its grant and delegates the process handle', async (t) => {
  workerdResponse101(t)
  const sessions = []
  const previousPair = globalThis.WebSocketPair
  const pair = pairFixture()
  globalThis.WebSocketPair = function WebSocketPair() { return pair }
  t.after(() => { globalThis.WebSocketPair = previousPair })
  const { handleTaskProcessSocket } = await processSocketModule(t, sessions)
  const spawned = []
  const response = handleTaskProcessSocket(socketRequest(), { async spawn(identity, options) {
    spawned.push(identity)
    assert.equal(options.stdin, true)
    return { pid: 42, stdout: new ReadableStream(), stderr: new ReadableStream(), stdin: new WritableStream(),
      handle: { wait: async () => 'waited', kill: async () => { killed++ } } }
  } })
  assert.equal(response.status, 101)
  assert.equal(response.webSocket, pair.client)
  assert.equal(sessions.length, 1)
  const identity = grant()
  let killed = 0
  const opened = await sessions[0].api.spawn(identity, { stdin: true })
  assert.equal(opened.pid, 42)
  assert.equal(await opened.handle.wait(), 'waited')
  await opened.handle.kill()
  assert.equal(killed, 1)
  assert.match(identity.repositoryKey, /OWNER/)
  assert.equal(spawned.length, 1)
  assert.equal(spawned[0].repositoryKey, 'v2/github.com/owner/repo')
  assert.notEqual(spawned[0], identity, 'the binding receives the canonical validated grant, not caller-owned mutable input')
  await assert.rejects(sessions[0].api.spawn(identity, {}), /unavailable/)
  pair.server.fire('close')
  assert.equal(killed, 2, 'closing the bridge kills the one active process exactly once more')
})

test('the ingress process socket rejects malformed grants before touching the machine binding', async (t) => {
  workerdResponse101(t)
  const sessions = []
  const previousPair = globalThis.WebSocketPair
  const pair = pairFixture()
  globalThis.WebSocketPair = function WebSocketPair() { return pair }
  t.after(() => { globalThis.WebSocketPair = previousPair })
  const { handleTaskProcessSocket } = await processSocketModule(t, sessions)
  let calls = 0
  handleTaskProcessSocket(socketRequest(), { async spawn() { calls++; throw new Error('must not spawn') } })
  await assert.rejects(sessions[0].api.spawn({ ...grant(), repositoryKey: 'https://user:token@example.invalid/repo' }, {}), /Invalid task machine grant/)
  assert.equal(calls, 0)
})

test('the ingress process socket requires the exact process upgrade route', async (t) => {
  const sessions = []
  const { handleTaskProcessSocket } = await processSocketModule(t, sessions)
  for (const request of [
    new Request('http://task-machine.internal/v1/other', { headers: { upgrade: 'websocket' } }),
    new Request('http://task-machine.internal/v1/process'),
    new Request('http://task-machine.internal/v1/process', { method: 'POST', headers: { upgrade: 'websocket' } }),
  ]) assert.equal(handleTaskProcessSocket(request, {}).status, 404)
  assert.equal(sessions.length, 0)
})

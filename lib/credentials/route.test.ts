import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mock, test } from 'node:test'
import { Client } from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { CredentialError } from '@mikka/protocol/credential-contracts'
import type { BrowserCaller } from './actors'

const actor = { userId: 'fixture-owner', workspaceId: randomUUID() }
const botId = randomUUID(), runId = randomUUID(), subagentId = randomUUID()
const site = 'https://fixture.example'
const calls: string[] = []
const save = mock.fn(async (_actor: BrowserCaller, _submission: { password: string }) => { calls.push('save') })
const otpLease = mock.fn(async (_actor: BrowserCaller, _submission: { code: string }) => 'lease')
let owned = true, allowed = true
const session = { user: { id: actor.userId }, session: { id: randomUUID() } }
mock.module('@/lib/api-auth', { namedExports: { getApiSession: async () => { calls.push('session'); return session } } })
const client = new Client()
mock.method(client, 'query', async (_sql: unknown, values: unknown[]) => {
  assert.deepEqual(values, [runId, actor.userId, actor.workspaceId, 1])
  calls.push('run')
  return { rows: owned ? [[botId]] : [] }
})
mock.module(new URL('../db/index.ts', import.meta.url).href, { namedExports: { db: drizzle(client) } })
mock.module(new URL('./runtime.ts', import.meta.url).href, { namedExports: {
  credentialActor: async (admitted: unknown) => { assert.equal(admitted, session); calls.push('actor'); return actor },
  credentialStore: {
    authorize: async (caller: BrowserCaller) => {
      calls.push('authorize')
      assert.equal(caller.userId, actor.userId)
      assert.equal(caller.workspaceId, actor.workspaceId)
      assert.equal(caller.botId, botId)
      if (!allowed) throw new CredentialError('credential_denied', 404)
    },
    save, otpLease,
    challenge: async () => { calls.push('challenge'); return { origin: site } },
  },
  resolveCredentialBrowser: async () => { calls.push('browser'); return { origin: site } },
  login: async () => {
    calls.push('login')
    assert.equal(save.mock.calls.at(-1)?.arguments[1].password, '')
    return { status: 'submitted' }
  },
  executeCredentialLease: async (lease: string) => {
    assert.equal(lease, 'lease')
    assert.equal(otpLease.mock.calls.at(-1)?.arguments[1].code, '')
    return { status: 'submitted' }
  },
} })
const thread = await import('../../app/api/threads/[runId]/credentials/challenge/route')
const subagent = await import('../../app/api/bots/[botId]/subagents/[id]/credentials/challenge/route')
const submit = await import('../../app/api/bots/[botId]/subagents/[id]/credentials/route')
function request(body: unknown = { site }) {
  return new Request('https://mikka.example/api/credentials', { method: 'POST',
    headers: { origin: 'https://mikka.example', 'content-type': 'application/json', 'x-mikka-credential': '1' },
    body: JSON.stringify(body) })
}
test('thread and subagent challenges resolve the request actor once and authorize the bound browser', async () => {
  calls.length = 0
  assert.equal((await thread.POST(request(), { params: Promise.resolve({ runId }) })).status, 200)
  assert.deepEqual(calls, ['session', 'session', 'actor', 'run', 'authorize', 'browser', 'challenge'])
  calls.length = 0
  assert.equal((await subagent.POST(request(), { params: Promise.resolve({ botId, id: subagentId }) })).status, 200)
  assert.deepEqual(calls, ['session', 'session', 'actor', 'authorize', 'browser', 'challenge'])
})
test('missing run or rejected current binding stops before browser resolution', async () => {
  try {
    owned = false; calls.length = 0
    assert.equal((await thread.POST(request(), { params: Promise.resolve({ runId }) })).status, 404)
    assert.deepEqual(calls, ['session', 'session', 'actor', 'run'])
    owned = true; allowed = false; calls.length = 0
    assert.equal((await thread.POST(request(), { params: Promise.resolve({ runId }) })).status, 404)
    assert.deepEqual(calls, ['session', 'session', 'actor', 'run', 'authorize'])
  } finally { owned = true; allowed = true }
})

test('password and code clear before browser work and on a failed store write', async () => {
  const send = (input: object) => submit.POST(request({ nonce: 'a'.repeat(43), origin: site, username: 'fixture', ...input }),
    { params: Promise.resolve({ botId, id: subagentId }) })
  assert.equal((await send({ password: 'example', origin: 'https://other.invalid' })).status, 404)
  assert.equal((await send({ password: 'x'.repeat(12_288) })).status, 413)
  assert.equal(save.mock.callCount(), 0)
  for (const input of [{ password: 'example' }, { code: '123456' }]) {
    const result = await send(input)
    assert.equal(result.status, 200)
    assert.deepEqual(await result.json(), { status: 'submitted' })
  }
  save.mock.mockImplementationOnce(async () => { throw new Error('private details') })
  const failure = await send({ password: 'example' })
  assert.equal(failure.status, 503)
  assert.deepEqual(await failure.json(), { error: 'credential_unavailable' })
  assert.equal(save.mock.calls.at(-1)?.arguments[1].password, '')
})

import assert from 'node:assert/strict'
import test from 'node:test'
import { z } from 'zod'
import { createDesktopRpc, type DesktopActions } from './handler'
import { createReadBatch } from './read-batch'
import type { ReadBatchCall } from './read-batch-contract'
import { createReadBatchSchema } from './schema-primitives'
import { desktopActionSchemas } from './schemas'

type BatchInput = Parameters<ReturnType<typeof createReadBatch>>[0]
type ExpectFalse<T extends false> = T
export type RejectsRawBatch = ExpectFalse<ReadBatchCall[] extends BatchInput ? true : false>

function fixture() {
  const counts = { transforms: 0, invocations: 0 }
  const schemas = {
    'teams.listTeams': z.tuple([z.string()]).transform(([value]) => {
      counts.transforms++
      return [Number(value)]
    }),
  }
  const batch = createReadBatch(() => actions)
  const actions: DesktopActions = {
    'teams.listTeams': { args: schemas['teams.listTeams'], invoke: async ([value]) => { counts.invocations++; return value } },
    'desktop.readBatch': { args: createReadBatchSchema(() => schemas), invoke: ([calls]) => batch(calls) },
  }
  const handle = createDesktopRpc({ actions, authenticate: async () => ({}), scope: (_, work) => work() })
  const send = (values: unknown[]) => handle(new Request('https://example.test/api/desktop/rpc', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${'x'.repeat(32)}` },
    body: JSON.stringify({ version: 1, action: 'desktop.readBatch', args: [values.map(value => ({ action: 'teams.listTeams', args: [value] }))] }),
  }))
  return { send, counts }
}

test('a full read batch dispatches each normalized tuple exactly once', async () => {
  const { send, counts } = fixture()
  const response = await send(Array.from({ length: 16 }, (_, index) => String(index)))
  assert.equal(response.status, 200)
  assert.deepEqual((await response.json()).result, Array.from({ length: 16 }, (_, result) => ({ ok: true, result })))
  assert.deepEqual(counts, { transforms: 16, invocations: 16 })
})

test('a malformed final tuple rejects the batch before any reader runs', async () => {
  const { send, counts } = fixture()
  const response = await send(['1', null])
  assert.equal(response.status, 400)
  assert.deepEqual(await response.json(), { version: 1, ok: false, error: { code: 'desktop_rpc_request_invalid' } })
  assert.equal(counts.invocations, 0)
})

test('an unregistered final reader rejects a parsed batch before any reader runs', async () => {
  const [calls] = desktopActionSchemas['desktop.readBatch'].parse([[
    { action: 'teams.listTeams', args: [] },
    { action: 'team-relations.listProjectTeams', args: [] },
  ]])
  let invocations = 0
  const batch = createReadBatch(() => ({
    'teams.listTeams': { args: desktopActionSchemas['teams.listTeams'], invoke: async () => { invocations++ } },
  }))
  await assert.rejects(batch(calls), { name: 'TypeError', message: 'desktop_rpc_request_invalid' })
  assert.equal(invocations, 0)
})

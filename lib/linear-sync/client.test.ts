import assert from 'node:assert/strict'
import { test } from 'node:test'
import { linearTeams } from './client'

test('Linear team discovery retains workflow states across pages', async t => {
  const after: (string | null)[] = []
  t.mock.method(globalThis, 'fetch', async (_input: RequestInfo | URL, init: RequestInit) => {
    const { query, variables } = JSON.parse(String(init.body))
    assert.match(query, /teams\(/)
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer fixture')
    after.push(variables.after)
    const first = variables.after === null
    const id = first ? 'a' : 'b'
    return Response.json({ data: { teams: {
      nodes: [{ id, key: id, name: id, states: { nodes: [{ id, name: 'Done', type: 'completed' }] } }],
      pageInfo: { hasNextPage: first, endCursor: first ? 'cursor' : null },
    } } })
  })
  assert.deepEqual(await linearTeams('fixture'), ['a', 'b'].map(id => ({
    id, key: id, name: id, states: [{ id, name: 'Done', type: 'completed' }],
  })))
  assert.deepEqual(after, [null, 'cursor'])
})

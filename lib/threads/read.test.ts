import assert from 'node:assert/strict'
import test from 'node:test'
import { readThreadRootRunId, readThreadRunIds, type ThreadQueryable } from './read'

const ROOT_ID = '11111111-1111-4111-8111-111111111111'
test('invalid run ids never reach storage and unknown anchors cannot invent a thread', async () => {
  let calls = 0
  const db: ThreadQueryable = { async query() { calls++; return { rows: [] } } }
  for (const read of [readThreadRunIds, readThreadRootRunId]) {
    assert.equal(await read(db, 'owner', 'not-a-uuid'), null)
  }
  assert.equal(calls, 0)
  assert.equal(await readThreadRunIds(db, 'owner', ROOT_ID), null)
  assert.equal(await readThreadRootRunId(db, 'owner', ROOT_ID), null)
  assert.equal(calls, 2)
})

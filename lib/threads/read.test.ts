import assert from 'node:assert/strict'
import test from 'node:test'
import { readThreadRootRunId, readThreadRunIds, type ThreadQueryable } from './read'

const ROOT_ID = '11111111-1111-4111-8111-111111111111'
const CHILD_ID = '22222222-2222-4222-8222-222222222222'
const THREAD_ID = '33333333-3333-4333-8333-333333333333'
const WORKSPACE_ID = '44444444-4444-4444-8444-444444444444'
const ISSUE_ID = '55555555-5555-4555-8555-555555555555'

test('readThreadRunIds uses direct indexed thread_id query with issueId parity fence and root-first ordering', async () => {
  const queries: Array<{ text: string; values?: unknown[] }> = []
  const db: ThreadQueryable = {
    async query(text, values) {
      queries.push({ text, values })
      assert.deepEqual(values, [CHILD_ID, 'owner-1'])
      return { rows: [{ ids: [ROOT_ID, CHILD_ID], threadId: THREAD_ID, workspaceId: WORKSPACE_ID, issueId: ISSUE_ID }] }
    },
  }

  const result = await readThreadRunIds(db, 'owner-1', CHILD_ID)
  assert.deepEqual(result, {
    rootRunId: ROOT_ID,
    runIds: [ROOT_ID, CHILD_ID],
    threadId: THREAD_ID,
  })
  assert.equal(queries.length, 1)
  const { text } = queries[0]!
  assert.doesNotMatch(text, /WITH RECURSIVE/i, 'persisted thread_id path must never run a recursive CTE')
  assert.match(text, /WHERE r.thread_id=a.thread_id/)
  assert.match(text, /r."userId"=a."userId" AND r."workspaceId"=a."workspaceId"/)
  assert.match(text, /r."issueId" IS NOT DISTINCT FROM a."issueId"/)
  assert.match(text, /ORDER BY \(r."retryOf" IS NULL AND r."continuesRunId" IS NULL AND \(r."questionContinuation"->>'originRunId'\) IS NULL\) DESC, r."createdAt", r.id/)
})

test('readThreadRunIds normalizes uppercase UUIDs (e.g. iOS Swift UUID().uuidString) across direct and fallback paths', async () => {
  const UPPER_CHILD = 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE'
  const lowerChild = UPPER_CHILD.toLowerCase()
  const db: ThreadQueryable = {
    async query(_text, values) {
      assert.deepEqual(values, [lowerChild, 'owner-1'])
      return { rows: [{ ids: [ROOT_ID, lowerChild], threadId: THREAD_ID, workspaceId: WORKSPACE_ID, issueId: null }] }
    },
  }

  const result = await readThreadRunIds(db, 'owner-1', UPPER_CHILD)
  assert.deepEqual(result, {
    rootRunId: ROOT_ID,
    runIds: [ROOT_ID, lowerChild],
    threadId: THREAD_ID,
  })
})

test('readThreadRunIds falls back cleanly for legacy pre-migration rows with null thread_id and enforces depth guard', async () => {
  const queries: string[] = []
  const db: ThreadQueryable = {
    async query(text) {
      queries.push(text)
      if (queries.length === 1) {
        return { rows: [{ id: CHILD_ID, threadId: null, workspaceId: WORKSPACE_ID, issueId: null }] }
      }
      return {
        rows: [
          { id: ROOT_ID, root: ROOT_ID, depthExceeded: false },
          { id: CHILD_ID, root: ROOT_ID, depthExceeded: false },
        ],
      }
    },
  }

  const root = await readThreadRootRunId(db, 'owner-1', CHILD_ID)
  assert.equal(root, ROOT_ID)
  assert.equal(queries.length, 2)
  assert.match(queries[1]!, /WITH RECURSIVE/i)

  const deepDb: ThreadQueryable = {
    async query(text) {
      if (!text.includes('WITH RECURSIVE')) {
        return { rows: [{ id: CHILD_ID, threadId: null, workspaceId: WORKSPACE_ID, issueId: null }] }
      }
      return { rows: [{ id: CHILD_ID, root: ROOT_ID, depthExceeded: true }] }
    },
  }
  await assert.rejects(() => readThreadRunIds(deepDb, 'owner-1', CHILD_ID), /runChainDepthExceeded/)
})

test('readThreadRunIds fails closed on malformed UUIDs, unowned runs, and missing workspaceId', async () => {
  let called = 0
  const db: ThreadQueryable = {
    async query() {
      called++
      return { rows: [] }
    },
  }
  assert.equal(await readThreadRunIds(db, 'owner-1', 'not-a-uuid'), null)
  assert.equal(called, 0)
  assert.equal(await readThreadRunIds(db, 'owner-1', ROOT_ID), null)
  assert.equal(called, 1)

  const noWorkspaceDb: ThreadQueryable = {
    async query() {
      return { rows: [{ id: ROOT_ID, threadId: THREAD_ID, workspaceId: null, issueId: null }] }
    },
  }
  assert.equal(await readThreadRunIds(noWorkspaceDb, 'owner-1', ROOT_ID), null)
})

import assert from 'node:assert/strict'
import test from 'node:test'
import {
  LEGACY_RUN_CHAIN_HISTORY_SHIM,
  readThreadHistory,
  type ThreadHistoryAttempt,
} from './history-read-contract'

const WORKSPACE_A = 'a0000000-0000-4000-8000-000000000001'
const WORKSPACE_B = 'b0000000-0000-4000-8000-000000000002'
const THREAD_ID = 'c0000000-0000-4000-8000-000000000003'
const RUN_1 = 'c0000000-0000-4000-8000-000000000003'
const RUN_2 = 'd0000000-0000-4000-8000-000000000004'
const RUN_3 = 'e0000000-0000-4000-8000-000000000005'
const OTHER_THREAD = 'f0000000-0000-4000-8000-000000000006'

function makeAttempt(overrides: Partial<ThreadHistoryAttempt> = {}): ThreadHistoryAttempt {
  return {
    runId: RUN_1,
    threadId: THREAD_ID,
    ownerId: 'owner-1',
    workspaceId: WORKSPACE_A,
    attempt: 1,
    status: 'succeeded',
    createdAt: '2026-12-06T10:00:00.000Z',
    ...overrides,
  }
}

test('readThreadHistory reads directly by threadId and never calls legacy Run Chain fallback', async () => {
  let legacyCalls = 0
  let directCalls = 0

  const result = await readThreadHistory(
    { ownerId: 'owner-1', workspaceId: WORKSPACE_A, threadId: THREAD_ID.toUpperCase(), runId: RUN_2 },
    {
      readByThreadId: async ({ threadId }) => {
        directCalls += 1
        assert.equal(threadId, THREAD_ID)
        // Return out of order + duplicate to verify canonical chronological sorting and deduplication.
        return [
          makeAttempt({ runId: RUN_2, attempt: 2, status: 'running', createdAt: '2026-12-06T10:05:00.000Z' }),
          makeAttempt({ runId: RUN_1, attempt: 1, status: 'succeeded', createdAt: '2026-12-06T10:00:00.000Z' }),
          makeAttempt({ runId: RUN_1, attempt: 1, status: 'succeeded', createdAt: '2026-12-06T10:00:00.000Z' }),
        ]
      },
      readLegacyRunChain: async () => {
        legacyCalls += 1
        throw new Error('legacy Run Chain must not be called when threadId is present')
      },
    },
  )

  assert.equal(directCalls, 1)
  assert.equal(legacyCalls, 0)
  assert.ok(result)
  assert.equal(result.threadId, THREAD_ID)
  assert.equal(result.latestRunId, RUN_2)
  assert.equal(result.readStrategy, 'thread_id')
  assert.equal(result.usedLegacyFallback, false)
  assert.equal(result.legacyShim, null)
  assert.equal(result.truncated, false)
  assert.deepEqual(result.attempts.map(item => item.runId), [RUN_1, RUN_2])
})

test('readThreadHistory uses explicit R4-annotated legacy Run Chain fallback only when threadId is absent', async () => {
  const fallbackEvents: Array<{ shimId: string; runId: string; resolvedThreadId: string | null }> = []

  const result = await readThreadHistory(
    { ownerId: 'owner-1', workspaceId: WORKSPACE_A, runId: RUN_2.toUpperCase() },
    {
      readByThreadId: async () => {
        throw new Error('direct threadId reader should not run when threadId is absent')
      },
      readLegacyRunChain: async ({ runId }) => {
        assert.equal(runId, RUN_2)
        return {
          rootRunId: RUN_1,
          attempts: [
            makeAttempt({ runId: RUN_1, threadId: null, attempt: 1, createdAt: '2026-12-06T10:00:00.000Z' }),
            makeAttempt({ runId: RUN_2, threadId: null, attempt: 2, status: 'running', createdAt: '2026-12-06T10:05:00.000Z' }),
          ],
        }
      },
      onLegacyFallback: event => {
        fallbackEvents.push({ shimId: event.shimId, runId: event.runId, resolvedThreadId: event.resolvedThreadId })
      },
    },
  )

  assert.ok(result)
  assert.equal(result.threadId, RUN_1)
  assert.equal(result.latestRunId, RUN_2)
  assert.equal(result.readStrategy, 'legacy_run_chain_fallback')
  assert.equal(result.usedLegacyFallback, true)
  assert.deepEqual(result.legacyShim, LEGACY_RUN_CHAIN_HISTORY_SHIM)
  assert.equal(result.legacyShim?.policyRule, 'R4')
  assert.deepEqual(fallbackEvents, [{
    shimId: LEGACY_RUN_CHAIN_HISTORY_SHIM.id,
    runId: RUN_2,
    resolvedThreadId: RUN_1,
  }])
})

test('readThreadHistory honors forbidLegacyFallback, limit truncation, and fails closed on cross-tenant rows', async () => {
  // 1. forbidLegacyFallback blocks Run Chain fallback when threadId is absent.
  let legacyCalled = false
  const forbidden = await readThreadHistory(
    { ownerId: 'owner-1', runId: RUN_1, forbidLegacyFallback: true },
    {
      readByThreadId: async () => null,
      readLegacyRunChain: async () => {
        legacyCalled = true
        return { rootRunId: RUN_1, attempts: [makeAttempt()] }
      },
    },
  )
  assert.equal(forbidden, null)
  assert.equal(legacyCalled, false)

  // 2. Cross-owner or cross-workspace rows fail closed (null).
  const crossOwner = await readThreadHistory(
    { ownerId: 'owner-1', workspaceId: WORKSPACE_A, threadId: THREAD_ID },
    { readByThreadId: async () => [makeAttempt({ ownerId: 'other-owner' })] },
  )
  assert.equal(crossOwner, null)

  const crossWorkspace = await readThreadHistory(
    { ownerId: 'owner-1', workspaceId: WORKSPACE_A, threadId: THREAD_ID },
    { readByThreadId: async () => [makeAttempt({ workspaceId: WORKSPACE_B })] },
  )
  assert.equal(crossWorkspace, null)

  // 3. Attempt from a different threadId fails closed on direct threadId read.
  const wrongThread = await readThreadHistory(
    { ownerId: 'owner-1', workspaceId: WORKSPACE_A, threadId: THREAD_ID },
    { readByThreadId: async () => [makeAttempt({ threadId: OTHER_THREAD })] },
  )
  assert.equal(wrongThread, null)

  // 4. Limit keeps the newest N attempts and sets truncated=true.
  const bounded = await readThreadHistory(
    { ownerId: 'owner-1', workspaceId: WORKSPACE_A, threadId: THREAD_ID, limit: 2 },
    {
      readByThreadId: async () => [
        makeAttempt({ runId: RUN_1, attempt: 1, createdAt: '2026-12-06T10:00:00.000Z' }),
        makeAttempt({ runId: RUN_2, attempt: 2, createdAt: '2026-12-06T10:05:00.000Z' }),
        makeAttempt({ runId: RUN_3, attempt: 3, createdAt: '2026-12-06T10:10:00.000Z' }),
      ],
    },
  )
  assert.ok(bounded)
  assert.equal(bounded.truncated, true)
  assert.deepEqual(bounded.attempts.map(item => item.runId), [RUN_2, RUN_3])
  assert.equal(bounded.latestRunId, RUN_3)

  // 5. Missing both threadId and runId, or malformed UUID, fails closed.
  assert.equal(await readThreadHistory({ ownerId: 'owner-1' }, { readByThreadId: async () => [] }), null)
  assert.equal(await readThreadHistory({ ownerId: 'owner-1', threadId: 'not-a-uuid' }, { readByThreadId: async () => [] }), null)
})

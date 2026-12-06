import assert from 'node:assert/strict'
import test from 'node:test'
import {
  applyOrderedThreadEvents,
  createThreadStreamEnvelope,
  threadStreamChannelKey,
  threadStreamEventSchema,
} from './stream-event-contract'

const WS_A = 'a0000000-0000-4000-8000-000000000001'
const WS_B = 'b0000000-0000-4000-8000-000000000002'
const THREAD_A = 'c0000000-0000-4000-8000-000000000003'
const THREAD_B = 'd0000000-0000-4000-8000-000000000004'
const MSG_ID = 'e0000000-0000-4000-8000-000000000005'
const ART_ID = 'f0000000-0000-4000-8000-000000000006'
const RUN_ID = '10000000-0000-4000-8000-000000000007'

test('threadStreamChannelKey and createThreadStreamEnvelope key strictly by (workspaceId, threadId, seq)', () => {
  assert.equal(threadStreamChannelKey(WS_A.toUpperCase(), THREAD_A.toUpperCase()), `ws:${WS_A}:thread:${THREAD_A}`)
  assert.throws(() => threadStreamChannelKey('bad-ws', THREAD_A))

  const env = createThreadStreamEnvelope({
    workspaceId: WS_A.toUpperCase(),
    threadId: THREAD_A.toUpperCase(),
    seq: 1,
    emittedAt: new Date('2026-12-06T12:00:00.000Z'),
    payload: { kind: 'status_changed', status: 'working' },
  })
  assert.deepEqual(env, {
    version: 1,
    workspaceId: WS_A,
    threadId: THREAD_A,
    seq: 1,
    emittedAt: '2026-12-06T12:00:00.000Z',
    payload: { kind: 'status_changed', status: 'working' },
  })
})

test('threadStreamEventSchema rejects runId, rootRunId, projectId, and invalid sequence numbers fail-closed', () => {
  const valid = createThreadStreamEnvelope({
    workspaceId: WS_A,
    threadId: THREAD_A,
    seq: 1,
    emittedAt: '2026-12-06T12:00:00.000Z',
    payload: { kind: 'message_delta', messageId: MSG_ID, delta: 'hello' },
  })

  assert.equal(threadStreamEventSchema.safeParse({ ...valid, runId: RUN_ID }).success, false)
  assert.equal(threadStreamEventSchema.safeParse({ ...valid, rootRunId: THREAD_A }).success, false)
  assert.equal(threadStreamEventSchema.safeParse({ ...valid, projectId: WS_A }).success, false)
  assert.equal(threadStreamEventSchema.safeParse({ ...valid, seq: 0 }).success, false)
  assert.equal(threadStreamEventSchema.safeParse({
    ...valid,
    payload: { kind: 'message_delta', messageId: MSG_ID, delta: 'hello', runId: RUN_ID },
  }).success, false)
})

test('applyOrderedThreadEvents enforces monotonic seq, deduplicates stale events, isolates tenants, and detects gaps', () => {
  const e1 = createThreadStreamEnvelope({
    workspaceId: WS_A,
    threadId: THREAD_A,
    seq: 1,
    emittedAt: '2026-12-06T12:00:01.000Z',
    payload: { kind: 'status_changed', status: 'working' },
  })
  const e2 = createThreadStreamEnvelope({
    workspaceId: WS_A,
    threadId: THREAD_A,
    seq: 2,
    emittedAt: '2026-12-06T12:00:02.000Z',
    payload: { kind: 'message_delta', messageId: MSG_ID, delta: 'chunk' },
  })
  const e3 = createThreadStreamEnvelope({
    workspaceId: WS_A,
    threadId: THREAD_A,
    seq: 3,
    emittedAt: '2026-12-06T12:00:03.000Z',
    payload: { kind: 'artifact_published', artifactId: ART_ID, group: 'reports' },
  })
  const e5 = createThreadStreamEnvelope({
    workspaceId: WS_A,
    threadId: THREAD_A,
    seq: 5,
    emittedAt: '2026-12-06T12:00:05.000Z',
    payload: { kind: 'status_changed', status: 'done' },
  })
  const foreignThread = createThreadStreamEnvelope({
    workspaceId: WS_A,
    threadId: THREAD_B,
    seq: 2,
    emittedAt: '2026-12-06T12:00:02.000Z',
    payload: { kind: 'status_changed', status: 'done' },
  })
  const foreignWorkspace = createThreadStreamEnvelope({
    workspaceId: WS_B,
    threadId: THREAD_A,
    seq: 2,
    emittedAt: '2026-12-06T12:00:02.000Z',
    payload: { kind: 'status_changed', status: 'done' },
  })

  // Out-of-order contiguous delivery + stale duplicate + foreign thread/workspace + gap at seq 4
  const applied = applyOrderedThreadEvents(
    { workspaceId: WS_A, threadId: THREAD_A, lastSeq: 1 },
    [e3, e1, e2, e2, foreignThread, foreignWorkspace, e5],
  )

  assert.equal(applied.threadId, THREAD_A)
  assert.deepEqual(applied.accepted.map(item => item.seq), [2, 3])
  assert.equal(applied.droppedStale, 2)
  assert.equal(applied.droppedForeign, 2)
  assert.equal(applied.nextSeq, 3)
  assert.equal(applied.gapDetected, true)
  assert.equal(applied.expectedSeq, 4)
})

import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  MAX_QUEUED_TURNS,
  TURN_CONCURRENCY_MODES,
  TURN_CONCURRENCY_SEMANTICS,
  evaluateTurnConcurrencyRequest,
  getTurnConcurrencySemantics,
  isTurnConcurrencyMode,
  type ConcurrentThreadSnapshot,
} from './turn-concurrency-contract'

const WORKSPACE_ID = 'ws-1'

function makeThread(overrides: Partial<ConcurrentThreadSnapshot> = {}): ConcurrentThreadSnapshot {
  return {
    id: 'thread-1',
    workspaceId: WORKSPACE_ID,
    environmentId: 'env-1',
    lifecycleState: 'active',
    activity: 'running',
    pendingClientMessageIds: [],
    ...overrides,
  }
}

test('turn concurrency semantics separate steer, queue, and interrupt from sibling Fork (#4073)', () => {
  assert.deepEqual([...TURN_CONCURRENCY_MODES], ['steer', 'queue', 'interrupt'])

  for (const mode of TURN_CONCURRENCY_MODES) {
    const semantics = TURN_CONCURRENCY_SEMANTICS[mode]
    assert.equal(semantics.preservesThreadIdentity, true)
    assert.equal(semantics.createsSiblingThread, false)
    assert.equal(semantics.displacesOtherThreads, false)
    assert.equal(semantics.requiresPermissionApproval, false)
  }

  assert.equal(TURN_CONCURRENCY_SEMANTICS.steer.stopsCurrentTurn, false)
  assert.equal(TURN_CONCURRENCY_SEMANTICS.steer.deliversMidTurn, true)
  assert.equal(TURN_CONCURRENCY_SEMANTICS.queue.stopsCurrentTurn, false)
  assert.equal(TURN_CONCURRENCY_SEMANTICS.queue.enqueuesAfterCurrent, true)
  assert.equal(TURN_CONCURRENCY_SEMANTICS.interrupt.stopsCurrentTurn, true)

  assert.equal(isTurnConcurrencyMode('steer'), true)
  assert.equal(isTurnConcurrencyMode('fork'), false)
  assert.equal(getTurnConcurrencySemantics('fork'), null)
  assert.equal(getTurnConcurrencySemantics('queue')?.enqueuesAfterCurrent, true)
})

test('evaluateTurnConcurrencyRequest handles steer, queue, and interrupt while preserving immutable Environment', () => {
  const steer = evaluateTurnConcurrencyRequest({
    mode: 'steer',
    workspaceId: WORKSPACE_ID,
    actorId: 'user-1',
    thread: makeThread({ activity: 'running', environmentId: 'env-1' }),
    messageText: 'Focus on the auth handler first',
    requestedEnvironmentId: 'env-1',
  })
  assert.deepEqual(steer, {
    ok: true,
    mode: 'steer',
    threadId: 'thread-1',
    workspaceId: WORKSPACE_ID,
    environmentId: 'env-1',
    stopsCurrentTurn: false,
    deliversMidTurn: true,
    enqueuesAfterCurrent: false,
    queuePosition: null,
    clearsPendingQueue: false,
    preservesThreadIdentity: true,
    createsSiblingThread: false,
    displacesOtherThreads: false,
    requiresPermissionApproval: false,
  })

  const queued = evaluateTurnConcurrencyRequest({
    mode: 'queue',
    workspaceId: WORKSPACE_ID,
    actorId: 'user-1',
    thread: makeThread({ activity: 'queued', environmentId: null, pendingClientMessageIds: ['msg-1'] }),
    messageText: 'Then run the summary report',
    clientMessageId: 'msg-2',
    requestedEnvironmentId: null,
  })
  assert.equal(queued.ok, true)
  if (queued.ok) {
    assert.equal(queued.environmentId, null)
    assert.equal(queued.queuePosition, 2)
    assert.equal(queued.stopsCurrentTurn, false)
    assert.equal(queued.enqueuesAfterCurrent, true)
  }

  const interrupted = evaluateTurnConcurrencyRequest({
    mode: 'interrupt',
    workspaceId: WORKSPACE_ID,
    actorId: 'user-1',
    thread: makeThread({ activity: 'waiting_input', pendingClientMessageIds: ['msg-1'] }),
    messageText: 'Stop and switch to the simpler fix',
  })
  assert.equal(interrupted.ok, true)
  if (interrupted.ok) {
    assert.equal(interrupted.stopsCurrentTurn, true)
    assert.equal(interrupted.clearsPendingQueue, true)
    assert.equal(interrupted.createsSiblingThread, false)
  }
})

test('evaluateTurnConcurrencyRequest rejects environment mutation, archived/deleted threads, inactive states, duplicates, and overflow', () => {
  assert.deepEqual(
    evaluateTurnConcurrencyRequest({
      mode: 'steer',
      workspaceId: WORKSPACE_ID,
      actorId: 'user-1',
      thread: makeThread({ environmentId: 'env-1' }),
      messageText: 'Change env mid-run',
      requestedEnvironmentId: 'env-2',
    }),
    { ok: false, code: 'turn_environment_immutable' },
  )

  assert.deepEqual(
    evaluateTurnConcurrencyRequest({
      mode: 'steer',
      workspaceId: WORKSPACE_ID,
      actorId: 'user-1',
      thread: makeThread({ activity: 'queued' }),
      messageText: 'Steer before run starts',
    }),
    { ok: false, code: 'turn_thread_not_steerable' },
  )

  assert.deepEqual(
    evaluateTurnConcurrencyRequest({
      mode: 'queue',
      workspaceId: WORKSPACE_ID,
      actorId: 'user-1',
      thread: makeThread({ activity: 'idle' }),
      messageText: 'Queue when idle',
    }),
    { ok: false, code: 'turn_thread_not_active' },
  )

  assert.deepEqual(
    evaluateTurnConcurrencyRequest({
      mode: 'interrupt',
      workspaceId: WORKSPACE_ID,
      actorId: 'user-1',
      thread: makeThread({ activity: 'completed' }),
      messageText: 'Interrupt finished turn',
    }),
    { ok: false, code: 'turn_thread_not_active' },
  )

  assert.deepEqual(
    evaluateTurnConcurrencyRequest({
      mode: 'queue',
      workspaceId: WORKSPACE_ID,
      actorId: 'user-1',
      thread: makeThread({ pendingClientMessageIds: ['msg-dup'] }),
      messageText: 'Duplicate follow-up',
      clientMessageId: 'msg-dup',
    }),
    { ok: false, code: 'turn_duplicate_client_message' },
  )

  assert.deepEqual(
    evaluateTurnConcurrencyRequest({
      mode: 'queue',
      workspaceId: WORKSPACE_ID,
      actorId: 'user-1',
      thread: makeThread({ pendingClientMessageIds: Array.from({ length: MAX_QUEUED_TURNS }, (_, i) => `m-${i}`) }),
      messageText: 'Overflow follow-up',
    }),
    { ok: false, code: 'turn_queue_full' },
  )

  assert.deepEqual(
    evaluateTurnConcurrencyRequest({
      mode: 'steer',
      workspaceId: WORKSPACE_ID,
      actorId: 'user-1',
      thread: makeThread({ lifecycleState: 'archived' }),
      messageText: 'Write to archived',
    }),
    { ok: false, code: 'turn_thread_archived' },
  )

  assert.deepEqual(
    evaluateTurnConcurrencyRequest({
      mode: 'interrupt',
      workspaceId: WORKSPACE_ID,
      actorId: 'user-1',
      thread: makeThread({ workspaceId: 'ws-other' }),
      messageText: 'Cross-workspace interrupt',
    }),
    { ok: false, code: 'turn_cross_workspace_forbidden' },
  )

  assert.deepEqual(
    evaluateTurnConcurrencyRequest({
      mode: 'steer',
      workspaceId: WORKSPACE_ID,
      actorId: 'user-1',
      thread: makeThread(),
      messageText: '   ',
    }),
    { ok: false, code: 'turn_message_empty' },
  )
})

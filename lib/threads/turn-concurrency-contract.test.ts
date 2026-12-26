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
  const fullQueue = Array.from({ length: MAX_QUEUED_TURNS }, (_, i) => `m-${i}`)
  const cases: ReadonlyArray<readonly [Partial<Parameters<typeof evaluateTurnConcurrencyRequest>[0]>, string]> = [
    [{ mode: 'steer', thread: makeThread({ environmentId: 'env-1' }), requestedEnvironmentId: 'env-2' }, 'turn_environment_immutable'],
    [{ mode: 'steer', thread: makeThread({ activity: 'queued' }) }, 'turn_thread_not_steerable'],
    [{ mode: 'queue', thread: makeThread({ activity: 'idle' }) }, 'turn_thread_not_active'],
    [{ mode: 'interrupt', thread: makeThread({ activity: 'completed' }) }, 'turn_thread_not_active'],
    [{ mode: 'queue', thread: makeThread({ pendingClientMessageIds: ['msg-dup'] }), clientMessageId: 'msg-dup' }, 'turn_duplicate_client_message'],
    [{ mode: 'queue', thread: makeThread({ pendingClientMessageIds: fullQueue }) }, 'turn_queue_full'],
    [{ mode: 'steer', thread: makeThread({ lifecycleState: 'archived' }) }, 'turn_thread_archived'],
    [{ mode: 'interrupt', thread: makeThread({ workspaceId: 'ws-other' }) }, 'turn_cross_workspace_forbidden'],
    [{ mode: 'steer', messageText: '   ' }, 'turn_message_empty'],
  ]

  for (const [overrides, code] of cases) {
    assert.deepEqual(
      evaluateTurnConcurrencyRequest({
        mode: 'steer',
        workspaceId: WORKSPACE_ID,
        actorId: 'user-1',
        thread: makeThread(),
        messageText: 'Valid message',
        ...overrides,
      }),
      { ok: false, code },
    )
  }
})

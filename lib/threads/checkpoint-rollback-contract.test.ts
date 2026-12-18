import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  evaluateThreadCheckpointRedo,
  evaluateThreadCheckpointRollback,
  type CheckpointActor,
  type RollbackThreadSnapshot,
  type ThreadCheckpointRecord,
} from './checkpoint-rollback-contract'

const WORKSPACE_ID = 'ws-1'

function makeActor(overrides: Partial<CheckpointActor> = {}): CheckpointActor {
  return { userId: 'user-owner', workspaceId: WORKSPACE_ID, isWorkspaceAdmin: false, ...overrides }
}

function makeThread(overrides: Partial<RollbackThreadSnapshot> = {}): RollbackThreadSnapshot {
  return {
    id: 'thread-1',
    workspaceId: WORKSPACE_ID,
    ownerId: 'user-owner',
    environmentId: 'env-1',
    taskId: 'task-1',
    lifecycleState: 'active',
    activity: 'running',
    currentHeadTurnSeq: 5,
    activeCheckpointId: 'cp-5',
    ...overrides,
  }
}

function makeCheckpoint(overrides: Partial<ThreadCheckpointRecord> = {}): ThreadCheckpointRecord {
  return {
    checkpointId: 'cp-2',
    threadId: 'thread-1',
    workspaceId: WORKSPACE_ID,
    environmentId: 'env-1',
    turnSeq: 2,
    createdAtMs: 1000,
    kind: 'turn',
    ...overrides,
  }
}

test('evaluateThreadCheckpointRollback restores earlier checkpoint in-place and captures redo snapshot (#4073)', () => {
  const rollback = evaluateThreadCheckpointRollback({
    actor: makeActor(),
    thread: makeThread({ activity: 'running', currentHeadTurnSeq: 5 }),
    targetCheckpoint: makeCheckpoint({ checkpointId: 'cp-2', turnSeq: 2 }),
    redoCheckpointId: 'cp-redo-5',
    nowMs: 9000,
    requestedEnvironmentId: 'env-1',
  })

  assert.deepEqual(rollback, {
    ok: true,
    action: 'rollback',
    threadId: 'thread-1',
    workspaceId: WORKSPACE_ID,
    environmentId: 'env-1',
    restoredCheckpointId: 'cp-2',
    restoredTurnSeq: 2,
    stopActiveExecution: true,
    redoCheckpoint: {
      checkpointId: 'cp-redo-5',
      threadId: 'thread-1',
      workspaceId: WORKSPACE_ID,
      environmentId: 'env-1',
      turnSeq: 5,
      createdAtMs: 9000,
      kind: 'pre_rollback_redo',
    },
    preservesThreadIdentity: true,
    createsNewThread: false,
    mutatesLinkedTask: false,
    exposesRunId: false,
  })

  if (!rollback.ok) return

  const redo = evaluateThreadCheckpointRedo({
    actor: makeActor({ userId: 'user-admin', isWorkspaceAdmin: true }),
    thread: makeThread({ activity: 'idle', currentHeadTurnSeq: 2, activeCheckpointId: 'cp-2' }),
    redoCheckpoint: rollback.redoCheckpoint,
    requestedEnvironmentId: 'env-1',
  })
  assert.deepEqual(redo, {
    ok: true,
    action: 'redo',
    threadId: 'thread-1',
    workspaceId: WORKSPACE_ID,
    environmentId: 'env-1',
    restoredCheckpointId: 'cp-redo-5',
    restoredTurnSeq: 5,
    stopActiveExecution: false,
    preservesThreadIdentity: true,
    createsNewThread: false,
    mutatesLinkedTask: false,
    exposesRunId: false,
  })
})

test('evaluateThreadCheckpointRollback fails closed on environment drift, discarding redo, task cascade, new thread, and unauthorized access', () => {
  const cases: ReadonlyArray<readonly [Partial<Parameters<typeof evaluateThreadCheckpointRollback>[0]>, string]> = [
    [{ requestedEnvironmentId: 'env-2' }, 'rollback_environment_mismatch'],
    [{ targetCheckpoint: makeCheckpoint({ environmentId: 'env-2' }) }, 'rollback_environment_mismatch'],
    [{ targetCheckpoint: makeCheckpoint({ threadId: 'thread-other' }) }, 'rollback_checkpoint_mismatch'],
    [{ targetCheckpoint: makeCheckpoint({ turnSeq: 5 }) }, 'rollback_target_not_earlier'],
    [{ discardPreRollbackSnapshot: true }, 'rollback_redo_snapshot_required'],
    [{ cascadeToTask: true }, 'rollback_task_cascade_forbidden'],
    [{ createNewThread: true }, 'rollback_new_thread_forbidden'],
    [{ exposeRunId: true }, 'rollback_run_id_exposure_forbidden'],
    [{ actor: makeActor({ userId: 'stranger' }) }, 'rollback_permission_denied'],
    [{ actor: makeActor({ workspaceId: 'ws-other' }) }, 'rollback_cross_workspace_forbidden'],
    [{ thread: makeThread({ lifecycleState: 'archived' }) }, 'rollback_thread_archived'],
    [{ redoCheckpointId: '' }, 'rollback_redo_id_required'],
  ]

  for (const [overrides, code] of cases) {
    assert.deepEqual(
      evaluateThreadCheckpointRollback({
        actor: makeActor(),
        thread: makeThread(),
        targetCheckpoint: makeCheckpoint(),
        redoCheckpointId: 'cp-redo-5',
        nowMs: 9000,
        ...overrides,
      }),
      { ok: false, code },
    )
  }
})

test('evaluateThreadCheckpointRedo rejects non-redo checkpoints, stale turnSeq, and environment mismatch', () => {
  const cases: ReadonlyArray<readonly [Partial<Parameters<typeof evaluateThreadCheckpointRedo>[0]>, string]> = [
    [{ redoCheckpoint: makeCheckpoint({ kind: 'turn', turnSeq: 8 }) }, 'redo_checkpoint_not_redo_kind'],
    [{ redoCheckpoint: makeCheckpoint({ kind: 'pre_rollback_redo', turnSeq: 2 }) }, 'redo_target_not_forward'],
    [{ requestedEnvironmentId: 'env-other' }, 'redo_environment_mismatch'],
    [{ createNewThread: true }, 'redo_new_thread_forbidden'],
  ]

  for (const [overrides, code] of cases) {
    assert.deepEqual(
      evaluateThreadCheckpointRedo({
        actor: makeActor(),
        thread: makeThread({ currentHeadTurnSeq: 2, activeCheckpointId: 'cp-2' }),
        redoCheckpoint: makeCheckpoint({ checkpointId: 'cp-redo-5', kind: 'pre_rollback_redo', turnSeq: 5 }),
        ...overrides,
      }),
      { ok: false, code },
    )
  }
})

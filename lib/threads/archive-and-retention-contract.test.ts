import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  THREAD_LIFECYCLE_STATES,
  evaluateArchiveThreadRequest,
  evaluateThreadRetentionPolicy,
  evaluateUnarchiveThreadRequest,
  isThreadLifecycleState,
  requiresSafeStopOnArchive,
  type ArchivableThreadSnapshot,
  type ArchiveActor,
} from './archive-and-retention-contract'

const WORKSPACE_ID = 'ws-1'

function makeActor(overrides: Partial<ArchiveActor> = {}): ArchiveActor {
  return {
    userId: 'user-owner',
    workspaceId: WORKSPACE_ID,
    isWorkspaceAdmin: false,
    ...overrides,
  }
}

function makeThread(overrides: Partial<ArchivableThreadSnapshot> = {}): ArchivableThreadSnapshot {
  return {
    id: 'thread-1',
    workspaceId: WORKSPACE_ID,
    ownerId: 'user-owner',
    environmentId: 'env-1',
    taskId: 'task-1',
    kind: 'work_thread',
    lifecycleState: 'active',
    activity: 'running',
    artifactCount: 3,
    ...overrides,
  }
}

test('lifecycle states and active execution safe-stop helper (#4073)', () => {
  assert.deepEqual([...THREAD_LIFECYCLE_STATES], ['active', 'archived', 'deleted'])
  assert.equal(isThreadLifecycleState('archived'), true)
  assert.equal(isThreadLifecycleState('purged'), false)

  for (const active of ['queued', 'running', 'waiting_input', 'paused'] as const) {
    assert.equal(requiresSafeStopOnArchive(active), true)
  }
  for (const settled of ['idle', 'completed', 'failed', 'stopped'] as const) {
    assert.equal(requiresSafeStopOnArchive(settled), false)
  }
})

test('evaluateArchiveThreadRequest safely stops running Thread, preserves history/Artifacts, and leaves linked Task untouched', () => {
  const decision = evaluateArchiveThreadRequest({
    actor: makeActor(),
    thread: makeThread({ activity: 'running', artifactCount: 4 }),
  })
  assert.deepEqual(decision, {
    ok: true,
    action: 'archive',
    threadId: 'thread-1',
    workspaceId: WORKSPACE_ID,
    nextLifecycleState: 'archived',
    stopActiveExecution: true,
    preservesHistory: true,
    preservesArtifacts: true,
    preservedArtifactCount: 4,
    readOnlyWhileArchived: true,
    mutatesLinkedTask: false,
    linkedTaskId: 'task-1',
  })

  const settledByAdmin = evaluateArchiveThreadRequest({
    actor: makeActor({ userId: 'user-admin', isWorkspaceAdmin: true }),
    thread: makeThread({ activity: 'completed', taskId: null, kind: 'group_chat' }),
  })
  assert.equal(settledByAdmin.ok, true)
  if (settledByAdmin.ok) {
    assert.equal(settledByAdmin.stopActiveExecution, false)
    assert.equal(settledByAdmin.linkedTaskId, null)
  }
})

test('evaluateArchiveThreadRequest rejects bot_home, task cascade, artifact/history deletion, cross-tenant, and unauthorized actors', () => {
  assert.deepEqual(
    evaluateArchiveThreadRequest({ actor: makeActor(), thread: makeThread({ kind: 'bot_home' }) }),
    { ok: false, code: 'archive_bot_home_forbidden' },
  )
  assert.deepEqual(
    evaluateArchiveThreadRequest({ actor: makeActor(), thread: makeThread(), cascadeToTask: true }),
    { ok: false, code: 'archive_task_cascade_forbidden' },
  )
  assert.deepEqual(
    evaluateArchiveThreadRequest({ actor: makeActor(), thread: makeThread(), deleteArtifacts: true }),
    { ok: false, code: 'archive_artifact_deletion_forbidden' },
  )
  assert.deepEqual(
    evaluateArchiveThreadRequest({ actor: makeActor(), thread: makeThread(), purgeHistory: true }),
    { ok: false, code: 'archive_history_purge_forbidden' },
  )
  assert.deepEqual(
    evaluateArchiveThreadRequest({ actor: makeActor({ workspaceId: 'ws-other' }), thread: makeThread() }),
    { ok: false, code: 'archive_cross_workspace_forbidden' },
  )
  assert.deepEqual(
    evaluateArchiveThreadRequest({ actor: makeActor({ userId: 'user-other' }), thread: makeThread() }),
    { ok: false, code: 'archive_permission_denied' },
  )
  assert.deepEqual(
    evaluateArchiveThreadRequest({ actor: makeActor(), thread: makeThread({ lifecycleState: 'archived' }) }),
    { ok: false, code: 'archive_already_archived' },
  )
  assert.deepEqual(
    evaluateArchiveThreadRequest({ actor: makeActor(), thread: makeThread({ lifecycleState: 'deleted' }) }),
    { ok: false, code: 'archive_thread_deleted' },
  )
})

test('evaluateUnarchiveThreadRequest restores Thread with immutable Environment and never auto-resumes execution', () => {
  const restored = evaluateUnarchiveThreadRequest({
    actor: makeActor(),
    thread: makeThread({ lifecycleState: 'archived', activity: 'stopped', environmentId: 'env-1' }),
    requestedEnvironmentId: 'env-1',
  })
  assert.deepEqual(restored, {
    ok: true,
    action: 'unarchive',
    threadId: 'thread-1',
    workspaceId: WORKSPACE_ID,
    nextLifecycleState: 'active',
    environmentId: 'env-1',
    preservesHistory: true,
    preservesArtifacts: true,
    autoResumesExecution: false,
    mutatesLinkedTask: false,
    linkedTaskId: 'task-1',
  })

  assert.deepEqual(
    evaluateUnarchiveThreadRequest({
      actor: makeActor(),
      thread: makeThread({ lifecycleState: 'archived', environmentId: 'env-1' }),
      requestedEnvironmentId: 'env-2',
    }),
    { ok: false, code: 'unarchive_environment_mismatch' },
  )
  assert.deepEqual(
    evaluateUnarchiveThreadRequest({
      actor: makeActor(),
      thread: makeThread({ lifecycleState: 'archived' }),
      autoResumeExecution: true,
    }),
    { ok: false, code: 'unarchive_auto_resume_forbidden' },
  )
  assert.deepEqual(
    evaluateUnarchiveThreadRequest({
      actor: makeActor(),
      thread: makeThread({ lifecycleState: 'active' }),
    }),
    { ok: false, code: 'unarchive_not_archived' },
  )
})

test('evaluateThreadRetentionPolicy enforces read-only history/Artifacts and non-destructive fork on archived Threads', () => {
  assert.deepEqual(
    evaluateThreadRetentionPolicy({ id: 'thread-1', lifecycleState: 'archived' }),
    {
      threadId: 'thread-1',
      lifecycleState: 'archived',
      canReadHistory: true,
      canReadArtifacts: true,
      canPostMessage: false,
      canEditSettings: false,
      canForkFromThread: true,
      historyRetention: 'preserved',
      artifactRetention: 'preserved',
      linkedTaskImpact: 'none',
    },
  )

  assert.deepEqual(
    evaluateThreadRetentionPolicy({ id: 'thread-1', lifecycleState: 'active' }),
    {
      threadId: 'thread-1',
      lifecycleState: 'active',
      canReadHistory: true,
      canReadArtifacts: true,
      canPostMessage: true,
      canEditSettings: true,
      canForkFromThread: true,
      historyRetention: 'preserved',
      artifactRetention: 'preserved',
      linkedTaskImpact: 'none',
    },
  )

  assert.deepEqual(
    evaluateThreadRetentionPolicy({ id: 'thread-1', lifecycleState: 'deleted' }),
    {
      threadId: 'thread-1',
      lifecycleState: 'deleted',
      canReadHistory: false,
      canReadArtifacts: false,
      canPostMessage: false,
      canEditSettings: false,
      canForkFromThread: false,
      historyRetention: 'tombstoned',
      artifactRetention: 'tombstoned',
      linkedTaskImpact: 'none',
    },
  )
})

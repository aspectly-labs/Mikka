import assert from 'node:assert/strict'
import test from 'node:test'
import {
  bypassesTaskSingleThreadGuard,
  DEFAULT_MAX_SUBAGENT_NESTING_DEPTH,
  getThreadRelationPolicy,
  isTerminalSubagentState,
  normalizeSubagentState,
  projectSubagentToUserWorkStatus,
  SUBAGENT_LIFECYCLE_STATES,
  SUBAGENT_RUNTIME_KINDS,
  THREAD_RELATION_KINDS,
  validateSubagentSpawn,
  validateThreadRelationAction,
} from './subagent-contract'

test('5-relation taxonomy cleanly separates subagent, crew, fork, side_chat, and replace', () => {
  assert.deepEqual([...THREAD_RELATION_KINDS], ['subagent', 'crew', 'fork', 'side_chat', 'replace'])

  const subagent = getThreadRelationPolicy('subagent')
  assert.equal(subagent.keepsParentRunning, true)
  assert.equal(subagent.stopsParentThread, false)
  assert.equal(subagent.createsTopLevelThread, false)
  assert.equal(subagent.ownershipScope, 'parent_thread_nested')
  assert.equal(subagent.inheritsParentEnvironment, true)
  assert.equal(bypassesTaskSingleThreadGuard('subagent'), true)

  for (const kind of ['crew', 'fork', 'side_chat'] as const) {
    const policy = getThreadRelationPolicy(kind)
    assert.equal(policy.keepsParentRunning, true)
    assert.equal(policy.stopsParentThread, false)
    assert.equal(policy.createsTopLevelThread, true)
    assert.equal(policy.ownershipScope, 'standalone_thread')
    assert.equal(bypassesTaskSingleThreadGuard(kind), true)
  }

  const replace = getThreadRelationPolicy('replace')
  assert.equal(replace.keepsParentRunning, false)
  assert.equal(replace.stopsParentThread, true)
  assert.equal(replace.createsTopLevelThread, true)
  assert.equal(replace.requiresExplicitReplaceIntent, true)
  assert.equal(bypassesTaskSingleThreadGuard('replace'), false)
})

test('validateThreadRelationAction accepts valid non-destructive relations and explicit replace', () => {
  const fork = validateThreadRelationAction({
    kind: 'fork',
    parentThreadId: 'thread-parent',
    childId: 'thread-fork-1',
    workspaceId: 'ws-1',
    environmentId: 'env-1',
    parentEnvironmentId: 'env-1',
  })
  assert.equal(fork.ok, true)
  if (fork.ok) {
    assert.equal(fork.normalized.keepsParentRunning, true)
    assert.equal(fork.normalized.stopsParentThread, false)
    assert.equal(fork.normalized.createsTopLevelThread, true)
  }

  const crew = validateThreadRelationAction({
    kind: 'crew',
    workspaceId: 'ws-1',
    environmentId: 'env-2',
  })
  assert.equal(crew.ok, true)
  if (crew.ok) {
    assert.equal(crew.normalized.parentThreadId, null)
    assert.equal(crew.normalized.createsTopLevelThread, true)
  }

  const replace = validateThreadRelationAction({
    kind: 'replace',
    parentThreadId: 'thread-old',
    childId: 'thread-new',
    workspaceId: 'ws-1',
    environmentId: 'env-2',
    parentEnvironmentId: 'env-1',
    explicitReplaceIntent: true,
    stopsParentThread: true,
  })
  assert.equal(replace.ok, true)
  if (replace.ok) {
    assert.equal(replace.normalized.stopsParentThread, true)
    assert.equal(replace.normalized.keepsParentRunning, false)
  }
})

test('validateThreadRelationAction fails closed on invalid or forbidden relation mutations', () => {
  const missingParent = validateThreadRelationAction({
    kind: 'fork',
    workspaceId: 'ws-1',
    environmentId: 'env-1',
  })
  assert.equal(missingParent.ok, false)
  if (!missingParent.ok) assert.equal(missingParent.code, 'parent_thread_required')

  const selfParent = validateThreadRelationAction({
    kind: 'side_chat',
    parentThreadId: 'thread-1',
    childId: 'thread-1',
    workspaceId: 'ws-1',
    environmentId: 'env-1',
  })
  assert.equal(selfParent.ok, false)
  if (!selfParent.ok) assert.equal(selfParent.code, 'self_parent_forbidden')

  const forkStoppingParent = validateThreadRelationAction({
    kind: 'fork',
    parentThreadId: 'thread-1',
    workspaceId: 'ws-1',
    environmentId: 'env-1',
    stopsParentThread: true,
  })
  assert.equal(forkStoppingParent.ok, false)
  if (!forkStoppingParent.ok) assert.equal(forkStoppingParent.code, 'parent_stop_forbidden')

  const replaceWithoutIntent = validateThreadRelationAction({
    kind: 'replace',
    parentThreadId: 'thread-1',
    workspaceId: 'ws-1',
    environmentId: 'env-1',
  })
  assert.equal(replaceWithoutIntent.ok, false)
  if (!replaceWithoutIntent.ok) assert.equal(replaceWithoutIntent.code, 'replace_intent_required')

  const replaceWithoutStop = validateThreadRelationAction({
    kind: 'replace',
    parentThreadId: 'thread-1',
    workspaceId: 'ws-1',
    environmentId: 'env-1',
    explicitReplaceIntent: true,
    stopsParentThread: false,
  })
  assert.equal(replaceWithoutStop.ok, false)
  if (!replaceWithoutStop.ok) assert.equal(replaceWithoutStop.code, 'replace_must_stop_parent')

  const crossEnvFork = validateThreadRelationAction({
    kind: 'fork',
    parentThreadId: 'thread-1',
    workspaceId: 'ws-1',
    environmentId: 'env-other',
    parentEnvironmentId: 'env-original',
  })
  assert.equal(crossEnvFork.ok, false)
  if (!crossEnvFork.ok) assert.equal(crossEnvFork.code, 'environment_mismatch')

  const badSchema = validateThreadRelationAction({ kind: 'unknown' })
  assert.equal(badSchema.ok, false)
  if (!badSchema.ok) assert.equal(badSchema.code, 'invalid_input')
})

test('validateSubagentSpawn projects all execution runtimes into one parent-owned nested contract', () => {
  for (const runtimeKind of SUBAGENT_RUNTIME_KINDS) {
    const result = validateSubagentSpawn({
      subagentId: `sub-${runtimeKind}`,
      parentThreadId: 'thread-root-1',
      parentRunId: 'run-1',
      workspaceId: 'ws-1',
      environmentId: 'env-1',
      parentEnvironmentId: 'env-1',
      runtimeKind,
      taskSummary: `Run focused verification via ${runtimeKind}`,
    })
    assert.equal(result.ok, true)
    if (result.ok) {
      assert.equal(result.descriptor.parentThreadId, 'thread-root-1')
      assert.equal(result.descriptor.createsTopLevelThread, false)
      assert.equal(result.descriptor.keepsParentRunning, true)
      assert.equal(result.descriptor.stopsParentThread, false)
      assert.equal(result.descriptor.ownershipScope, 'parent_thread_nested')
      assert.equal(result.descriptor.nestingDepth, 1)
      assert.equal(result.descriptor.delegatedBy, 'agent')
    }
  }
})

test('validateSubagentSpawn rejects top-level thread promotion, parent stop, env drift, cycles, and excessive nesting', () => {
  const base = {
    subagentId: 'sub-2',
    parentThreadId: 'thread-1',
    workspaceId: 'ws-1',
    environmentId: 'env-1',
    parentEnvironmentId: 'env-1',
    runtimeKind: 'codex' as const,
    taskSummary: 'Inspect diff',
  }

  const topLevel = validateSubagentSpawn({ ...base, createsTopLevelThread: true })
  assert.equal(topLevel.ok, false)
  if (!topLevel.ok) assert.equal(topLevel.code, 'subagent_top_level_thread_forbidden')

  const stopParent = validateSubagentSpawn({ ...base, stopsParentThread: true })
  assert.equal(stopParent.ok, false)
  if (!stopParent.ok) assert.equal(stopParent.code, 'parent_stop_forbidden')

  const envDrift = validateSubagentSpawn({ ...base, environmentId: 'env-2' })
  assert.equal(envDrift.ok, false)
  if (!envDrift.ok) assert.equal(envDrift.code, 'environment_mismatch')

  const cycleSelf = validateSubagentSpawn({ ...base, ancestorSubagentIds: ['sub-1', 'sub-2'] })
  assert.equal(cycleSelf.ok, false)
  if (!cycleSelf.ok) assert.equal(cycleSelf.code, 'subagent_cycle_detected')

  const cycleDuplicate = validateSubagentSpawn({ ...base, ancestorSubagentIds: ['sub-1', 'sub-1'] })
  assert.equal(cycleDuplicate.ok, false)
  if (!cycleDuplicate.ok) assert.equal(cycleDuplicate.code, 'subagent_cycle_detected')

  const tooDeep = validateSubagentSpawn({
    ...base,
    ancestorSubagentIds: Array.from({ length: DEFAULT_MAX_SUBAGENT_NESTING_DEPTH }, (_, i) => `anc-${i}`),
  })
  assert.equal(tooDeep.ok, false)
  if (!tooDeep.ok) assert.equal(tooDeep.code, 'subagent_nesting_depth_exceeded')
})

test('normalizeSubagentState and projectSubagentToUserWorkStatus normalize runtime states fail-closed', () => {
  assert.equal(normalizeSubagentState('pending'), 'queued')
  assert.equal(normalizeSubagentState('IN_PROGRESS'), 'running')
  assert.equal(normalizeSubagentState('waiting_input'), 'needs_you')
  assert.equal(normalizeSubagentState('succeeded'), 'done')
  assert.equal(normalizeSubagentState('timed_out'), 'failed')
  assert.equal(normalizeSubagentState('cancelled'), 'stopped')
  assert.equal(normalizeSubagentState('not_a_real_state'), null)
  assert.equal(normalizeSubagentState(''), null)
  assert.equal(normalizeSubagentState(null), null)

  const expectedStatusMap = {
    queued: 'waiting',
    running: 'working',
    needs_you: 'needs_you',
    done: 'done',
    failed: 'blocked',
    stopped: 'done',
  } as const

  for (const state of SUBAGENT_LIFECYCLE_STATES) {
    assert.equal(projectSubagentToUserWorkStatus(state), expectedStatusMap[state])
    assert.equal(isTerminalSubagentState(state), state === 'done' || state === 'failed' || state === 'stopped')
  }
})

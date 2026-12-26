import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  PRESERVED_INSTRUCTION_LAYERS,
  planThreadContextCompaction,
  type CompactableThreadSnapshot,
  type CompactableThreadTurn,
} from './context-compaction-contract'

const WORKSPACE_ID = 'ws-1'

function makeThread(overrides: Partial<CompactableThreadSnapshot> = {}): CompactableThreadSnapshot {
  return {
    id: 'thread-1',
    workspaceId: WORKSPACE_ID,
    environmentId: 'env-1',
    lifecycleState: 'active',
    activeInstructionLayers: ['thread', 'workspace', 'bot', 'environment'],
    previousCheckpointVersion: 2,
    ...overrides,
  }
}

function makeTurns(count: number, tokenCount = 1000, pinnedIndexes: number[] = []): CompactableThreadTurn[] {
  const pinnedSet = new Set(pinnedIndexes)
  return Array.from({ length: count }, (_, index) => ({
    turnId: `turn-${index + 1}`,
    role: index % 2 === 0 ? 'user' : 'assistant',
    tokenCount,
    pinned: pinnedSet.has(index),
  }))
}

test('planThreadContextCompaction compacts older unpinned turns in-place while preserving threadId, environmentId, and 4 instruction layers (#4073)', () => {
  const result = planThreadContextCompaction({
    workspaceId: WORKSPACE_ID,
    thread: makeThread(),
    turns: makeTurns(6, 1500, [1]),
    contextBudgetTokens: 10_000,
    preserveRecentTurns: 2,
    requestedEnvironmentId: 'env-1',
  })

  assert.equal(result.ok, true)
  if (!result.ok || !result.shouldCompact) return

  assert.equal(result.reason, 'threshold_reached')
  assert.equal(result.totalTokens, 9000)
  assert.equal(result.thresholdTokens, 8000)
  assert.deepEqual(result.checkpoint, {
    checkpointVersion: 3,
    threadId: 'thread-1',
    workspaceId: WORKSPACE_ID,
    environmentId: 'env-1',
    compactedTurnIds: ['turn-1', 'turn-3', 'turn-4'],
    retainedTurnIds: ['turn-2', 'turn-5', 'turn-6'],
    compactedTokenCount: 4500,
    retainedTokenCount: 4500,
    preservedInstructionLayers: [...PRESERVED_INSTRUCTION_LAYERS],
    preservesThreadIdentity: true,
    createsNewThread: false,
    exposesRunId: false,
    preservesArtifacts: true,
    mutatesMemoryOrDrive: false,
  })
})

test('planThreadContextCompaction skips compaction below threshold or when all turns are recent/pinned', () => {
  const below = planThreadContextCompaction({
    workspaceId: WORKSPACE_ID,
    thread: makeThread({ environmentId: null }),
    turns: makeTurns(6, 500),
    contextBudgetTokens: 10_000,
  })
  assert.deepEqual(below, {
    ok: true,
    shouldCompact: false,
    reason: 'below_threshold',
    threadId: 'thread-1',
    environmentId: null,
    totalTokens: 3000,
    thresholdTokens: 8000,
    checkpoint: null,
  })

  const nothing = planThreadContextCompaction({
    workspaceId: WORKSPACE_ID,
    thread: makeThread(),
    turns: makeTurns(3, 3000),
    contextBudgetTokens: 10_000,
    preserveRecentTurns: 4,
    force: true,
  })
  assert.equal(nothing.ok, true)
  if (nothing.ok) {
    assert.equal(nothing.shouldCompact, false)
    assert.equal(nothing.reason, 'nothing_to_compact')
  }
})

test('planThreadContextCompaction fails closed on environment drift, new-thread creation, instruction drops, runId exposure, and invalid inputs', () => {
  assert.deepEqual(
    planThreadContextCompaction({
      workspaceId: WORKSPACE_ID,
      thread: makeThread({ environmentId: 'env-1' }),
      turns: makeTurns(6, 1500),
      contextBudgetTokens: 10_000,
      requestedEnvironmentId: 'env-2',
    }),
    { ok: false, code: 'compaction_environment_mismatch' },
  )

  assert.deepEqual(
    planThreadContextCompaction({
      workspaceId: WORKSPACE_ID,
      thread: makeThread(),
      turns: makeTurns(6, 1500),
      contextBudgetTokens: 10_000,
      createNewThread: true,
    }),
    { ok: false, code: 'compaction_new_thread_forbidden' },
  )

  assert.deepEqual(
    planThreadContextCompaction({
      workspaceId: WORKSPACE_ID,
      thread: makeThread(),
      turns: makeTurns(6, 1500),
      contextBudgetTokens: 10_000,
      dropStandingInstructions: true,
    }),
    { ok: false, code: 'compaction_instruction_drop_forbidden' },
  )

  assert.deepEqual(
    planThreadContextCompaction({
      workspaceId: WORKSPACE_ID,
      thread: makeThread(),
      turns: makeTurns(6, 1500),
      contextBudgetTokens: 10_000,
      exposeRunId: true,
    }),
    { ok: false, code: 'compaction_run_id_exposure_forbidden' },
  )

  assert.deepEqual(
    planThreadContextCompaction({
      workspaceId: WORKSPACE_ID,
      thread: makeThread({ lifecycleState: 'archived' }),
      turns: makeTurns(6, 1500),
      contextBudgetTokens: 10_000,
    }),
    { ok: false, code: 'compaction_thread_archived' },
  )

  assert.deepEqual(
    planThreadContextCompaction({
      workspaceId: WORKSPACE_ID,
      thread: makeThread({ workspaceId: 'ws-other' }),
      turns: makeTurns(6, 1500),
      contextBudgetTokens: 10_000,
    }),
    { ok: false, code: 'compaction_cross_workspace_forbidden' },
  )

  assert.deepEqual(
    planThreadContextCompaction({
      workspaceId: WORKSPACE_ID,
      thread: makeThread(),
      turns: [
        { turnId: 'dup', role: 'user', tokenCount: 100 },
        { turnId: 'dup', role: 'assistant', tokenCount: 100 },
      ],
      contextBudgetTokens: 10_000,
    }),
    { ok: false, code: 'compaction_duplicate_turn_id' },
  )
})

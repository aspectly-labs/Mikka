import assert from 'node:assert/strict'
import test from 'node:test'
import type { ThreadMachine } from './thread-machine'
import { resolveThreadArtifactOwnership } from './thread-artifacts'
import {
  evaluateThreadResourceCleanup,
  resolveThreadMachineOwnership,
  resolveThreadRunScope,
} from './thread-ownership'

const THREAD_ID = 'a0000000-0000-4000-8000-000000000001'
const RUN_2 = 'b0000000-0000-4000-8000-000000000002'
const RUN_3 = 'c0000000-0000-4000-8000-000000000003'
const OTHER_RUN = 'd0000000-0000-4000-8000-000000000004'
const ISSUE_ID = 'e0000000-0000-4000-8000-000000000005'

const cloudMachine = (sandboxId: string): ThreadMachine => ({
  kind: 'cloud',
  state: 'running',
  name: null,
  platform: null,
  arch: null,
  hostname: null,
  lastSeenAt: null,
  cloud: { sandboxId, template: 'mikka-default', createdAt: '2026-12-06T00:00:00.000Z', endedAt: null },
})

const localMachine = (name: string): ThreadMachine => ({
  kind: 'laptop',
  state: 'online',
  name,
  platform: 'darwin',
  arch: 'arm64',
  hostname: null,
  lastSeenAt: '2026-12-06T01:00:00.000Z',
  cloud: null,
})

test('resolveThreadRunScope prefers explicit threadId, falls back to rootRunId/runIds, and fails closed on invalid input', () => {
  const direct = resolveThreadRunScope({ threadId: THREAD_ID.toUpperCase(), runIds: [RUN_2] })
  assert.deepEqual(direct, {
    threadId: THREAD_ID,
    runIds: [THREAD_ID, RUN_2],
    issueId: null,
    hasTask: false,
    resolutionSource: 'thread_id',
  })

  const legacyRoot = resolveThreadRunScope({ rootRunId: THREAD_ID, runIds: [THREAD_ID, RUN_2], issueId: ISSUE_ID })
  assert.deepEqual(legacyRoot, {
    threadId: THREAD_ID,
    runIds: [THREAD_ID, RUN_2],
    issueId: ISSUE_ID,
    hasTask: true,
    resolutionSource: 'run_chain_fallback',
  })

  const fromRunIdsOnly = resolveThreadRunScope({ runIds: [THREAD_ID, RUN_2, THREAD_ID, 'not-a-uuid'] })
  assert.deepEqual(fromRunIdsOnly, {
    threadId: THREAD_ID,
    runIds: [THREAD_ID, RUN_2],
    issueId: null,
    hasTask: false,
    resolutionSource: 'run_chain_fallback',
  })

  assert.equal(resolveThreadRunScope({}), null)
  assert.equal(resolveThreadRunScope({ threadId: 'not-a-uuid', runIds: ['also-invalid'] }), null)
})

test('resolveThreadMachineOwnership prefers direct threadId binding and tracks machine migration without any Task', () => {
  const scope = resolveThreadRunScope({ threadId: THREAD_ID, runIds: [THREAD_ID, RUN_2, RUN_3] })!
  assert.equal(scope.hasTask, false)

  // Direct threadId binding wins over legacy runId-only bindings, while preserving migration history.
  const migrated = resolveThreadMachineOwnership(scope, [
    { runId: THREAD_ID, machine: cloudMachine('sbx-1'), updatedAt: '2026-12-06T00:00:00Z' },
    { threadId: THREAD_ID, runId: RUN_2, machine: localMachine('Alex MacBook'), updatedAt: '2026-12-06T01:00:00Z' },
    { runId: OTHER_RUN, machine: cloudMachine('sbx-foreign'), updatedAt: '2026-12-06T02:00:00Z' },
  ])
  assert.equal(migrated.ownerKind, 'thread')
  assert.equal(migrated.threadId, THREAD_ID)
  assert.equal(migrated.activeRunId, RUN_2)
  assert.equal(migrated.activeMachine?.kind, 'laptop')
  assert.equal(migrated.activeMachine?.name, 'Alex MacBook')
  assert.deepEqual(migrated.migratedFromRunIds, [THREAD_ID])
  assert.equal(migrated.resolutionSource, 'thread_id')
  assert.equal(migrated.taskDependent, false)

  // Legacy runId-only fallback still resolves newest run's machine when no threadId column is populated yet.
  const fallback = resolveThreadMachineOwnership(scope, [
    { runId: THREAD_ID, machine: cloudMachine('sbx-old') },
    { runId: RUN_3, machine: cloudMachine('sbx-new') },
    { runId: OTHER_RUN, machine: cloudMachine('sbx-foreign') },
  ])
  assert.equal(fallback.activeRunId, RUN_3)
  assert.equal(fallback.activeMachine?.cloud?.sandboxId, 'sbx-new')
  assert.deepEqual(fallback.migratedFromRunIds, [THREAD_ID])
  assert.equal(fallback.resolutionSource, 'run_chain_fallback')

  // Unrelated run records never leak into this Thread's machine ownership.
  const empty = resolveThreadMachineOwnership(scope, [
    { threadId: OTHER_RUN, runId: OTHER_RUN, machine: cloudMachine('sbx-foreign') },
  ])
  assert.equal(empty.activeMachine, null)
  assert.equal(empty.activeRunId, null)
  assert.equal(empty.resolutionSource, 'none')
})

test('resolveThreadArtifactOwnership resolves standalone Thread artifacts and PR publications without issueId', () => {
  const scope = resolveThreadRunScope({ threadId: THREAD_ID, runIds: [THREAD_ID, RUN_2] })!
  const result = resolveThreadArtifactOwnership(scope, {
    factory: [
      { id: 'rec-plan', kind: 'plan', runId: THREAD_ID, artifactId: 'art-1', title: 'Migration Plan', version: 2 },
      { id: 'rec-foreign', kind: 'plan', runId: OTHER_RUN, artifactId: 'art-foreign', title: 'Foreign Plan', version: 1 },
    ],
    runArtifacts: [
      { id: 'art-report', title: 'Verification Report', latestVersion: 1 },
    ],
    captures: [
      { id: 'cap-1', kind: 'image', title: 'Screenshot', url: 'https://example.invalid/shot.png', durationMs: null, contentType: 'image/png' },
    ],
    publications: [
      {
        runId: RUN_2,
        issueId: null,
        repo: 'aspectly-labs/Mikka',
        number: 4072,
        url: 'https://github.com/aspectly-labs/Mikka/pull/4072',
        title: 'Thread-first ownership',
        state: 'open',
        headSha: 'abc1234',
        autoMerge: false,
        mergeIntentState: null,
      },
      // Duplicate PR URL from earlier run is deduplicated cleanly
      {
        runId: THREAD_ID,
        issueId: null,
        repo: 'aspectly-labs/Mikka',
        number: 4072,
        url: 'https://github.com/aspectly-labs/Mikka/pull/4072/',
        title: 'Thread-first ownership',
        state: 'draft',
        headSha: 'abc0000',
        autoMerge: false,
        mergeIntentState: null,
      },
      // Publication from another Thread is excluded
      {
        runId: OTHER_RUN,
        issueId: ISSUE_ID,
        repo: 'aspectly-labs/Mikka',
        number: 9999,
        url: 'https://github.com/aspectly-labs/Mikka/pull/9999',
        title: 'Foreign PR',
        state: 'open',
        headSha: 'fff9999',
        autoMerge: false,
        mergeIntentState: null,
      },
    ],
  })

  assert.equal(result.ownerKind, 'thread')
  assert.equal(result.threadId, THREAD_ID)
  assert.equal(result.issueId, null)
  assert.equal(result.taskDependent, false)
  assert.equal(result.publications.length, 1)
  assert.equal(result.publications[0]?.threadId, THREAD_ID)
  assert.equal(result.publications[0]?.issueId, null)
  assert.equal(result.publications[0]?.number, 4072)
  assert.equal(result.publications[0]?.state, 'open')
  assert.equal(result.groups.plans.length, 1)
  assert.equal(result.groups.reports.length, 1)
  assert.equal(result.groups.captures.length, 1)
  assert.equal(result.groups.pullRequests.length, 1)
  assert.equal(result.totalArtifacts, 4)
})

test('evaluateThreadResourceCleanup guarantees Task detach/archive/delete never deletes Thread resources', () => {
  for (const event of ['task_detached', 'task_archived', 'task_deleted'] as const) {
    assert.deepEqual(evaluateThreadResourceCleanup(event), {
      deleteMachine: false,
      deleteArtifacts: false,
      deletePublications: false,
      preserveThread: true,
      reason: 'task_lifecycle_decoupled',
    })
  }

  assert.deepEqual(evaluateThreadResourceCleanup('thread_archived'), {
    deleteMachine: false,
    deleteArtifacts: false,
    deletePublications: false,
    preserveThread: true,
    reason: 'thread_archive_preserves_resources',
  })

  assert.deepEqual(evaluateThreadResourceCleanup('thread_deleted'), {
    deleteMachine: true,
    deleteArtifacts: true,
    deletePublications: true,
    preserveThread: false,
    reason: 'thread_owner_deleted',
  })
})

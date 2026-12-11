import assert from 'node:assert/strict'
import test from 'node:test'
import {
  assertEnvironmentRenameAllowed,
  assertNoLegacyProjectFields,
  EnvironmentLifecycleError,
  evaluateEnvironmentArchivePlan,
  evaluateEnvironmentDeletionPlan,
  type EnvironmentLifecycleSubject,
  type EnvironmentReferenceSnapshot,
} from './environment-lifecycle-contract'

const WS_A = '10000000-0000-4000-8000-000000000001'
const WS_B = '10000000-0000-4000-8000-000000000002'
const ENV_DEFAULT: EnvironmentLifecycleSubject = {
  id: '20000000-0000-4000-8000-000000000001',
  workspaceId: WS_A,
  name: 'Default',
  scope: 'workspace',
  isDefault: true,
  archivedAt: null,
}
const ENV_API: EnvironmentLifecycleSubject = {
  id: '20000000-0000-4000-8000-000000000002',
  workspaceId: WS_A,
  name: 'API Service',
  scope: 'workspace',
  isDefault: false,
  archivedAt: null,
}

const EMPTY_REFS: EnvironmentReferenceSnapshot = { bots: [], threads: [], automations: [] }

function expectCode(fn: () => void, code: string) {
  assert.throws(
    fn,
    (err: unknown) => err instanceof EnvironmentLifecycleError && err.code === code,
    `expected ${code}`,
  )
}

test('Default Environment cannot be renamed, archived, or deleted', () => {
  assert.doesNotThrow(() => assertEnvironmentRenameAllowed(ENV_DEFAULT, 'Default'))
  expectCode(() => assertEnvironmentRenameAllowed(ENV_DEFAULT, 'Renamed'), 'default_environment_cannot_be_renamed')
  expectCode(() => evaluateEnvironmentArchivePlan(ENV_DEFAULT, 'archive', EMPTY_REFS), 'default_environment_cannot_be_archived')
  expectCode(() => evaluateEnvironmentDeletionPlan(ENV_DEFAULT, EMPTY_REFS), 'default_environment_cannot_be_deleted')
})

test('Environment deletion fails closed when active Bots, non-archived Threads, or enabled Automations reference it', () => {
  expectCode(
    () =>
      evaluateEnvironmentDeletionPlan(ENV_API, {
        bots: [{ id: 'bot-1', workspaceId: WS_A, archivedAt: null }],
        threads: [],
        automations: [],
      }),
    'environment_has_active_bots',
  )
  expectCode(
    () =>
      evaluateEnvironmentDeletionPlan(ENV_API, {
        bots: [{ id: 'bot-archived', workspaceId: WS_A, archivedAt: '2026-12-01T00:00:00Z' }],
        threads: [{ id: 'thread-live', workspaceId: WS_A, archivedAt: null }],
        automations: [],
      }),
    'environment_has_active_threads',
  )
  expectCode(
    () =>
      evaluateEnvironmentDeletionPlan(ENV_API, {
        bots: [],
        threads: [],
        automations: [{ id: 'auto-1', workspaceId: WS_A, enabled: true }],
      }),
    'environment_has_active_automations',
  )

  // Allowed when all referencing Bots/Threads are archived and Automations are disabled
  const allowed = evaluateEnvironmentDeletionPlan(ENV_API, {
    bots: [{ id: 'bot-archived', workspaceId: WS_A, archivedAt: '2026-12-01T00:00:00Z' }],
    threads: [{ id: 'thread-archived', workspaceId: WS_A, archivedAt: '2026-12-02T00:00:00Z' }],
    automations: [{ id: 'auto-paused', workspaceId: WS_A, enabled: false }],
  })
  assert.deepEqual(allowed, {
    environmentId: ENV_API.id,
    workspaceId: WS_A,
    canDelete: true,
    preservedArchivedThreadIds: ['thread-archived'],
    cascadeDeletedBots: 0,
    cascadeDeletedThreads: 0,
  })
})

test('Safe archive/restore preserves bound Bots and Threads, and legacy Project fields are rejected', () => {
  const refs: EnvironmentReferenceSnapshot = {
    bots: [{ id: 'bot-1', workspaceId: WS_A, archivedAt: null }],
    threads: [{ id: 'thread-1', workspaceId: WS_A, archivedAt: null }],
    automations: [],
  }
  const archived = evaluateEnvironmentArchivePlan(ENV_API, 'archive', refs)
  assert.deepEqual(archived, {
    environmentId: ENV_API.id,
    workspaceId: WS_A,
    action: 'archive',
    nextArchived: true,
    allowsNewBindings: false,
    preservedBotCount: 1,
    preservedThreadCount: 1,
    cascadeDeletedBots: 0,
    cascadeDeletedThreads: 0,
  })

  const restored = evaluateEnvironmentArchivePlan({ ...ENV_API, archivedAt: '2026-12-06T00:00:00Z' }, 'restore', refs)
  assert.equal(restored.nextArchived, false)
  assert.equal(restored.allowsNewBindings, true)

  // Cross-workspace reference rejected
  expectCode(
    () =>
      evaluateEnvironmentArchivePlan(ENV_API, 'archive', {
        bots: [{ id: 'bot-foreign', workspaceId: WS_B, archivedAt: null }],
        threads: [],
        automations: [],
      }),
    'cross_workspace_reference_forbidden',
  )

  // Legacy Project fields strictly forbidden
  assert.doesNotThrow(() => assertNoLegacyProjectFields({ name: 'API', environmentId: ENV_API.id }))
  expectCode(() => assertNoLegacyProjectFields({ name: 'API', projectId: 'p-1' }), 'legacy_project_field_forbidden')
  expectCode(() => assertNoLegacyProjectFields({ name: 'API', project: 'Legacy' }), 'legacy_project_field_forbidden')
})

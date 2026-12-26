import assert from 'node:assert/strict'
import test from 'node:test'
import {
  EnvironmentRevisionError,
  evaluateEnvironmentRevisionRefresh,
  type EnvironmentRevisionCandidate,
  type PinnedThreadEnvironment,
} from './environment-revision-contract'

const WS_A = '10000000-0000-4000-8000-000000000001'
const WS_B = '10000000-0000-4000-8000-000000000002'
const ENV_1 = '20000000-0000-4000-8000-000000000001'
const ENV_2 = '20000000-0000-4000-8000-000000000002'
const THREAD_1 = '30000000-0000-4000-8000-000000000001'

const PINNED_ENV1: PinnedThreadEnvironment = {
  threadId: THREAD_1,
  workspaceId: WS_A,
  environmentId: ENV_1,
  revision: 3,
  chosen: true,
}

const PINNED_NULL: PinnedThreadEnvironment = {
  threadId: THREAD_1,
  workspaceId: WS_A,
  environmentId: null,
  revision: null,
  chosen: false,
}

function expectCode(fn: () => void, code: string) {
  assert.throws(
    fn,
    (err: unknown) => err instanceof EnvironmentRevisionError && err.code === code,
    `expected ${code}`,
  )
}

test('in-place revision refresh succeeds for same Environment with monotonic revision and preserves chosen', () => {
  const newer: EnvironmentRevisionCandidate = {
    workspaceId: WS_A,
    environmentId: ENV_1,
    revision: 4,
    archivedAt: null,
    configDigest: 'sha256:rev4',
  }
  const res = evaluateEnvironmentRevisionRefresh(PINNED_ENV1, newer)
  assert.deepEqual(res, {
    threadId: THREAD_1,
    workspaceId: WS_A,
    environmentId: ENV_1,
    previousRevision: 3,
    nextRevision: 4,
    refreshed: true,
    chosen: true,
    appliesToNextRunOnly: true,
    configDigest: 'sha256:rev4',
  })

  // Same revision is a clean no-op
  const same = evaluateEnvironmentRevisionRefresh(PINNED_ENV1, { ...newer, revision: 3, configDigest: 'sha256:rev3' })
  assert.equal(same.refreshed, false)
  assert.equal(same.nextRevision, 3)

  // Non-repo Thread (null -> null) stays unchanged
  const nullStay = evaluateEnvironmentRevisionRefresh(PINNED_NULL, null)
  assert.equal(nullStay.environmentId, null)
  assert.equal(nullStay.refreshed, false)
})

test('fails closed on cross-Environment switch, null-to-env attach, env-to-null detach, cross-workspace, archived, or stale revision', () => {
  const otherEnv: EnvironmentRevisionCandidate = {
    workspaceId: WS_A,
    environmentId: ENV_2,
    revision: 5,
    archivedAt: null,
    configDigest: 'sha256:env2',
  }
  const sameEnvRev4: EnvironmentRevisionCandidate = {
    workspaceId: WS_A,
    environmentId: ENV_1,
    revision: 4,
    archivedAt: null,
    configDigest: 'sha256:rev4',
  }

  expectCode(() => evaluateEnvironmentRevisionRefresh(PINNED_ENV1, otherEnv), 'thread_environment_immutable')
  expectCode(() => evaluateEnvironmentRevisionRefresh(PINNED_ENV1, null), 'thread_environment_immutable')
  expectCode(() => evaluateEnvironmentRevisionRefresh(PINNED_NULL, sameEnvRev4), 'thread_environment_immutable')
  expectCode(
    () => evaluateEnvironmentRevisionRefresh(PINNED_ENV1, { ...sameEnvRev4, workspaceId: WS_B }),
    'cross_workspace_environment_forbidden',
  )
  expectCode(
    () => evaluateEnvironmentRevisionRefresh(PINNED_ENV1, { ...sameEnvRev4, archivedAt: '2026-12-06T00:00:00Z' }),
    'environment_archived_cannot_refresh',
  )
  expectCode(
    () => evaluateEnvironmentRevisionRefresh(PINNED_ENV1, { ...sameEnvRev4, revision: 2 }),
    'stale_environment_revision',
  )
  expectCode(
    () => evaluateEnvironmentRevisionRefresh(PINNED_ENV1, { ...sameEnvRev4, revision: 0 }),
    'invalid_environment_revision',
  )
})

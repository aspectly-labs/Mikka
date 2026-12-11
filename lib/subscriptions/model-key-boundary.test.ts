import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  assertNoModelKeyCrossScopeOperation,
  assertValidModelKeyOwnership,
  canManageModelKey,
  canUseModelKey,
  CROSS_SCOPE_KEY_OPERATIONS,
  evaluateModelKeyCrossScopeAttempt,
  filterUsableModelKeys,
  isValidModelKeyOwnership,
  ModelKeyBoundaryError,
  resolveCredentialSourceOrder,
  type ModelKeyOwnershipRecord,
} from './model-key-boundary'

const ALICE_KEY: ModelKeyOwnershipRecord = {
  id: 'key-alice',
  scope: 'personal',
  ownerId: 'alice',
  workspaceId: null,
}

const BOB_KEY: ModelKeyOwnershipRecord = {
  id: 'key-bob',
  scope: 'personal',
  ownerId: 'bob',
  workspaceId: null,
}

const TEAM_WS_KEY: ModelKeyOwnershipRecord = {
  id: 'key-ws-team',
  scope: 'workspace',
  ownerId: null,
  workspaceId: 'ws-team',
  addedBy: 'former-admin',
}

const OTHER_WS_KEY: ModelKeyOwnershipRecord = {
  id: 'key-ws-other',
  scope: 'workspace',
  ownerId: null,
  workspaceId: 'ws-other',
  addedBy: 'other-admin',
}

test('enforces exclusive personal-or-workspace XOR ownership invariant (ADR 2026-11-27-1740)', () => {
  assert.equal(isValidModelKeyOwnership(ALICE_KEY), true)
  assert.equal(isValidModelKeyOwnership(TEAM_WS_KEY), true)
  assert.doesNotThrow(() => assertValidModelKeyOwnership(ALICE_KEY))
  assert.doesNotThrow(() => assertValidModelKeyOwnership(TEAM_WS_KEY))

  const invalidRecords: ModelKeyOwnershipRecord[] = [
    { id: 'both-set', scope: 'personal', ownerId: 'alice', workspaceId: 'ws-team' },
    { id: 'both-set-ws', scope: 'workspace', ownerId: 'alice', workspaceId: 'ws-team' },
    { id: 'neither-personal', scope: 'personal', ownerId: null, workspaceId: null },
    { id: 'neither-ws', scope: 'workspace', ownerId: null, workspaceId: null },
    { id: 'blank-owner', scope: 'personal', ownerId: '   ', workspaceId: null },
    { id: 'blank-ws', scope: 'workspace', ownerId: null, workspaceId: '' },
  ]

  for (const record of invalidRecords) {
    assert.equal(isValidModelKeyOwnership(record), false)
    assert.throws(
      () => assertValidModelKeyOwnership(record),
      (err: unknown) => err instanceof ModelKeyBoundaryError && err.code === 'MODEL_KEY_SCOPE_INVALID',
    )
  }
})

test('resolves team switch precedence: ON prefers personal then workspace; OFF uses workspace + credits only', () => {
  assert.deepEqual(
    resolveCredentialSourceOrder({ workspaceKind: 'team', allowMemberOwnCredentials: true }),
    ['personal_subscription', 'personal_api_key', 'workspace_api_key', 'mikka_credits'],
  )
  assert.deepEqual(
    resolveCredentialSourceOrder({ workspaceKind: 'team' }),
    ['personal_subscription', 'personal_api_key', 'workspace_api_key', 'mikka_credits'],
  )
  assert.deepEqual(
    resolveCredentialSourceOrder({ workspaceKind: 'team', allowMemberOwnCredentials: false }),
    ['workspace_api_key', 'mikka_credits'],
  )
  assert.deepEqual(
    resolveCredentialSourceOrder({ workspaceKind: 'personal', allowMemberOwnCredentials: false }),
    ['personal_subscription', 'personal_api_key', 'mikka_credits'],
  )
})

test('isolates personal keys to owner and keeps workspace keys usable after adder leaves', () => {
  const teamOnContext = {
    actorUserId: 'alice',
    workspaceId: 'ws-team',
    workspaceKind: 'team' as const,
    actorIsActiveMember: true,
    allowMemberOwnCredentials: true,
  }
  const teamOffContext = { ...teamOnContext, allowMemberOwnCredentials: false }
  const inactiveContext = { ...teamOnContext, actorIsActiveMember: false }

  const onResult = filterUsableModelKeys(
    [TEAM_WS_KEY, BOB_KEY, OTHER_WS_KEY, ALICE_KEY],
    teamOnContext,
  )
  assert.deepEqual(
    onResult.orderedKeys.map((k) => k.id),
    ['key-alice', 'key-ws-team'],
    'personal key precedes workspace key; Bob and other workspace keys are excluded',
  )
  assert.deepEqual(onResult.personalKeys.map((k) => k.id), ['key-alice'])
  assert.deepEqual(onResult.workspaceKeys.map((k) => k.id), ['key-ws-team'])

  const offResult = filterUsableModelKeys(
    [TEAM_WS_KEY, BOB_KEY, OTHER_WS_KEY, ALICE_KEY],
    teamOffContext,
  )
  assert.deepEqual(
    offResult.orderedKeys.map((k) => k.id),
    ['key-ws-team'],
    'team switch OFF excludes Alice personal key while keeping workspace key active',
  )
  assert.deepEqual(offResult.personalKeys, [])

  assert.equal(canUseModelKey(ALICE_KEY, inactiveContext), false)
  assert.equal(canUseModelKey(TEAM_WS_KEY, inactiveContext), false)
  assert.equal(canUseModelKey(BOB_KEY, teamOnContext), false)
  assert.equal(canUseModelKey(OTHER_WS_KEY, teamOnContext), false)
})

test('restricts key management to owner for personal keys and workspace admins for workspace keys', () => {
  assert.equal(
    canManageModelKey(ALICE_KEY, { actorUserId: 'alice', workspaceId: 'ws-team', actorIsWorkspaceAdmin: false }),
    true,
  )
  assert.equal(
    canManageModelKey(ALICE_KEY, { actorUserId: 'bob', workspaceId: 'ws-team', actorIsWorkspaceAdmin: true }),
    false,
    'workspace admins cannot manage another member personal key',
  )
  assert.equal(
    canManageModelKey(TEAM_WS_KEY, { actorUserId: 'alice', workspaceId: 'ws-team', actorIsWorkspaceAdmin: true }),
    true,
    'any current workspace admin manages workspace key even if another admin added it',
  )
  assert.equal(
    canManageModelKey(TEAM_WS_KEY, { actorUserId: 'former-admin', workspaceId: 'ws-team', actorIsWorkspaceAdmin: false }),
    false,
    'non-admin cannot manage workspace key even if they originally added it',
  )
  assert.equal(
    canManageModelKey(TEAM_WS_KEY, { actorUserId: 'alice', workspaceId: 'ws-other', actorIsWorkspaceAdmin: true }),
    false,
    'admin of another workspace cannot manage ws-team key',
  )
})

test('unconditionally refuses all cross-scope sharing, transfer, and grant-table operations', () => {
  for (const op of CROSS_SCOPE_KEY_OPERATIONS) {
    const decision = evaluateModelKeyCrossScopeAttempt(op)
    assert.equal(decision.allowed, false)
    assert.equal(decision.code, 'MODEL_KEY_SCOPE_ISOLATED')
    assert.equal(decision.operation, op)

    assert.throws(
      () => assertNoModelKeyCrossScopeOperation(op),
      (err: unknown) => err instanceof ModelKeyBoundaryError && err.code === 'MODEL_KEY_SCOPE_ISOLATED',
    )
  }
})

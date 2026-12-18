import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  evaluateCredentialRotation,
  evaluateSubscriptionReconnect,
  SUBSCRIPTION_RECONNECT_ROUTES,
} from './reconnect-flow-contract'

const NOW = Date.parse('2026-12-06T20:00:00.000Z')

test('authorizes owner reconnect across all 5 subscription paths with monotonic revision and zero secondary approval', () => {
  assert.deepEqual(
    [...SUBSCRIPTION_RECONNECT_ROUTES],
    ['codex_cli', 'claude_code_cli', 'codex_cpa', 'claude_cpa', 'openai_siwc'],
  )

  for (const route of SUBSCRIPTION_RECONNECT_ROUTES) {
    const decision = evaluateSubscriptionReconnect({
      connectionId: 'conn-1',
      route,
      connectionOwnerId: 'alice',
      actorUserId: 'alice',
      currentRevision: 3,
      connectionState: 'reconnect_required',
      now: NOW,
    })
    assert.equal(decision.allowed, true)
    assert.equal(decision.route, route)
    assert.equal(decision.nextRevision, 4)
    assert.equal(decision.invalidatePriorBindings, true)
    assert.equal(decision.clearStaleQuota, true)
    assert.equal(decision.requiresSecondaryPermissionApproval, false)
  }
})

test('refuses cross-member reconnect, expired pending attempts, invalid revisions, and secondary approvals', () => {
  const crossMember = evaluateSubscriptionReconnect({
    connectionId: 'conn-1',
    route: 'claude_cpa',
    connectionOwnerId: 'alice',
    actorUserId: 'bob',
    currentRevision: 2,
    connectionState: 'reconnect_required',
  })
  assert.equal(crossMember.allowed, false)
  assert.equal(crossMember.code, 'CROSS_MEMBER_RECONNECT_FORBIDDEN')

  const expiredAttempt = evaluateSubscriptionReconnect({
    connectionId: 'conn-1',
    route: 'codex_cli',
    connectionOwnerId: 'alice',
    actorUserId: 'alice',
    currentRevision: 2,
    connectionState: 'pending',
    attemptExpiresAt: new Date(NOW - 1_000).toISOString(),
    now: NOW,
  })
  assert.equal(expiredAttempt.allowed, false)
  assert.equal(expiredAttempt.code, 'ATTEMPT_EXPIRED')

  const badRevision = evaluateSubscriptionReconnect({
    connectionId: 'conn-1',
    route: 'openai_siwc',
    connectionOwnerId: 'alice',
    actorUserId: 'alice',
    currentRevision: 0,
    connectionState: 'disconnected',
  })
  assert.equal(badRevision.allowed, false)
  assert.equal(badRevision.code, 'INVALID_REVISION')

  const secondaryApproval = evaluateSubscriptionReconnect({
    connectionId: 'conn-1',
    route: 'codex_cpa',
    connectionOwnerId: 'alice',
    actorUserId: 'alice',
    currentRevision: 2,
    connectionState: 'reconnect_required',
    requireSecondaryApproval: true,
  })
  assert.equal(secondaryApproval.allowed, false)
  assert.equal(secondaryApproval.code, 'SECONDARY_APPROVAL_FORBIDDEN')
})

test('allows same-owner same-account rotation and blocks cross-account or provider mixing', () => {
  const ok = evaluateCredentialRotation({
    connectionId: 'conn-1',
    route: 'openai_siwc',
    connectionOwnerId: 'alice',
    actorUserId: 'alice',
    currentRevision: 5,
    expectedProvider: 'openai',
    incomingProvider: 'openai',
    expectedAccountId: 'acct-alice-1',
    incomingAccountId: 'acct-alice-1',
  })
  assert.equal(ok.allowed, true)
  assert.equal(ok.nextRevision, 6)
  assert.equal(ok.invalidatePriorLeases, true)
  assert.equal(ok.requiresSecondaryPermissionApproval, false)

  const accountSwitch = evaluateCredentialRotation({
    connectionId: 'conn-1',
    route: 'codex_cpa',
    connectionOwnerId: 'alice',
    actorUserId: 'alice',
    currentRevision: 5,
    expectedProvider: 'openai',
    incomingProvider: 'openai',
    expectedAccountId: 'acct-alice-1',
    incomingAccountId: 'acct-bob-9',
  })
  assert.equal(accountSwitch.allowed, false)
  assert.equal(accountSwitch.code, 'ACCOUNT_MISMATCH_FORBIDDEN')

  const providerMismatch = evaluateCredentialRotation({
    connectionId: 'conn-1',
    route: 'claude_code_cli',
    connectionOwnerId: 'alice',
    actorUserId: 'alice',
    currentRevision: 5,
    expectedProvider: 'anthropic',
    incomingProvider: 'openai',
    expectedAccountId: 'acct-alice-1',
    incomingAccountId: 'acct-alice-1',
  })
  assert.equal(providerMismatch.allowed, false)
  assert.equal(providerMismatch.code, 'PROVIDER_MISMATCH')

  const crossMember = evaluateCredentialRotation({
    connectionId: 'conn-1',
    route: 'claude_cpa',
    connectionOwnerId: 'alice',
    actorUserId: 'bob',
    currentRevision: 5,
    expectedProvider: 'anthropic',
    incomingProvider: 'anthropic',
    expectedAccountId: 'acct-alice-1',
    incomingAccountId: 'acct-alice-1',
  })
  assert.equal(crossMember.allowed, false)
  assert.equal(crossMember.code, 'CROSS_MEMBER_RECONNECT_FORBIDDEN')
})

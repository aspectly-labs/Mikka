import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildThreadRecoveryKey,
  computeRecoveryBackoffMs,
  evaluateThreadRecovery,
  getThreadRecoveryPolicy,
  RECOVERY_BACKOFF_BASE_MS,
  RECOVERY_BACKOFF_MAX_MS,
  THREAD_RECOVERY_KEY_PREFIX,
  THREAD_STALL_REASONS,
} from './recovery-contract'

const NOW = 1_700_000_000_000

test('stall taxonomy separates auto-retryable infrastructure failures from human-gated and application failures', () => {
  assert.equal(THREAD_STALL_REASONS.length, 12)

  for (const reason of ['lease_expired', 'machine_unavailable', 'provider_outage', 'quota_exhausted'] as const) {
    assert.equal(getThreadRecoveryPolicy(reason).autoRetryable, true)
  }

  for (const reason of [
    'checkpoint_stale',
    'human_pause_disconnected',
    'question_continuation_lost',
    'native_goal_disconnected',
    'agent_execution_error',
    'stop_requested',
    'tombstoned',
    'waiting_for_ci',
  ] as const) {
    assert.equal(getThreadRecoveryPolicy(reason).autoRetryable, false)
  }
})

test('tombstoned, stop_requested, waiting_for_ci, and active leases always short-circuit before retry', () => {
  const base = {
    threadId: 'thread-1',
    runId: 'run-1',
    reason: 'lease_expired' as const,
    attempt: 1,
    nowMs: NOW,
  }

  assert.deepEqual(evaluateThreadRecovery({ ...base, deletedAtMs: NOW - 1000 }), {
    action: 'skip',
    reason: 'tombstoned',
    autoRetry: false,
    userWorkStatus: 'archived',
  })

  assert.deepEqual(evaluateThreadRecovery({ ...base, stopRequestedAtMs: NOW - 1000 }), {
    action: 'mark_stopped',
    reason: 'stop_requested',
    autoRetry: false,
    userWorkStatus: 'done',
  })

  assert.deepEqual(evaluateThreadRecovery({ ...base, awaitingCi: true }), {
    action: 'skip',
    reason: 'waiting_for_ci',
    autoRetry: false,
    userWorkStatus: 'waiting',
  })

  assert.deepEqual(evaluateThreadRecovery({ ...base, leaseExpiresAtMs: NOW + 5000 }), {
    action: 'skip',
    reason: 'lease_still_active',
    autoRetry: false,
    userWorkStatus: 'working',
  })
})

test('infrastructure lease_expired retries idempotently with deterministic recoveryKey and bounded backoff', () => {
  const first = evaluateThreadRecovery({
    threadId: 'thread-1',
    runId: 'run-1',
    reason: 'lease_expired',
    attempt: 1,
    nowMs: NOW,
    leaseExpiresAtMs: NOW - 1000,
    hasAvailableMachine: true,
  })

  assert.equal(first.action, 'retry_thread')
  if (first.action === 'retry_thread') {
    assert.equal(first.nextAttempt, 2)
    assert.equal(first.backoffMs, RECOVERY_BACKOFF_BASE_MS)
    assert.ok(first.recoveryKey.startsWith(THREAD_RECOVERY_KEY_PREFIX))
    assert.equal(first.preservesExistingSideEffects, true)

    const duplicateSweep = evaluateThreadRecovery({
      threadId: 'thread-1',
      runId: 'run-1',
      reason: 'lease_expired',
      attempt: 1,
      nowMs: NOW + 500,
      leaseExpiresAtMs: NOW - 1000,
      hasAvailableMachine: true,
      existingRecoveryKey: first.recoveryKey,
    })
    assert.deepEqual(duplicateSweep, {
      action: 'skip',
      reason: 'already_recovered',
      autoRetry: false,
      userWorkStatus: 'waiting',
      recoveryKey: first.recoveryKey,
    })
  }
})

test('quota_exhausted switches credential when API key fallback exists, else pauses for human', () => {
  const switched = evaluateThreadRecovery({
    threadId: 'thread-1',
    runId: 'run-1',
    reason: 'quota_exhausted',
    attempt: 1,
    nowMs: NOW,
    hasFallbackApiKey: true,
  })
  assert.equal(switched.action, 'switch_credential')
  if (switched.action === 'switch_credential') {
    assert.equal(switched.nextAttempt, 2)
    assert.equal(switched.preservesExistingSideEffects, true)
  }

  const paused = evaluateThreadRecovery({
    threadId: 'thread-1',
    runId: 'run-1',
    reason: 'quota_exhausted',
    attempt: 1,
    nowMs: NOW,
    hasFallbackApiKey: false,
  })
  assert.deepEqual(paused, {
    action: 'pause_for_human',
    reason: 'quota_exhausted',
    autoRetry: false,
    userWorkStatus: 'needs_you',
  })
})

test('provider_outage switches model when fallback exists, else escalates to human', () => {
  const switched = evaluateThreadRecovery({
    threadId: 'thread-1',
    runId: 'run-1',
    reason: 'provider_outage',
    attempt: 1,
    nowMs: NOW,
    hasFallbackModel: true,
  })
  assert.equal(switched.action, 'switch_provider')

  const escalated = evaluateThreadRecovery({
    threadId: 'thread-1',
    runId: 'run-1',
    reason: 'provider_outage',
    attempt: 1,
    nowMs: NOW,
    hasFallbackModel: false,
  })
  assert.deepEqual(escalated, {
    action: 'escalate_human',
    reason: 'provider_outage',
    autoRetry: false,
    userWorkStatus: 'blocked',
  })
})

test('side-effect-unsafe failures, stale checkpoints, missing machines, and exhausted attempts never auto-retry', () => {
  for (const reason of [
    'agent_execution_error',
    'human_pause_disconnected',
    'question_continuation_lost',
    'native_goal_disconnected',
    'checkpoint_stale',
  ] as const) {
    const decision = evaluateThreadRecovery({
      threadId: 'thread-1',
      runId: 'run-1',
      reason,
      attempt: 1,
      nowMs: NOW,
    })
    assert.equal(decision.action, 'escalate_human')
    assert.equal(decision.autoRetry, false)
  }

  const staleCheckpoint = evaluateThreadRecovery({
    threadId: 'thread-1',
    runId: 'run-1',
    reason: 'lease_expired',
    attempt: 1,
    nowMs: NOW,
    checkpointStale: true,
  })
  assert.deepEqual(staleCheckpoint, {
    action: 'escalate_human',
    reason: 'checkpoint_stale',
    autoRetry: false,
    userWorkStatus: 'blocked',
  })

  const noMachine = evaluateThreadRecovery({
    threadId: 'thread-1',
    runId: 'run-1',
    reason: 'machine_unavailable',
    attempt: 1,
    nowMs: NOW,
    hasAvailableMachine: false,
  })
  assert.deepEqual(noMachine, {
    action: 'escalate_human',
    reason: 'no_machine_available',
    autoRetry: false,
    userWorkStatus: 'blocked',
  })

  const exhausted = evaluateThreadRecovery({
    threadId: 'thread-1',
    runId: 'run-1',
    reason: 'lease_expired',
    attempt: 3,
    maxAttempts: 3,
    nowMs: NOW,
    hasAvailableMachine: true,
  })
  assert.deepEqual(escalatedOrExhausted(exhausted), 'attempts_exhausted')

  const badInput = evaluateThreadRecovery({ threadId: '', attempt: 0 })
  assert.deepEqual(badInput, {
    action: 'escalate_human',
    reason: 'invalid_input',
    autoRetry: false,
    userWorkStatus: 'blocked',
  })
})

function escalatedOrExhausted(d: ReturnType<typeof evaluateThreadRecovery>) {
  return d.action === 'escalate_human' ? d.reason : null
}

test('buildThreadRecoveryKey is deterministic and computeRecoveryBackoffMs stays bounded', () => {
  const k1 = buildThreadRecoveryKey({ threadId: 't-1', runId: 'r-1', reason: 'lease_expired', nextAttempt: 2 })
  const k2 = buildThreadRecoveryKey({ threadId: ' t-1 ', runId: 'r-1', reason: 'lease_expired', nextAttempt: 2 })
  const k3 = buildThreadRecoveryKey({ threadId: 't-1', runId: 'r-1', reason: 'lease_expired', nextAttempt: 3 })
  assert.equal(k1, k2)
  assert.notEqual(k1, k3)

  assert.equal(computeRecoveryBackoffMs(0), RECOVERY_BACKOFF_BASE_MS)
  assert.equal(computeRecoveryBackoffMs(2), RECOVERY_BACKOFF_BASE_MS)
  assert.equal(computeRecoveryBackoffMs(3), RECOVERY_BACKOFF_BASE_MS * 2)
  assert.equal(computeRecoveryBackoffMs(99), RECOVERY_BACKOFF_MAX_MS)
})

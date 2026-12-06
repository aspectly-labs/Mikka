import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildEventDedupKey,
  classifyEventDedupKey,
  computePayloadFingerprint,
  EVENT_DEDUP_KEY_PREFIX,
  EVENT_ENTRY_SURFACES,
  evaluateEventReplay,
  evaluateRecoveryAction,
} from './event-dedup-contract'

test('multi-entry interactive submissions (web/desktop/api) converge on one deterministic key', () => {
  assert.deepEqual([...EVENT_ENTRY_SURFACES], [
    'web',
    'desktop',
    'api',
    'webhook',
    'automation',
    'task_activity',
    'github_pr_wake',
    'run_message',
  ])

  const web = buildEventDedupKey({
    surface: 'web',
    userId: 'user-1',
    botId: 'bot-1',
    threadId: 'thread-1',
    idempotencyKey: 'Sub-ABC-123',
  })
  const desktop = buildEventDedupKey({
    surface: 'desktop',
    userId: 'user-1',
    botId: 'bot-1',
    threadId: 'thread-1',
    idempotencyKey: 'sub-abc-123',
  })
  const api = buildEventDedupKey({
    surface: 'api',
    userId: 'user-1',
    botId: 'bot-1',
    threadId: 'thread-1',
    idempotencyKey: 'SUB-ABC-123',
  })

  assert.equal(web.ok, true)
  assert.equal(desktop.ok, true)
  assert.equal(api.ok, true)
  if (web.ok && desktop.ok && api.ok) {
    assert.equal(web.dedupeKey, desktop.dedupeKey)
    assert.equal(desktop.dedupeKey, api.dedupeKey)
    assert.ok(web.dedupeKey.startsWith(`${EVENT_DEDUP_KEY_PREFIX}submission:`))
    assert.deepEqual(classifyEventDedupKey(web.dedupeKey), {
      valid: true,
      reliability: 'canonical_deterministic',
      family: 'submission',
    })
  }
})

test('webhook, automation, task_activity, github_pr_wake, and run_message produce isolated deterministic keys', () => {
  const webhookByDelivery = buildEventDedupKey({
    surface: 'webhook',
    provider: 'GitHub',
    scopeId: 'hook-1',
    deliveryId: 'delivery-42',
  })
  const webhookByDigest = buildEventDedupKey({
    surface: 'webhook',
    provider: 'github',
    scopeId: 'hook-1',
    payloadDigest: 'a'.repeat(64),
  })
  const automation = buildEventDedupKey({
    surface: 'automation',
    scheduleId: 'sched-1',
    occurrenceId: 'occ-1',
    targetThreadId: 'thread-1',
  })
  const taskActivity = buildEventDedupKey({
    surface: 'task_activity',
    taskId: 'task-1',
    botId: 'bot-1',
    activityKey: 'comment:t1:0',
  })
  const githubPrWake = buildEventDedupKey({
    surface: 'github_pr_wake',
    runId: 'run-1',
    repository: 'Aspectly-Labs/Mikka',
    headSha: 'ABCDEF1234',
    suiteId: '99',
    conclusion: 'Failure',
  })
  const githubPrWakeLower = buildEventDedupKey({
    surface: 'github_pr_wake',
    runId: 'run-1',
    repository: 'aspectly-labs/mikka',
    headSha: 'abcdef1234',
    suiteId: '99',
    conclusion: 'failure',
  })
  const runMessage = buildEventDedupKey({
    surface: 'run_message',
    userId: 'user-1',
    threadId: 'thread-1',
    runId: 'run-1',
    eventKind: 'run_finished',
    sequenceKey: 'terminal',
  })

  for (const res of [webhookByDelivery, webhookByDigest, automation, taskActivity, githubPrWake, githubPrWakeLower, runMessage]) {
    assert.equal(res.ok, true)
  }

  if (
    webhookByDelivery.ok
    && webhookByDigest.ok
    && automation.ok
    && taskActivity.ok
    && githubPrWake.ok
    && githubPrWakeLower.ok
    && runMessage.ok
  ) {
    assert.equal(githubPrWake.dedupeKey, githubPrWakeLower.dedupeKey)
    const distinctKeys = new Set([
      webhookByDelivery.dedupeKey,
      webhookByDigest.dedupeKey,
      automation.dedupeKey,
      taskActivity.dedupeKey,
      githubPrWake.dedupeKey,
      runMessage.dedupeKey,
    ])
    assert.equal(distinctKeys.size, 6)
  }
})

test('buildEventDedupKey fails closed on missing identity or unsafe control characters', () => {
  const missingWebhookId = buildEventDedupKey({
    surface: 'webhook',
    provider: 'github',
    scopeId: 'hook-1',
  })
  assert.equal(missingWebhookId.ok, false)

  const headerInjection = buildEventDedupKey({
    surface: 'api',
    userId: 'user-1',
    idempotencyKey: 'valid-prefix\ninjected',
  })
  assert.equal(headerInjection.ok, false)

  const emptyId = buildEventDedupKey({
    surface: 'automation',
    scheduleId: '   ',
    occurrenceId: 'occ-1',
  })
  assert.equal(emptyId.ok, false)

  const badDigest = buildEventDedupKey({
    surface: 'webhook',
    provider: 'slack',
    scopeId: 'hook-1',
    payloadDigest: 'not-a-sha256',
  })
  assert.equal(badDigest.ok, false)
})

test('classifyEventDedupKey distinguishes canonical, deterministic legacy, ephemeral, and invalid keys', () => {
  assert.deepEqual(classifyEventDedupKey('personal_submission:v1:abc123'), {
    valid: true,
    reliability: 'legacy_deterministic',
    family: 'personal_submission:v1',
  })
  assert.deepEqual(classifyEventDedupKey('github_ci_suite:run-1:o/r:sha:1:failure'), {
    valid: true,
    reliability: 'legacy_deterministic',
    family: 'github_ci_suite',
  })
  assert.deepEqual(classifyEventDedupKey('issue_activity:task-1:bot-1:comment:t1:0'), {
    valid: true,
    reliability: 'legacy_deterministic',
    family: 'issue_activity',
  })
  assert.deepEqual(classifyEventDedupKey('user_message:550e8400-e29b-41d4-a716-446655440000'), {
    valid: true,
    reliability: 'ephemeral_non_idempotent',
    family: 'user_message',
  })
  assert.deepEqual(classifyEventDedupKey('run_report:run-1:550e8400-e29b-41d4-a716-446655440000'), {
    valid: true,
    reliability: 'ephemeral_non_idempotent',
    family: 'run_report',
  })
  assert.equal(classifyEventDedupKey('has spaces').valid, false)
  assert.equal(classifyEventDedupKey('').valid, false)
  assert.equal(classifyEventDedupKey('unknown_prefix:123').valid, false)
})

test('computePayloadFingerprint is stable across object key ordering and undefined fields', () => {
  const a = computePayloadFingerprint({ text: 'hello', nested: { b: 2, a: 1 }, omitted: undefined })
  const b = computePayloadFingerprint({ nested: { a: 1, b: 2 }, text: 'hello' })
  const c = computePayloadFingerprint({ nested: { a: 1, b: 3 }, text: 'hello' })
  assert.equal(a, b)
  assert.notEqual(a, c)
})

test('evaluateEventReplay suppresses duplicates, detects payload conflicts, and bounds failed retries', () => {
  const dedupeKey = `${EVENT_DEDUP_KEY_PREFIX}submission:${'1'.repeat(64)}`
  const fp = computePayloadFingerprint({ text: 'ship it' })
  const incoming = {
    dedupeKey,
    userId: 'user-1',
    targetThreadId: 'thread-1',
    payloadFingerprint: fp,
  }

  const first = evaluateEventReplay(incoming, null)
  assert.deepEqual(first, {
    decision: 'enqueue',
    reason: 'new_event',
    shouldExecute: true,
    shouldWake: true,
    attempt: 1,
  })

  const inFlight = evaluateEventReplay(incoming, { ...incoming, status: 'delivering', attempt: 1 })
  assert.equal(inFlight.decision, 'suppress_duplicate')
  assert.equal(inFlight.shouldExecute, false)

  const completed = evaluateEventReplay(incoming, { ...incoming, status: 'delivered', attempt: 1 })
  assert.equal(completed.decision, 'suppress_duplicate')
  assert.equal(completed.shouldExecute, false)

  const payloadConflict = evaluateEventReplay(incoming, {
    ...incoming,
    payloadFingerprint: computePayloadFingerprint({ text: 'different text' }),
    status: 'delivered',
    attempt: 1,
  })
  assert.equal(payloadConflict.decision, 'reject_conflict')
  assert.equal(payloadConflict.shouldExecute, false)

  const targetConflict = evaluateEventReplay(incoming, {
    ...incoming,
    targetThreadId: 'thread-other',
    status: 'pending',
    attempt: 1,
  })
  assert.equal(targetConflict.decision, 'reject_conflict')

  const retryable = evaluateEventReplay(
    { ...incoming, allowRetryFailed: true, maxAttempts: 3 },
    { ...incoming, status: 'failed', attempt: 2 },
  )
  assert.deepEqual(retryable, {
    decision: 'requeue_recovery',
    reason: 'retryable_failure',
    shouldExecute: true,
    shouldWake: true,
    attempt: 3,
  })

  const exhausted = evaluateEventReplay(
    { ...incoming, allowRetryFailed: true, maxAttempts: 3 },
    { ...incoming, status: 'failed', attempt: 3 },
  )
  assert.equal(exhausted.decision, 'suppress_duplicate')
  assert.equal(exhausted.shouldExecute, false)
})

test('evaluateRecoveryAction preserves Eve/Cloudflare native leases and prevents duplicate cron consumption', () => {
  const now = 1_700_000_000_000

  assert.deepEqual(
    evaluateRecoveryAction({
      scheduler: 'cron_backstop',
      nowMs: now,
      status: 'completed',
      leaseUntilMs: null,
      outboxQueuedWithSameKey: false,
      recoveryAttempts: 0,
    }),
    { action: 'skip', reason: 'already_terminal' },
  )

  assert.deepEqual(
    evaluateRecoveryAction({
      scheduler: 'cron_backstop',
      nowMs: now,
      status: 'running',
      leaseUntilMs: now + 30_000,
      outboxQueuedWithSameKey: false,
      recoveryAttempts: 0,
    }),
    { action: 'skip', reason: 'active_lease_held' },
  )

  assert.deepEqual(
    evaluateRecoveryAction({
      scheduler: 'cron_backstop',
      nowMs: now,
      status: 'queued',
      leaseUntilMs: null,
      outboxQueuedWithSameKey: true,
      recoveryAttempts: 0,
    }),
    { action: 'skip', reason: 'outbox_already_queued' },
  )

  assert.deepEqual(
    evaluateRecoveryAction({
      scheduler: 'eve_native_scheduler',
      nowMs: now,
      status: 'queued',
      leaseUntilMs: now - 1_000,
      outboxQueuedWithSameKey: true,
      recoveryAttempts: 1,
      maxRecoveryAttempts: 3,
    }),
    {
      action: 'recover',
      reason: 'lease_expired_or_unclaimed',
      nextAttempt: 2,
      preservesNativeScheduler: true,
    },
  )

  assert.deepEqual(
    evaluateRecoveryAction({
      scheduler: 'cloudflare_due_timer',
      nowMs: now,
      status: 'failed',
      leaseUntilMs: null,
      outboxQueuedWithSameKey: false,
      recoveryAttempts: 3,
      maxRecoveryAttempts: 3,
    }),
    { action: 'dead_letter', reason: 'recovery_budget_exhausted' },
  )
})

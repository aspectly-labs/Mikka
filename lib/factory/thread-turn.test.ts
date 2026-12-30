import assert from 'node:assert/strict'
import test from 'node:test'
import { captureRunFailure } from '@mikka/protocol/run-failure'
import { chatFailure } from '../chat-failure'
import { publicBotChatTurn, publicThreadTurn } from './thread-turn'

const t0 = new Date('2026-12-28T10:00:00.000Z')
const t1 = new Date('2026-12-28T10:05:00.000Z')
const t2 = new Date('2026-12-28T10:10:00.000Z')

test('publicBotChatTurn returns undefined for an empty chat with no active work or error', () => {
  assert.equal(publicBotChatTurn({ state: { working: false, error: null }, latestTurn: null }), undefined)
  assert.equal(publicBotChatTurn({ enabled: false, state: { working: false, error: null }, latestTurn: null }), undefined)
})

test('publicBotChatTurn shows working triage during active turns and never claims completed or failed while working', () => {
  const expected = { stage: 'triage', stages: ['triage'], workStatus: 'working' }
  assert.deepEqual(publicBotChatTurn({ state: { working: true, error: null }, latestTurn: null }), expected)
  assert.deepEqual(
    publicBotChatTurn({ state: { working: true, error: 'turn_failed' }, latestTurn: { kind: 'reply', createdAt: t0 } }),
    expected,
  )
  assert.deepEqual(
    publicBotChatTurn({ state: { working: true, error: null }, latestTurn: { kind: 'reply', createdAt: t0, stopped: true } }),
    expected,
  )
})

test('unbound Bot replies never prove completion, and explicit cancellation remains visible', () => {
  const botAnswered = publicBotChatTurn({
    state: { working: false, error: null },
    latestTurn: { kind: 'reply', createdAt: t1 },
  })
  const threadAnswered = publicThreadTurn(
    { status: 'succeeded', stopRequestedAt: null, createdAt: t0, finishedAt: t1 },
    { outcome: 'answer', stopReason: null, question: false },
  )
  assert.equal(botAnswered, undefined)
  assert.deepEqual(threadAnswered, {
    stage: 'completed',
    stages: ['triage', 'completed'],
    completion: 'answered',
    workStatus: 'done',
  })

  const botCancelled = publicBotChatTurn({
    state: { working: false, error: null },
    latestTurn: { kind: 'reply', createdAt: t1, stopped: true },
  })
  const threadCancelled = publicThreadTurn(
    { status: 'cancelled', stopRequestedAt: t1, createdAt: t0, finishedAt: t1 },
    { outcome: null, stopReason: null, question: false },
  )
  assert.deepEqual(botCancelled, {
    stage: 'cancelled',
    stages: ['triage', 'cancelled'],
    workStatus: 'done',
  })
  assert.deepEqual(botCancelled, threadCancelled)
})

test('a delegated worker can wait for input and deliver a researched answer from implementation', () => {
  const run = { status: 'waiting_input', stopRequestedAt: null, createdAt: t0, finishedAt: null }
  const signals = { delegated: true, outcome: null, stopReason: 'asked_human', question: true }
  assert.deepEqual(publicThreadTurn(run, signals), {
    stage: 'implement', stages: ['triage', 'implement'], workStatus: 'needs_you',
    needsYou: { kind: 'question', since: t0.toISOString() },
  })
  assert.deepEqual(publicThreadTurn({ ...run, status: 'succeeded', finishedAt: t1 },
    { delegated: true, outcome: 'answer', stopReason: null, question: false }), {
    stage: 'completed', stages: ['triage', 'implement', 'completed'], workStatus: 'done', completion: 'answered',
  })
})

test('publicBotChatTurn classifies turn and wake errors as failed with deterministic persisted since', () => {
  for (const error of ['turn_failed', 'model_tool_unavailable', 'length', 'wake_failed', 'wake_start_unconfirmed', 'wake_exhausted']) {
    const first = publicBotChatTurn({
      state: { working: false, error },
      latestTurn: { kind: 'person', createdAt: t0 },
      errorSince: t1,
    })
    const second = publicBotChatTurn({
      state: { working: false, error },
      latestTurn: { kind: 'person', createdAt: t0 },
      errorSince: t1,
    })
    assert.deepEqual(first, {
      stage: 'triage',
      stages: ['triage'],
      needsYou: { kind: 'failed', since: t1.toISOString() },
      workStatus: 'blocked',
    }, error)
    assert.deepEqual(first, second, `${error} timestamp must stay deterministic across polls`)
  }
})

test('publicBotChatTurn classifies hosted, balance, quota, subscription, cloud auth, and modelRequired refusals as blocked', () => {
  const quotaFailure = captureRunFailure(
    { statusCode: 429, error: { code: 'insufficient_quota', message: 'Quota exceeded.' } },
    { runId: 'wrun_quota' },
  )
  const cases: Array<{ label: string; input: Parameters<typeof publicBotChatTurn>[0] }> = [
    { label: 'hosted points_exhausted', input: { state: { working: false, error: 'points_exhausted' }, latestTurn: null, errorSince: t1 } },
    { label: 'hosted free_allowance_used', input: { state: { working: false, error: 'free_allowance_used' }, latestTurn: null, errorSince: t1 } },
    { label: 'hosted usage_budget_exhausted', input: { state: { working: false, error: 'usage_budget_exhausted' }, latestTurn: null, errorSince: t1 } },
    { label: 'balance refusal', input: { state: { working: false, error: 'Insufficient Balance' }, latestTurn: null, errorSince: t1 } },
    { label: 'executionModelUnknown', input: { state: { working: false, error: 'executionModelUnknown' }, latestTurn: null, errorSince: t1 } },
    { label: 'subscription modelRequired', input: { state: { working: false, error: 'subscription_model_unavailable' }, latestTurn: null, errorSince: t1 } },
    { label: 'subscription quota_exhausted', input: { state: { working: false, error: 'quota_exhausted' }, latestTurn: null, errorSince: t1 } },
    { label: 'subscription reconnect_required', input: { state: { working: false, error: 'reconnect_required' }, latestTurn: null, errorSince: t1 } },
    { label: 'cloud_quota_exhausted', input: { state: { working: false, error: 'cloud_quota_exhausted' }, latestTurn: null, errorSince: t1 } },
    { label: 'apiKeyInvalid', input: { state: { working: false, error: 'apiKeyInvalid' }, latestTurn: null, errorSince: t1 } },
    {
      label: 'wake_exhausted backed by quota failureDetails',
      input: {
        state: { working: false, error: 'wake_exhausted', cause: 'subscription_generation_failed', failureDetails: quotaFailure },
        latestTurn: null,
        errorSince: t1,
      },
    },
    {
      label: 'compact version wake_exhausted backed by quota failureCategory',
      input: {
        state: { working: false, error: 'wake_exhausted', cause: 'subscription_generation_failed' },
        latestTurn: null,
        errorSince: t1,
        failureCategory: 'quota',
      },
    },
    {
      label: 'Eve wake_exhausted with hosted points_exhausted cause and null lastFailure',
      input: {
        state: { working: false, error: 'wake_exhausted', cause: 'points_exhausted' },
        latestTurn: null,
        errorSince: t1,
        failureCategory: null,
      },
    },
    {
      label: 'Eve wake_exhausted with executionModelUnknown cause and null lastFailure',
      input: {
        state: { working: false, error: 'wake_exhausted', cause: 'executionModelUnknown' },
        latestTurn: null,
        errorSince: t1,
        failureCategory: null,
      },
    },
    {
      label: 'Eve wake_exhausted with Insufficient Balance cause and null lastFailure',
      input: {
        state: { working: false, error: 'wake_exhausted', cause: 'Insufficient Balance' },
        latestTurn: null,
        errorSince: t1,
        failureCategory: null,
      },
    },
  ]

  for (const { label, input } of cases) {
    assert.deepEqual(publicBotChatTurn(input), {
      stage: 'triage',
      stages: ['triage'],
      needsYou: { kind: 'blocked', since: t1.toISOString() },
      workStatus: 'blocked',
    }, label)
  }

  assert.deepEqual(
    publicBotChatTurn({
      state: { working: false, error: 'wake_exhausted', cause: 'turn_failed' },
      latestTurn: null,
      errorSince: t1,
      failureCategory: null,
    }),
    {
      stage: 'triage',
      stages: ['triage'],
      needsYou: { kind: 'failed', since: t1.toISOString() },
      workStatus: 'blocked',
    },
    'wake_exhausted with non-blocked cause stays failed',
  )
})

test('publicBotChatTurn never fabricates answered on welcome failures, unanswered trailing user messages, or disabled bots', () => {
  // Welcome failure is never answered.
  assert.deepEqual(
    publicBotChatTurn({
      state: { working: false, error: null },
      latestTurn: { kind: 'welcome_failed', createdAt: t1, error: 'points_exhausted' },
    }),
    {
      stage: 'triage',
      stages: ['triage'],
      needsYou: { kind: 'blocked', since: t1.toISOString() },
      workStatus: 'blocked',
    },
  )
  assert.deepEqual(
    publicBotChatTurn({
      state: { working: false, error: null },
      latestTurn: { kind: 'welcome_failed', createdAt: t1, failure: chatFailure({ working: false, error: 'Insufficient Balance' })! },
    }),
    {
      stage: 'triage',
      stages: ['triage'],
      needsYou: { kind: 'blocked', since: t1.toISOString() },
      workStatus: 'blocked',
    },
  )

  // Unanswered trailing user message (silent lease expiry) surfaces honest failure when enabled.
  assert.deepEqual(
    publicBotChatTurn({
      enabled: true,
      state: { working: false, error: null },
      latestTurn: { kind: 'person', createdAt: t2 },
    }),
    {
      stage: 'triage',
      stages: ['triage'],
      needsYou: { kind: 'failed', since: t2.toISOString() },
      workStatus: 'blocked',
    },
  )

  // Stored per-message failure on trailing user message surfaces blocked/failed even if session.lastError is null.
  assert.deepEqual(
    publicBotChatTurn({
      enabled: true,
      state: { working: false, error: null },
      latestTurn: { kind: 'person', createdAt: t2, error: 'executionModelUnknown' },
    }),
    {
      stage: 'triage',
      stages: ['triage'],
      needsYou: { kind: 'blocked', since: t2.toISOString() },
      workStatus: 'blocked',
    },
  )

  // Quiet native turn (native: true) or pending message or disabled bot without error returns undefined.
  assert.equal(
    publicBotChatTurn({
      enabled: true,
      state: { working: false, error: null },
      latestTurn: { kind: 'person', createdAt: t2, native: true },
    }),
    undefined,
  )
  assert.equal(
    publicBotChatTurn({
      enabled: false,
      state: { working: true, error: null },
      latestTurn: { kind: 'person', createdAt: t2, pending: true },
    }),
    undefined,
  )
  assert.equal(
    publicBotChatTurn({
      enabled: false,
      state: { working: false, error: null },
      latestTurn: { kind: 'person', createdAt: t2 },
    }),
    undefined,
  )

  // Disabled bot with an explicit session error still surfaces that error instead of working.
  assert.deepEqual(
    publicBotChatTurn({
      enabled: false,
      state: { working: true, error: 'points_exhausted' },
      latestTurn: { kind: 'person', createdAt: t2, pending: true },
      errorSince: t1,
    }),
    {
      stage: 'triage',
      stages: ['triage'],
      needsYou: { kind: 'blocked', since: t1.toISOString() },
      workStatus: 'blocked',
    },
  )
})

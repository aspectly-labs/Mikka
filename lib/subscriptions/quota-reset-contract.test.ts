import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  computeSubscriptionRateLimitBackoff,
  evaluateSubscriptionQuotaWindows,
  SUBSCRIPTION_QUOTA_ROUTES,
} from './quota-reset-contract'

const NOW = Date.parse('2026-12-06T20:00:00.000Z')
const FRESH_OBSERVED = new Date(NOW - 10_000).toISOString()

test('evaluates available quota across all 5 Mikka subscription routes with no silent fallback', () => {
  assert.deepEqual(
    [...SUBSCRIPTION_QUOTA_ROUTES],
    ['codex_cli', 'claude_code_cli', 'codex_cpa', 'claude_cpa', 'openai_siwc'],
  )

  for (const route of SUBSCRIPTION_QUOTA_ROUTES) {
    const result = evaluateSubscriptionQuotaWindows({
      route,
      observedAt: FRESH_OBSERVED,
      windows: [
        { kind: 'five_hour', used: 0.4, resetsAt: new Date(NOW + 3_600_000).toISOString() },
        { kind: 'weekly', used: 0.2, resetsAt: new Date(NOW + 86_400_000).toISOString() },
      ],
      now: NOW,
    })
    assert.equal(result.route, route)
    assert.equal(result.status, 'available')
    assert.equal(result.action, 'proceed')
    assert.equal(result.allowSilentPaidFallback, false)
    assert.equal(result.allowCrossAgentFallback, false)
  }
})

test('picks latest reset across exhausted windows and forbids silent paid/cross-Agent fallback', () => {
  const fiveHourReset = new Date(NOW + 1_800_000).toISOString()
  const weeklyReset = new Date(NOW + 86_400_000).toISOString()

  const result = evaluateSubscriptionQuotaWindows({
    route: 'claude_cpa',
    observedAt: FRESH_OBSERVED,
    windows: [
      { kind: 'five_hour', used: 1, resetsAt: fiveHourReset },
      { kind: 'weekly', used: 1, resetsAt: weeklyReset },
    ],
    now: NOW,
  })
  assert.equal(result.status, 'exhausted')
  assert.equal(result.action, 'wait_for_reset')
  assert.equal(result.earliestResumeAt, weeklyReset)
  assert.equal(result.retryAfterMs, 86_400_000)
  assert.equal(result.allowSilentPaidFallback, false)
  assert.equal(result.allowCrossAgentFallback, false)
})

test('fails closed to recheck_required on stale observation, crossed reset, or paid meters', () => {
  const stale = evaluateSubscriptionQuotaWindows({
    route: 'codex_cli',
    observedAt: new Date(NOW - 120_000).toISOString(),
    windows: [{ kind: 'five_hour', used: 0.1, resetsAt: new Date(NOW + 3_600_000).toISOString() }],
    now: NOW,
  })
  assert.equal(stale.status, 'recheck_required')
  assert.equal(stale.action, 'probe_provider')

  const crossedReset = evaluateSubscriptionQuotaWindows({
    route: 'openai_siwc',
    observedAt: new Date(NOW - 20_000).toISOString(),
    windows: [{ kind: 'five_hour', used: 1, resetsAt: new Date(NOW - 5_000).toISOString() }],
    now: NOW,
  })
  assert.equal(crossedReset.status, 'recheck_required')
  assert.equal(crossedReset.action, 'probe_provider')

  const paidMeter = evaluateSubscriptionQuotaWindows({
    route: 'claude_code_cli',
    observedAt: FRESH_OBSERVED,
    windows: [
      {
        kind: 'five_hour',
        used: 0.1,
        resetsAt: new Date(NOW + 3_600_000).toISOString(),
        meter: 'on_demand',
      },
    ],
    now: NOW,
  })
  assert.equal(paidMeter.status, 'recheck_required')
})

test('computes bounded rate-limit backoff honoring Retry-After and forbidding silent fallback', () => {
  const headerBased = computeSubscriptionRateLimitBackoff({
    route: 'codex_cpa',
    attempt: 0,
    retryAfterSeconds: 45,
  })
  assert.equal(headerBased.source, 'provider_retry_after')
  assert.equal(headerBased.backoffMs, 45_000)
  assert.equal(headerBased.allowSilentPaidFallback, false)
  assert.equal(headerBased.allowCrossAgentFallback, false)

  const exp0 = computeSubscriptionRateLimitBackoff({ route: 'openai_siwc', attempt: 0 })
  const exp3 = computeSubscriptionRateLimitBackoff({ route: 'openai_siwc', attempt: 3 })
  const expCapped = computeSubscriptionRateLimitBackoff({
    route: 'openai_siwc',
    attempt: 20,
    maxBackoffMs: 60_000,
  })
  assert.equal(exp0.source, 'exponential_backoff')
  assert.equal(exp0.backoffMs, 2_000)
  assert.equal(exp3.backoffMs, 16_000)
  assert.equal(expCapped.backoffMs, 60_000)
  assert.equal(expCapped.allowSilentPaidFallback, false)
})

import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  buildSubscriptionDiagnosticSnapshot,
  classifySubscriptionDiagnosticError,
  filterDiagnosticSnapshotsForOwner,
  maskAccountHint,
  sanitizeDiagnosticCode,
  SUBSCRIPTION_DIAGNOSTIC_ROUTES,
} from './diagnostics-contract'

test('builds redacted diagnostic snapshots across all 5 Mikka subscription routes', () => {
  assert.deepEqual(
    [...SUBSCRIPTION_DIAGNOSTIC_ROUTES],
    ['codex_cli', 'claude_code_cli', 'codex_cpa', 'claude_cpa', 'openai_siwc'],
  )

  for (const route of SUBSCRIPTION_DIAGNOSTIC_ROUTES) {
    const snap = buildSubscriptionDiagnosticSnapshot({
      connectionId: `conn-${route}`,
      ownerId: 'alice',
      route,
      revision: 2,
      observedAt: '2026-12-06T20:00:00.000Z',
      accountHint: 'alice@example.com',
      latencyMs: 142.4,
    })
    assert.equal(snap.route, route)
    assert.equal(snap.maskedAccountHint, 'al***@example.com')
    assert.equal(snap.latencyMs, 142)
    assert.equal(snap.error, null)
    assert.equal(snap.allowSilentPaidFallback, false)
    assert.equal(snap.redacted, true)
  }
})

test('classifies subscription errors deterministically without silent paid fallback', () => {
  const auth = classifySubscriptionDiagnosticError({ code: 'reconnect_required' })
  assert.equal(auth.category, 'auth_expired')
  assert.equal(auth.requiresReconnect, true)
  assert.equal(auth.retryable, false)
  assert.equal(auth.allowSilentPaidFallback, false)

  const quota = classifySubscriptionDiagnosticError({ code: 'quota_exhausted', httpStatus: 429 })
  assert.equal(quota.category, 'quota_or_rate_limit')
  assert.equal(quota.userAction, 'wait_for_reset')
  assert.equal(quota.allowSilentPaidFallback, false)

  const scope = classifySubscriptionDiagnosticError({ code: 'binding_mismatch' })
  assert.equal(scope.category, 'isolation_or_scope')
  assert.equal(scope.userAction, 'check_scope')

  const transient = classifySubscriptionDiagnosticError({ httpStatus: 503 })
  assert.equal(transient.category, 'upstream_transient')
  assert.equal(transient.retryable, true)

  const invalid = classifySubscriptionDiagnosticError({ code: 'payload_too_large' })
  assert.equal(invalid.category, 'request_invalid')
  assert.equal(invalid.userAction, 'fix_request')
})

test('redacts secret-like error codes, account hints, and isolates snapshots by owner', () => {
  assert.equal(sanitizeDiagnosticCode('Bearer sk-1234567890abcdef'), 'unknown')
  assert.equal(
    sanitizeDiagnosticCode('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.signature123456'),
    'unknown',
  )
  assert.equal(maskAccountHint('Bearer sk-secret1234567890'), '[redacted]')
  assert.equal(maskAccountHint('access_token=secret_value'), '[redacted]')

  const aliceSnap = buildSubscriptionDiagnosticSnapshot({
    connectionId: 'c1',
    ownerId: 'alice',
    route: 'openai_siwc',
    revision: 3,
    observedAt: '2026-12-06T20:00:00.000Z',
    accountHint: 'Bearer sk-should-never-appear',
    errorName: 'SubscriptionRefusal',
    errorCode: 'Bearer sk-leak-attempt',
    httpStatus: 401,
  })
  assert.equal(aliceSnap.maskedAccountHint, '[redacted]')
  assert.equal(aliceSnap.error?.code, 'unknown')
  assert.equal(aliceSnap.error?.category, 'auth_expired')

  const bobSnap = buildSubscriptionDiagnosticSnapshot({
    connectionId: 'c2',
    ownerId: 'bob',
    route: 'claude_cpa',
    revision: 1,
    observedAt: '2026-12-06T20:00:00.000Z',
  })

  const filtered = filterDiagnosticSnapshotsForOwner([aliceSnap, bobSnap], 'alice')
  assert.deepEqual(
    filtered.map((s) => s.connectionId),
    ['c1'],
  )
})

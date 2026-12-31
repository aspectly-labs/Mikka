import assert from 'node:assert/strict'
import test from 'node:test'
import { isSafePointSettled, safePointSettledRawSql } from './run-safe-point'

test('isSafePointSettled enforces strict idle settlement and always accepts exited', () => {
  assert.equal(isSafePointSettled({ session: 'exited', stopRequestedAt: new Date(), stopReason: 'device_lost', pauseReason: 'quota_exhausted', requiresNativeExit: true }), true)
  assert.equal(isSafePointSettled({ session: 'idle' }), true)
  assert.equal(isSafePointSettled({ session: 'idle', stopReason: 'submitted' }), true)
  assert.equal(isSafePointSettled({ session: 'idle', stopRequestedAt: new Date() }), false)
  assert.equal(isSafePointSettled({ session: 'idle', requiresNativeExit: true }), false)
  assert.equal(isSafePointSettled({ session: 'idle', pauseReason: 'quota_exhausted' }), false)
  for (const stopReason of ['device_lost', 'quota_exhausted', 'provider_failure']) {
    assert.equal(isSafePointSettled({ session: 'idle', stopReason }), false, stopReason)
  }
  assert.equal(isSafePointSettled({ session: 'not_started' }), false)
  assert.equal(isSafePointSettled({ session: undefined }), false)
})

test('safePointSettledRawSql mirrors all idle exclusion guards for r and p aliases', () => {
  const rSql = safePointSettledRawSql('r')
  assert.ok(rSql.includes("r.report->'safePoint'->>'session'='exited'"))
  assert.ok(rSql.includes("r.report->'safePoint'->>'session'='idle'"))
  assert.ok(rSql.includes('r."stopRequestedAt" IS NULL'))
  assert.ok(rSql.includes("r.\"pauseReason\" IS DISTINCT FROM 'quota_exhausted'"))
  assert.ok(rSql.includes("'device_lost','quota_exhausted','provider_failure'"))
  assert.ok(safePointSettledRawSql('p').includes("p.report->'safePoint'->>'session'='idle'"))
})

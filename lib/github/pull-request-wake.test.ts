import assert from 'node:assert/strict'
import test from 'node:test'
import { completedCiSuite } from './ci-suite-event'
import { pullWakeEvent } from './pull-request-wake-event'

const base = { installation: { id: 1 }, repository: { id: 2, full_name: 'org/repo' },
  pull_request: { number: 8, state: 'open', mergeable: false }, sender: { type: 'User' }, action: 'created' }

test('GitHub pull requests wake on human review comments and conflicts', () => {
  assert.equal(pullWakeEvent('pull_request_review_comment', base, null)?.preference, 'prWakeOnReview')
  assert.equal(pullWakeEvent('pull_request_review_comment', { ...base, sender: { type: 'Bot' } }, null), null)
  assert.equal(pullWakeEvent('pull_request', { ...base, action: 'synchronize' }, null)?.preference, 'prWakeOnConflict')
  assert.equal(pullWakeEvent('pull_request', { ...base, action: 'synchronize', pull_request: { ...base.pull_request, mergeable: null } }, null), null)
  const pending = pullWakeEvent('pull_request', { ...base, action: 'synchronize', pull_request: { ...base.pull_request, mergeable: null, head: { sha: 'a'.repeat(40) } } }, null)
  assert.ok(pending && 'checkConflict' in pending && pending.checkConflict)
})

const unreadPayload = {
  get pull_request() { return assert.fail('unexpected pull request read') },
  get check_suite() { return assert.fail('unexpected suite read') },
}

test('unrelated deliveries and rejected suites skip pull request fields', () => {
  assert.equal(pullWakeEvent('push', unreadPayload, null), null)
  assert.equal(pullWakeEvent('check_suite', unreadPayload, null), null)
})

test('pull request wakes use the validated suite and only fire for CI failures', () => {
  for (const [conclusion, wakes] of [
    ['failure', true], ['timed_out', true], ['action_required', true], ['success', false], ['cancelled', false],
  ] as const) {
    const suite = completedCiSuite('check_suite', { ...base, action: 'completed',
      check_suite: { id: 1, head_sha: 'a'.repeat(40), status: 'completed', conclusion, pull_requests: [{ number: 8 }] } })
    assert.ok(suite)
    assert.deepEqual(pullWakeEvent('check_suite', unreadPayload, suite), wakes ? { preference: 'prWakeOnCiFailure', ...suite } : null, conclusion)
  }
})

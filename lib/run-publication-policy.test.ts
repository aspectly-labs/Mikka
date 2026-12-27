import assert from 'node:assert/strict'
import test from 'node:test'
import { publicationBranch, publicationDraft, publicationGate } from './run-publication-policy'
import type { RunReport } from '@mikka/protocol/run'

const report: RunReport = { summary: 'Done.', filesChanged: ['a.ts'], verify: { status: 'passed' }, openQuestions: [], nextStep: null, publish: { branch: 'mikka/mik-42', commit: 'a'.repeat(40), pushed: true, remote: 'origin' } }
const ready = { stopReason: 'submitted', kind: 'implement', report, assignment: { branch: 'mikka/mik-42' } }

test('ADR 0024 uses existing task team and number without inventing a team', () => {
  assert.equal(publicationBranch('MIK-42'), 'mikka/mik-42')
  assert.equal(publicationBranch('ALEX-7'), 'mikka/alex-7')
  assert.equal(publicationBranch('My-Team-9007199254740991', 'Dev/Fix/'), 'Dev/Fix/my-team-9007199254740991')
  assert.equal(publicationBranch('My-Team-9007199254740992'), null)
  for (const identifier of [null, '', '#7', 'MIK-0', 'MIK-01', 'MIK-999999999999999999999', 'MIK/42']) assert.equal(publicationBranch(identifier), null)
})

test('branch prefixes never replace the issued identifier and failed verification always forces draft', () => {
  assert.equal(publicationBranch('TEAM-12', 'team/fix/'), 'team/fix/team-12')
  assert.equal(publicationBranch('TEAM-12', ''), 'team-12')
  for (const invalid of ['../', 'main..', 'refs//heads', 'fix;push', '/fix', 'fix@{1}']) {
    assert.equal(publicationBranch('TEAM-12', invalid), null)
  }
  assert.equal(publicationDraft(false, 'passed'), false)
  assert.equal(publicationDraft(true, 'passed'), true)
  assert.equal(publicationDraft(false, 'not_run'), true)
  assert.equal(publicationDraft(false, 'not_run', true), false)
  assert.equal(publicationDraft(true, 'not_run', true), true)
  assert.equal(publicationDraft(false, 'failed', true), true)
})

test('only approved, matching pushes enter PR publication', () => {
  assert.deepEqual(publicationGate(ready), { state: 'pending' })
  assert.deepEqual(publicationGate({ ...ready, assignment: null }), { state: 'blocked', error: 'publication_missing' })
  assert.deepEqual(publicationGate({ ...ready, assignment: { branch: null } }), { state: 'blocked', error: 'task_identifier_required' })
  for (const patch of [{ branch: 'main' }, { remote: 'attacker' }, { commit: null }, { commit: 'bad-sha' }]) assert.deepEqual(publicationGate({ ...ready, report: { ...report, publish: { ...report.publish!, ...patch } } }), { state: 'blocked', error: 'publication_mismatch' })
  assert.deepEqual(publicationGate({ ...ready, report: { ...report, publish: { ...report.publish!, pushed: false } } }), { state: 'blocked', error: 'push_failed' })
})

test('plan, failed verification, cancellation, and unchanged base never open a PR', () => {
  for (const input of [
    { ...ready, kind: 'plan' }, { ...ready, stopReason: 'cancelled' },
    { ...ready, report: { ...report, verify: { status: 'failed' as const } } },
    { ...ready, report: { ...report, publish: { ...report.publish!, skipped: 'no_changes' as const, pushed: false } } },
  ]) assert.deepEqual(publicationGate(input), { state: 'skipped' })
})

test('unverified submissions remain eligible for a draft without fabricating a pass', () => {
  assert.deepEqual(publicationGate({ ...ready, report: { ...report, verify: { status: 'not_run' } } }), { state: 'pending' })
})

test('disabling automatic PRs skips a validated published branch and preserves errors', () => {
  assert.deepEqual(publicationGate({ ...ready, autoOpen: false }), { state: 'skipped' })
  assert.deepEqual(publicationGate({ ...ready, autoOpen: false, assignment: null }), { state: 'blocked', error: 'publication_missing' })
})

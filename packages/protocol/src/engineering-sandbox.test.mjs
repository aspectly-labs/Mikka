import assert from 'node:assert/strict'
import { test } from 'vitest'
import { AUDIENCE, DEADLINE_MS, EVE_DEADLINE_MS, RECEIPT_MS, REPOSITORY, githubRun, jobs, sourceSuites, validJob } from './engineering-sandbox.mjs'

test('engineering sandbox fixed identity and deadline facts stay exact', () => {
  assert.equal(AUDIENCE, 'mikka-engineering-sandbox')
  assert.equal(REPOSITORY, 'alexj11324/Mikka')
  assert.equal(DEADLINE_MS, 600_000)
  assert.equal(EVE_DEADLINE_MS, 900_000)
  assert.equal(RECEIPT_MS, 604_800_000)
  assert.deepEqual(Object.keys(jobs), ['factory-handoff', 'startup-timing', 'postgres-policy'])
  assert.equal(jobs['postgres-policy'][0], 'drizzle/20261029011701_cli_run_policy.sql')
  assert.equal(sourceSuites['factory-handoff'].includes('scripts/dev-local/factory-handoff-acceptance.mjs'), true)
})

test('only the upstream main engineering workflow can use compute or read a receipt', () => {
  const repository = 'selfhost/engineering', repositoryId = '12345'
  const workflow = repository + '/.github/workflows/engineering-sandbox.yml@refs/heads/main'
  const allowed = { repository, repository_id: repositoryId, workflow_ref: workflow,
    sub: 'repo:' + repository + ':ref:refs/heads/main', ref: 'refs/heads/main', event_name: 'workflow_dispatch',
    run_id: '1234', run_attempt: '2' }
  assert.equal(githubRun(allowed), null)
  assert.equal(githubRun(allowed, repository, repositoryId), '1234/2')
  for (const altered of [{ repository_id: '1' }, { event_name: 'push' }, { event_name: 'pull_request_target' }, { event_name: 'pull_request' },
    { repository: 'fork/Mikka' }, { sub: 'repo:fork/Mikka:ref:refs/heads/main' },
    { ref: 'refs/pull/1/merge' }, { workflow_ref: workflow.replace('engineering-sandbox', 'another') },
    { run_id: '1234/2' }, { run_attempt: '1/anything' }]) {
    assert.equal(githubRun({ ...allowed, ...altered }, repository, repositoryId), null)
  }
})

test('workload and source are closed inputs', () => {
  const valid = { sha: 'f'.repeat(40), workload: 'factory-handoff', issue: 1503 }
  assert.ok(validJob(valid))
  for (const invalid of [{ sha: 'main' }, { issue: 0 }, { issue: '1503' }, { workload: '__proto__' }, { workload: 'shell' }]) {
    assert.equal(validJob({ ...valid, ...invalid }), false)
  }
})

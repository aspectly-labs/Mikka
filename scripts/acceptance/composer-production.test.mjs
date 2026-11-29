import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import yaml from 'js-yaml'
import {
  assertCleanReport,
  attestTarget,
  evaluateP6MachineContract,
  evaluateP7Pass,
  EXPECTED_OWNER_HASH,
  EXPECTED_TEAM_HASH,
  ISSUE_NUMBER,
  parseTarget,
  rankCodingThreadCandidates,
  runComposerAcceptance,
  versionMatches,
  withOversizedTempFile,
} from './composer-production.mjs'

const BUILD_SHA = '8015a59a4c8fd5a8475d16bfc9b1f73327233674'
const OVERLAY_SHA = '8d999a66d4c1167520665fb8495bc67a26ddb28a'
const DRIVER_SHA = '19aabc6d605cce16f6b772d01ff048775cb21dbe'

function baseEnv(patch = {}) {
  return {
    GITHUB_ACTIONS: 'true',
    GITHUB_REPOSITORY: 'aspectly-labs/Mikka',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_SHA: DRIVER_SHA,
    GITHUB_RUN_ID: '46300000001',
    GITHUB_RUN_ATTEMPT: '1',
    APPLICATION_SHA: BUILD_SHA,
    OVERLAY_SHA: OVERLAY_SHA,
    GH_TOKEN: 'unit-fixture-token',
    ...patch,
  }
}

test('parseTarget refuses non-main, non-dispatch, and invalid SHAs', () => {
  const valid = parseTarget(baseEnv())
  assert.equal(valid.applicationSha, BUILD_SHA)
  assert.equal(valid.overlaySha, OVERLAY_SHA)
  for (const patch of [
    { GITHUB_ACTIONS: 'false' },
    { GITHUB_REPOSITORY: 'evil/Mikka' },
    { GITHUB_REF: 'refs/heads/feature' },
    { GITHUB_EVENT_NAME: 'pull_request' },
    { APPLICATION_SHA: 'short' },
    { OVERLAY_SHA: 'short' },
  ]) {
    assert.throws(() => parseTarget(baseEnv(patch)), /target_refused/)
  }
})

test('versionMatches requires all four serving version fields to match exact target SHAs', () => {
  const target = parseTarget(baseEnv())
  const full = { build: BUILD_SHA, apiBuild: BUILD_SHA, overlaySha: OVERLAY_SHA, apiOverlaySha: OVERLAY_SHA }
  assert.equal(versionMatches(full, target), true)
  for (const key of ['build', 'apiBuild', 'overlaySha', 'apiOverlaySha']) {
    assert.equal(versionMatches({ ...full, [key]: 'f'.repeat(40) }, target), false)
  }
})

test('attestTarget verifies open #3333 issue and exact 4-field serving version before credentials', async () => {
  const ok = await attestTarget({
    env: baseEnv(),
    fetchImpl: async url => {
      if (String(url).includes('/issues/3333')) {
        return Response.json({ number: ISSUE_NUMBER, state: 'open' })
      }
      return Response.json({ build: BUILD_SHA, apiBuild: BUILD_SHA, overlaySha: OVERLAY_SHA, apiOverlaySha: OVERLAY_SHA })
    },
  })
  assert.equal(ok.status, 'ready')
  assert.equal(ok.issue, 3333)
  assert.equal(ok.liveVersion.overlaySha, OVERLAY_SHA)

  await assert.rejects(
    attestTarget({
      env: baseEnv(),
      fetchImpl: async url =>
        String(url).includes('/issues/3333')
          ? Response.json({ number: 3333, state: 'closed' })
          : Response.json({ build: BUILD_SHA, apiBuild: BUILD_SHA, overlaySha: OVERLAY_SHA, apiOverlaySha: OVERLAY_SHA }),
    }),
    /issue_not_open/,
  )

  await assert.rejects(
    attestTarget({
      env: baseEnv(),
      fetchImpl: async url =>
        String(url).includes('/issues/3333')
          ? Response.json({ number: 3333, state: 'open' })
          : Response.json({ build: BUILD_SHA, apiBuild: BUILD_SHA, overlaySha: '0'.repeat(40), apiOverlaySha: OVERLAY_SHA }),
    }),
    /version_mismatch/,
  )
})

test('assertCleanReport rejects leaked emails, passwords, cookies, bearer tokens, and raw IDs', () => {
  assert.equal(assertCleanReport({ status: 'pass', ownerHash: EXPECTED_OWNER_HASH, teamHash: EXPECTED_TEAM_HASH }, ['secret-pass']), true)
  for (const [label, payload, forbidden] of [
    ['literal email', { detail: 'someone+mikka-smoke@example.com' }, ['someone+mikka-smoke@example.com']],
    ['literal password', { detail: 'my-secret-pw' }, ['my-secret-pw']],
    ['raw owner id', { detail: 'usr_abc12345' }, ['usr_abc12345']],
    ['set-cookie header', { detail: 'Set-Cookie: sid=1' }, []],
    ['bearer token', { detail: 'Bearer abcdef123456' }, []],
    ['github pat', { detail: 'ghp_1234567890abcdef' }, []],
  ]) {
    assert.throws(() => assertCleanReport(payload, forbidden), /report_secret_leak/, label)
  }
})

test('runComposerAcceptance fails closed when version mismatches before auth and cleans up cleanly', async () => {
  const report = await runComposerAcceptance({
    env: baseEnv({ SMOKE_OWNER_EMAIL: 'owner+mikka-smoke@example.test', SMOKE_OWNER_PASSWORD: 'fixture-password-123' }),
    fetchImpl: async () => Response.json({ build: '0'.repeat(40), apiBuild: BUILD_SHA, overlaySha: OVERLAY_SHA, apiOverlaySha: OVERLAY_SHA }),
  })
  assert.equal(report.overallStatus, 'fail')
  assert.equal(report.checks.P1.status, 'fail')
  assert.equal(report.checks.P1.code, 'version_mismatch_before')
  assert.equal(report.cleanup.cleanupSucceeded, true)
})

test('composer-production-acceptance.yml satisfies all workflow CI policy invariants', async () => {
  const raw = await readFile(new URL('../../.github/workflows/composer-production-acceptance.yml', import.meta.url), 'utf8')
  const doc = yaml.load(raw)
  assert.equal(doc.on.pull_request, undefined, 'must not trigger on pull_request (ci-docs-only budget)')
  assert.ok(doc.on.workflow_dispatch?.inputs?.application_sha?.required)
  assert.ok(doc.on.workflow_dispatch?.inputs?.overlay_sha?.required)
  const job = doc.jobs.acceptance
  assert.equal(job.concurrency.group, 'production-smoke-owner-acceptance')
  assert.equal(job.concurrency['cancel-in-progress'], false)
  assert.equal(job.concurrency.queue, 'max')
  assert.match(job.if, /github\.repository_id == '1427517699'/)
  assert.match(job.if, /github\.ref == 'refs\/heads\/main'/)
  assert.match(job.if, /github\.event_name == 'workflow_dispatch'/)
  assert.equal(job.permissions.contents, 'read')
  assert.equal(job.permissions['id-token'], 'write')
  assert.equal(job.permissions.issues, 'read')
  const stepRuns = job.steps.map(s => s.run ?? '')
  const aptIdx = stepRuns.findIndex(r => r.includes('scripts/ci/apt-mirrors.mjs'))
  const pwIdx = stepRuns.findIndex(r => r.includes('playwright install --with-deps'))
  const attestIdx = stepRuns.findIndex(r => r.includes('composer-production.mjs --attest'))
  const secretIdx = job.steps.findIndex(s => String(s.uses ?? '').startsWith('Infisical/secrets-action@'))
  assert.ok(aptIdx >= 0 && pwIdx > aptIdx, 'apt-mirrors must precede playwright install --with-deps')
  assert.ok(attestIdx > pwIdx && secretIdx > attestIdx, 'offline guards, browser install, and version attestation must precede Infisical OIDC')
})

test('evaluateP7Pass refuses vacuous pass when branchButtonVisible or codingMenuHasForkAndSide is false', () => {
  const full = {
    httpControlsOk: true,
    rpcControlsOk: true,
    codingMenuHasForkAndSide: true,
    branchButtonVisible: true,
    forkDialogOpenCancelOk: true,
    forkMutationsSent: 0,
  }
  assert.equal(evaluateP7Pass(full), true)
  assert.equal(evaluateP7Pass({ ...full, branchButtonVisible: false }), false)
  assert.equal(evaluateP7Pass({ ...full, forkDialogOpenCancelOk: false }), false)
  assert.equal(evaluateP7Pass({ ...full, codingMenuHasForkAndSide: false }), false)
  assert.equal(evaluateP7Pass({ ...full, forkMutationsSent: 1 }), false)
})

test('rankCodingThreadCandidates prioritizes succeeded threads with prompt/reply and filters invalid entries', () => {
  const idA = '11111111-1111-4111-8111-111111111111'
  const idB = '22222222-2222-4222-8222-222222222222'
  const idC = '33333333-3333-4333-8333-333333333333'
  const issue = '44444444-4444-4444-8444-444444444444'
  const ranked = rankCodingThreadCandidates([
    { kind: 'chat', id: idA, issueId: issue, runStatus: 'succeeded', asked: 'chat' },
    { kind: 'run', id: idA, issueId: issue, runStatus: 'failed', asked: '' },
    { kind: 'run', id: idB, issueId: issue, runStatus: 'succeeded', asked: 'fix bug' },
    { kind: 'run', id: idC, issueId: issue, runStatus: 'succeeded', asked: '' },
  ])
  assert.deepEqual(ranked.map(item => item.id), [idB, idC, idA])
})

test('evaluateP6MachineContract enforces non-vacuous dialog & write-cap checks for both paid and plan-capped workspaces', () => {
  const paid = {
    machineOptionsShapeOk: true,
    invalidMachineRejected: true,
    optionCount: 3,
    planCapWriteRejected: false,
    machineDialogOk: true,
  }
  assert.equal(evaluateP6MachineContract(paid), true)
  assert.equal(evaluateP6MachineContract({ ...paid, machineDialogOk: false }), false)
  assert.equal(evaluateP6MachineContract({ ...paid, invalidMachineRejected: false }), false)

  const planCapped = {
    machineOptionsShapeOk: true,
    invalidMachineRejected: true,
    optionCount: 0,
    planCapWriteRejected: true,
    machineDialogOk: true,
  }
  assert.equal(evaluateP6MachineContract(planCapped), true)
  assert.equal(evaluateP6MachineContract({ ...planCapped, planCapWriteRejected: false }), false)
  assert.equal(evaluateP6MachineContract({ ...planCapped, machineDialogOk: false }), false)
  assert.equal(evaluateP6MachineContract({ ...planCapped, machineOptionsShapeOk: false }), false)
})

test('withOversizedTempFile creates an exact-size sparse file and deletes temp dir on both return and throw', async () => {
  const { stat } = await import('node:fs/promises')
  const { dirname } = await import('node:path')
  let capturedPath = ''
  const observedSize = await withOversizedTempFile(26 * 1024 * 1024, async filePath => {
    capturedPath = filePath
    const info = await stat(filePath)
    return info.size
  })
  assert.equal(observedSize, 26 * 1024 * 1024)
  assert.ok(capturedPath.endsWith('/oversized-3333.txt'))
  await assert.rejects(stat(capturedPath), { code: 'ENOENT' })
  await assert.rejects(stat(dirname(capturedPath)), { code: 'ENOENT' })

  let failedPath = ''
  await assert.rejects(
    withOversizedTempFile(1024, async filePath => {
      failedPath = filePath
      throw new Error('simulated_probe_error')
    }),
    /simulated_probe_error/,
  )
  await assert.rejects(stat(failedPath), { code: 'ENOENT' })
})




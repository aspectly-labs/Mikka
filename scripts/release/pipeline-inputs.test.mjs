import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { artifactFor, baselineOrigin, checkedBuild, checkedRun, github, priorDeployment, readArtifactMembers, selectAutomaticCandidate, selectPipeline, selectPromotion, selectionDiagnostic, selectionError } from './pipeline-inputs.mjs'
import { migrationRoots } from './migration-inputs.mjs'
import { serviceDigest, serviceNames } from './service-builds.mjs'

const source = 'a'.repeat(40)
const repo = { id: 1427517699, full_name: 'alexj11324/Mikka', fork: false, private: false }
const producer = '.github/workflows/cloudflare-api-image.yml'
const run = () => ({ id: 101, run_attempt: 2, path: producer, event: 'push', status: 'completed',
  run_started_at: '2026-11-28T12:00:00Z',
  conclusion: 'success', head_sha: source, head_branch: 'main', actor: { id: 183887963 },
  triggering_actor: { id: 183887963 }, repository: repo, head_repository: repo })
const event = original => ({ action: 'completed', repository: repo, workflow_run: structuredClone(original) })
const execution = (minute = 1, hour = 12) => ({ started_at: `2026-11-28T${hour}:${String(minute).padStart(2, '0')}:00Z`,
  completed_at: `2026-11-28T${hour}:${String(minute).padStart(2, '0')}:30Z` })

function manifestFixture(commit = source, legacy = false) {
  const digest = 'sha256:' + 'b'.repeat(64)
  const manifest = { version: 1, sourceCommit: commit, overlayCommit: commit,
    services: Object.fromEntries(serviceNames.map(name => {
      const worker = ['web', 'world'].includes(name)
      const service = { kind: worker ? 'worker' : 'container', contextDigest: digest, sourceCommit: commit,
        overlayCommit: ['api', 'web'].includes(name) ? commit : null, reused: false,
        build: { runId: '101', runAttempt: '2', artifactId: '301', workflow: 'cloudflare-api-image.yml' },
        artifacts: { worker: { digest, path: 'workers/' + name + '.mjs' } },
        ...(!worker ? { image: 'registry.cloudflare.com/' + 'c'.repeat(32) + '/mikka-' + name + '@' + digest,
          imageDigest: digest, localImageId: digest } : {}) }
      return [name, { ...service, digest: serviceDigest(service) }]
    })), migrations: { version: 3, contextDigest: digest, files: ['drizzle/20261120000000_initial.sql'],
      execution: { entrypoint: 'scripts/migrate.mjs', contextDigest: digest, files: [...migrationRoots].sort(),
        runtime: { imports: [], lockfileVersion: '9.0', nodeMajor: 24, packages: [] } } } }
  if (legacy) { delete manifest.migrations.version; delete manifest.migrations.execution }
  return manifest
}

test('the completed main push selects only the latest queued source, without rewriting workflow identity', () => {
  const original = run()
  assert.equal(selectAutomaticCandidate(event(original), original, source), 'selected')
  assert.equal(selectAutomaticCandidate(event(original), original, 'b'.repeat(40)), 'superseded')
  const forged = event(original)
  forged.workflow_run.run_attempt = 1
  assert.throws(() => selectAutomaticCandidate(forged, original, source))
})

test('a trusted rebuild of main is a CI build of its commit; other dispatches of the producer are not', async t => {
  const releaseBot = { id: 359292689, login: 'mikka-aspectly-labs[bot]' }
  const rebuild = { ...run(), run_attempt: 1, event: 'workflow_dispatch', actor: releaseBot, triggering_actor: releaseBot }
  assert.equal(checkedBuild(rebuild), rebuild)
  assert.equal(selectAutomaticCandidate(event(rebuild), rebuild, source), 'selected')
  assert.equal(selectAutomaticCandidate(event(rebuild), rebuild, 'b'.repeat(40)), 'superseded')
  const owner = { id: 183887963, login: 'alexj11324' }, devin = { id: 158243242, login: 'devin-ai-integration[bot]' }
  for (const actor of [owner, devin]) assert.equal(checkedBuild({ ...rebuild, actor, triggering_actor: actor }).actor, actor)
  for (const patch of [{ run_attempt: 2 }, { actor: { id: 37929162, login: 'mergify[bot]' }, triggering_actor: { id: 37929162, login: 'mergify[bot]' } },
    { triggering_actor: { id: 7, login: 'outsider' } }, { actor: { id: 359292689, login: 'renamed' } }, { head_branch: 'feature' },
    { path: '.github/workflows/other.yml' }, { conclusion: 'failure' }, { head_repository: { ...repo, fork: true } }])
    assert.throws(() => checkedBuild({ ...rebuild, ...patch }), undefined, JSON.stringify(patch))
  // The completion of the owner's legacy API image publication (a dispatch with no release manifest) stages nothing.
  const directory = await mkdtemp(join(tmpdir(), 'mikka-legacy-dispatch-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const legacy = { ...rebuild, id: 102, actor: owner, triggering_actor: owner }
  const env = { GITHUB_REPOSITORY: repo.full_name, GITHUB_REPOSITORY_ID: String(repo.id), GITHUB_REPOSITORY_OWNER_ID: '183887963',
    GITHUB_REF: 'refs/heads/main', GITHUB_ACTOR_ID: '183887963', GITHUB_ACTOR: 'alexj11324', GITHUB_TRIGGERING_ACTOR: 'alexj11324',
    GITHUB_EVENT_NAME: 'workflow_run', GITHUB_EVENT_PATH: join(directory, 'event.json'), RUNNER_TEMP: directory, GITHUB_ENV: join(directory, 'env') }
  await writeFile(env.GITHUB_EVENT_PATH, JSON.stringify(event(legacy)))
  const api = async path => {
    if (path.includes('/runs/102/artifacts?')) return { total_count: 1, artifacts: [{ id: 9, name: 'api-image-receipt-102-1', expired: false }] }
    assert.fail('A legacy dispatch must not be read further: ' + path)
  }
  assert.deepEqual(await selectPipeline({ env, api }), { status: 'not-a-release', source })
  // A rebuild completion is admitted for the release bot; an untrusted actor is refused before any read.
  for (const actor of [{ GITHUB_ACTOR_ID: '7', GITHUB_ACTOR: 'outsider', GITHUB_TRIGGERING_ACTOR: 'outsider' },
    { GITHUB_ACTOR_ID: '359292689', GITHUB_ACTOR: 'mikka-aspectly-labs[bot]', GITHUB_TRIGGERING_ACTOR: 'outsider' }])
    await assert.rejects(selectPipeline({ env: { ...env, ...actor }, api: async () => assert.fail('no read') }), /pipeline_actor_untrusted/)
})

for (const bot of [{ id: 118344674, login: 'github-merge-queue[bot]' }, { id: 37929162, login: 'mergify[bot]' }])
test(`${bot.login} provenance is accepted only on automatic main runs with both bot identifiers`, () => {
  const original = { ...run(), actor: bot, triggering_actor: bot }
  assert.equal(selectAutomaticCandidate(event(original), original, source), 'selected')
  const rerun = { ...original, triggering_actor: { id: 183887963, login: 'alexj11324' } }
  assert.equal(selectAutomaticCandidate(event(rerun), rerun, source), 'selected')
  for (const change of [{ conclusion: 'failure' }, { status: 'in_progress' }, { event: 'pull_request' },
    { event: 'merge_group' }, { head_branch: 'feature' }, { head_repository: { ...repo, fork: true } },
    { repository: { ...repo, id: 7 } }, { path: '.github/workflows/other.yml' }]) {
    const forged = { ...original, ...change }
    assert.throws(() => selectAutomaticCandidate(event(forged), forged, source))
  }
  const deployed = { ...original, path: '.github/workflows/cloudflare-app-deploy.yml', event: 'workflow_run' }
  assert.equal(checkedRun(deployed, deployed.path, { automaticDeployment: true }).id, 101)
  assert.equal(checkedRun({ ...deployed, triggering_actor: rerun.triggering_actor }, deployed.path, { automaticDeployment: true }).id, 101)
  assert.throws(() => checkedRun(deployed, deployed.path))
  for (const actor of [{ ...bot, id: 7 }, { ...bot, login: 'outsider' }, { login: bot.login }, undefined]) {
    for (const field of ['actor', 'triggering_actor']) {
      const forged = { ...original, [field]: actor }
      assert.throws(() => selectAutomaticCandidate(event(forged), forged, source))
    }
  }
  // Dispatch is open to any repo writer: a bot-dispatched run passes the actor
  // check on every workflow path; event mismatches still throw.
  for (const path of [producer, '.github/workflows/cloud-services-ci.yml', '.github/workflows/cloudflare-app-deploy.yml'])
    assert.equal(checkedRun({ ...original, path, event: 'workflow_dispatch' }, path).id, 101)
  assert.throws(() => checkedRun({ ...original, path: producer, event: 'workflow_dispatch' }, producer, { event: 'push' }))
})

test('Mergify attempts cannot be mixed with other automation or re-run another actor\'s publication', () => {
  const bot = { id: 37929162, login: 'mergify[bot]' }, queue = { id: 118344674, login: 'github-merge-queue[bot]' }
  const owner = { id: 183887963, login: 'alexj11324' }
  for (const [actor, triggering_actor] of [[bot, queue], [queue, bot], [owner, bot],
    [bot, { ...owner, login: 'outsider' }], [bot, { id: owner.id }]]) {
    const original = { ...run(), actor, triggering_actor }
    assert.throws(() => selectAutomaticCandidate(event(original), original, source))
    const staged = { ...original, path: '.github/workflows/cloudflare-app-deploy.yml', event: 'workflow_run' }
    assert.throws(() => checkedRun(staged, staged.path, { automaticDeployment: true }))
  }
})

test('merge queue identity cannot select a manual stage or rollback, and an unknown actor cannot promote', async () => {
  const env = { GITHUB_REPOSITORY: repo.full_name, GITHUB_REPOSITORY_ID: '1427517699', GITHUB_REPOSITORY_OWNER_ID: '183887963',
    GITHUB_REF: 'refs/heads/main', GITHUB_ACTOR_ID: '118344674', GITHUB_ACTOR: 'github-merge-queue[bot]' }
  const api = async () => assert.fail('Untrusted selection must not read GitHub')
  for (const phase of ['pipeline-stage', 'pipeline-rollback'])
    await assert.rejects(selectPipeline({ env: { ...env, GITHUB_EVENT_NAME: 'workflow_dispatch', MIKKA_DEPLOYMENT_PHASE: phase }, api }))
  await assert.rejects(selectPromotion({ env: { ...env, GITHUB_EVENT_NAME: 'workflow_run', GITHUB_ACTOR_ID: '1', GITHUB_ACTOR: 'someone' }, api }),
    /pipeline_actor_untrusted/)
  await assert.rejects(selectPromotion({ env: { ...env, GITHUB_EVENT_NAME: 'workflow_run', GITHUB_ACTOR: 'other-bot' }, api }),
    /pipeline_actor_untrusted/)
})

test('Mergify cannot initiate production promotion even before policy or artifact reads', async () => {
  const env = { GITHUB_REPOSITORY: repo.full_name, GITHUB_REPOSITORY_ID: String(repo.id), GITHUB_REPOSITORY_OWNER_ID: '183887963',
    GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'workflow_dispatch', MIKKA_DEPLOYMENT_PHASE: 'pipeline-promote',
    GITHUB_ACTOR_ID: '37929162', GITHUB_ACTOR: 'mergify[bot]', GITHUB_TRIGGERING_ACTOR: 'mergify[bot]',
    GITHUB_RUN_ID: '201', GITHUB_RUN_ATTEMPT: '1', INPUT_PIPELINE_RUN: '199', INPUT_PROMOTE_SOURCE: source,
    GITHUB_SHA: source, GITHUB_WORKFLOW_SHA: source,
    GITHUB_WORKFLOW_REF: repo.full_name + '/.github/workflows/cloudflare-app-deploy.yml@refs/heads/main' }
  const api = async () => assert.fail('Mergify promotion must not read GitHub')
  await assert.rejects(selectPromotion({ env, api }), /pipeline_actor_untrusted/)
  for (const triggering of ['mergify[bot]', 'alexj11324']) {
    const automatic = { ...env, GITHUB_EVENT_NAME: 'workflow_run', GITHUB_TRIGGERING_ACTOR: triggering,
      INPUT_STAGE_ARTIFACT: '203', INPUT_OPERATIONS_SOURCE: source }
    await assert.rejects(selectPromotion({ env: automatic, api }), /pipeline_actor_untrusted/)
  }
})

test('failed builds, fork PRs, branches and different actors never become deployable candidates', () => {
  for (const change of [
    { conclusion: 'failure' }, { status: 'in_progress' }, { event: 'pull_request' },
    { head_branch: 'feature' }, { head_repository: { ...repo, fork: true } },
    { repository: { ...repo, private: true } }, { actor: { id: 123 } },
    { triggering_actor: { id: 123 } }, { path: '.github/workflows/other.yml' },
  ]) {
    const original = { ...run(), ...change }
    assert.throws(() => selectAutomaticCandidate(event(original), original, source))
  }
  assert.equal(checkedRun(run(), producer, { event: 'push' }).id, 101)
})

test('a failed stage blocks the next writer while a completed rollback restores its previous origin', () => {
  const origin = { runId: '101', runAttempt: '2', artifactId: '301' }
  const previousOrigin = { runId: '99', runAttempt: '1', artifactId: '299' }
  const summary = { version: 1, target: 'staging', status: 'passed', verification: { status: 'pass' }, origin, previousOrigin }
  assert.deepEqual(baselineOrigin(summary), origin)
  assert.throws(() => baselineOrigin({ ...summary, status: 'failed' }), /requires_recovery/)
  assert.throws(() => baselineOrigin({ ...summary, verification: { status: 'fail' } }))
  assert.deepEqual(baselineOrigin({ ...summary, status: 'failed', rollback: { status: 'passed' } }), previousOrigin)
  assert.equal(baselineOrigin({ ...summary, previousOrigin: null, rollback: { status: 'passed' } }), null)
  for (const failedStep of ['artifacts', 'existing-resources']) {
    assert.deepEqual(baselineOrigin({ ...summary, status: 'failed', failedStep }), previousOrigin)
    assert.equal(baselineOrigin({ ...summary, target: 'production', status: 'failed', failedStep, previousOrigin: null }, 'production'), null)
    assert.throws(() => baselineOrigin({ ...summary, status: 'failed', failedStep, rollback: { status: 'failed' } }), /requires_recovery/)
    assert.throws(() => baselineOrigin({ ...summary, status: 'failed', failedStep, admission: 'rejected' }), /requires_recovery/)
  }
  for (const failedStep of ['migrations', 'api', 'manifest-readback', 'production-probes', 'staging-probes', undefined])
    assert.throws(() => baselineOrigin({ ...summary, status: 'failed', failedStep }), /requires_recovery/)
  assert.throws(() => baselineOrigin({ ...summary, target: 'staging' }, 'production'))
  assert.deepEqual(baselineOrigin({ ...summary, target: 'production' }, 'production'), origin)
})

test('artifact selection requires the original attempt, complete provenance, immutable digest and unexpired bytes', () => {
  const original = run()
  const artifact = { id: 301, name: 'release-manifest-101-2', expired: false, size_in_bytes: 100,
    digest: 'sha256:' + 'c'.repeat(64), workflow_run: { id: 101, head_sha: source, head_branch: 'main',
      repository_id: 1427517699, head_repository_id: 1427517699 } }
  assert.equal(artifactFor(original, [artifact], 'release-manifest'), artifact)
  for (const changes of [{ expired: true }, { name: 'release-manifest-101-1' }, { digest: null },
    { workflow_run: { ...artifact.workflow_run, head_sha: 'b'.repeat(40) } },
    { workflow_run: { ...artifact.workflow_run, head_repository_id: 1 } }]) {
    assert.throws(() => artifactFor(original, [{ ...artifact, ...changes }], 'release-manifest'))
  }
  assert.throws(() => artifactFor(original, [artifact, artifact], 'release-manifest'))
})

test('a rerun that fails before its writer cannot hide an earlier partial deployment, including its own prior attempt', async () => {
  const original = { ...run(), path: '.github/workflows/cloudflare-app-deploy.yml', event: 'workflow_run',
    conclusion: 'failure', run_attempt: 1 }
  const latest = { ...original, run_attempt: 2 }
  const summary = { version: 1, target: 'staging', status: 'failed',
    deployment: { runId: '101', runAttempt: '1' }, origin: { runId: '100', runAttempt: '1', artifactId: '299' } }
  const bytes = execFileSync('python3', ['-c',
    'import io,sys,zipfile\nb=io.BytesIO()\nwith zipfile.ZipFile(b,"w") as z: z.writestr("pipeline-summary.json",sys.argv[1])\nsys.stdout.buffer.write(b.getvalue())', JSON.stringify(summary)])
  const artifact = { id: 301, name: 'deploy-pipeline-101-1', expired: false, size_in_bytes: bytes.length,
    digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
    workflow_run: { id: 101, head_sha: source, head_branch: 'main', repository_id: repo.id, head_repository_id: repo.id } }
  for (const currentRun of ['200', '101']) {
    const calls = []
    const api = async path => {
      calls.push(path)
      if (path.includes('actions/workflows/')) return { total_count: 1,
        workflow_runs: [{ ...latest, ...(currentRun === '101' ? { status: 'in_progress', conclusion: null } : {}) }] }
      if (path.endsWith('/attempts/1')) return original
      if (path.includes('/attempts/2/jobs?')) return { total_count: 1, jobs: [{ id: 402, name: 'pipeline',
        status: 'completed', conclusion: 'failure', steps: [
          { name: 'Preflight migration identity before product code and credentials', status: 'completed', conclusion: 'failure' },
          { name: 'Deploy and verify staged service manifest', conclusion: 'skipped' },
        ] }] }
      if (path.includes('/attempts/1/jobs?')) return { total_count: 1, jobs: [{ id: 401, name: 'pipeline',
        status: 'completed', conclusion: 'failure', steps: [{ ...execution(), name: 'Deploy and verify staged service manifest', conclusion: 'failure' }] }] }
      if (path.includes('/runs/101/artifacts?')) return { total_count: 1, artifacts: [artifact] }
      if (path.endsWith('/artifacts/301/zip')) return bytes
      if (path.endsWith('/jobs/401/logs')) return Buffer.from('Artifact deploy-pipeline-101-1.zip successfully finalized.\nArtifact ID 301')
      assert.fail('Unexpected metadata request: ' + path)
    }
    const prior = await priorDeployment(api, currentRun)
    assert.equal(prior.run.run_attempt, 1)
    assert.deepEqual(prior.summary, summary)
    assert.throws(() => baselineOrigin(prior.summary), /requires_recovery/)
    assert.equal(calls.some(path => path.includes('/attempts/2/jobs?')), currentRun !== '101')
  }
})

test('a re-run that erased an earlier attempt\'s deployment receipt fails closed and names the recovery', async () => {
  const original = { ...run(), path: '.github/workflows/cloudflare-app-deploy.yml', event: 'workflow_run',
    conclusion: 'failure', run_attempt: 1 }
  const latest = { ...original, run_attempt: 2 }
  const expected = { '101': /pipeline_rerun_after_deploy_refused/, '200': /pipeline_rerun_erased_receipt_requires_recovery/ }
  for (const currentRun of ['200', '101']) {
    const api = async path => {
      if (path.includes('actions/workflows/')) return { total_count: 1,
        workflow_runs: [{ ...latest, ...(currentRun === '101' ? { status: 'in_progress', conclusion: null } : {}) }] }
      if (path.endsWith('/attempts/1')) return original
      if (path.includes('/attempts/2/jobs?')) return { total_count: 1, jobs: [{ id: 402, name: 'pipeline',
        status: 'completed', conclusion: 'failure', steps: [{ name: 'Deploy and verify staged service manifest', conclusion: 'skipped' }] }] }
      if (path.includes('/attempts/1/jobs?')) return { total_count: 1, jobs: [{ id: 401, name: 'pipeline',
        status: 'completed', conclusion: 'failure', steps: [{ ...execution(), name: 'Deploy and verify staged service manifest', conclusion: 'failure' }] }] }
      // GitHub deletes the re-run job's earlier artifacts; the run lists none.
      if (path.includes('/runs/101/artifacts?')) return { total_count: 0, artifacts: [] }
      assert.fail('Unexpected metadata request: ' + path)
    }
    await assert.rejects(priorDeployment(api, currentRun), expected[currentRun])
  }
  // A single-attempt run whose receipt is missing keeps the original error.
  const single = async path => {
    if (path.includes('actions/workflows/')) return { total_count: 1, workflow_runs: [original] }
    if (path.includes('/attempts/1/jobs?')) return { total_count: 1, jobs: [{ id: 401, name: 'pipeline',
      status: 'completed', conclusion: 'failure', steps: [{ ...execution(), name: 'Deploy and verify staged service manifest', conclusion: 'failure' }] }] }
    if (path.includes('/runs/101/artifacts?')) return { total_count: 0, artifacts: [] }
    assert.fail('Unexpected metadata request: ' + path)
  }
  await assert.rejects(priorDeployment(single, '200'), /pipeline_original_artifact_required/)
})

test('a Deploy step that failed before its first receipt is skipped, but a printed summary still blocks', async () => {
  const zip = members => execFileSync('python3', ['-c',
    'import io,sys,json,zipfile\nb=io.BytesIO()\nwith zipfile.ZipFile(b,"w") as z:\n  for k,v in json.loads(sys.argv[1]).items(): z.writestr(k,v)\nsys.stdout.buffer.write(b.getvalue())',
    JSON.stringify(members)])
  const failed = { ...run(), id: 202, path: '.github/workflows/cloudflare-app-deploy.yml', event: 'workflow_run', conclusion: 'failure', run_attempt: 1 }
  const older = { ...failed, id: 201 }
  const summary = { version: 1, target: 'staging', status: 'failed', rollback: { status: 'passed' }, previousOrigin: null,
    deployment: { runId: '201', runAttempt: '1' }, origin: { runId: '100', runAttempt: '1', artifactId: '299' } }
  const empty = zip({ 'release-manifest.json': JSON.stringify(manifestFixture()) })
  const full = zip({ 'pipeline-summary.json': JSON.stringify(summary) })
  const artifactOf = (id, runId, bytes) => ({ id, name: `deploy-pipeline-${runId}-1`, expired: false, size_in_bytes: bytes.length,
    digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
    workflow_run: { id: runId, head_sha: source, head_branch: 'main', repository_id: repo.id, head_repository_id: repo.id } })
  for (const printed of [false, true]) {
    const api = async path => {
      if (path.includes('actions/workflows/')) return { total_count: 2, workflow_runs: [failed, older] }
      const id = path.includes('/runs/202/') ? 202 : 201
      if (path.includes('/attempts/1/jobs?')) return { total_count: 1, jobs: [{ id: id + 300, name: 'pipeline', status: 'completed',
        conclusion: 'failure', steps: [{ ...execution(id === 202 ? 2 : 1), name: 'Deploy and verify staged service manifest', status: 'completed', conclusion: 'failure' }] }] }
      if (path.includes('/runs/202/artifacts?')) return { total_count: 1, artifacts: [artifactOf(402, 202, empty)] }
      if (path.includes('/runs/201/artifacts?')) return { total_count: 1, artifacts: [artifactOf(401, 201, full)] }
      if (path.endsWith('/artifacts/402/zip')) return empty
      if (path.endsWith('/artifacts/401/zip')) return full
      if (path.endsWith('/jobs/502/logs')) return Buffer.from((printed ? 'MIKKA_DEPLOYMENT_PIPELINE={}\n' : '')
        + 'Artifact deploy-pipeline-202-1.zip successfully finalized.\nArtifact ID 402')
      if (path.endsWith('/jobs/501/logs')) return Buffer.from('Artifact deploy-pipeline-201-1.zip successfully finalized.\nArtifact ID 401')
      assert.fail('Unexpected metadata request: ' + path)
    }
    if (printed) await assert.rejects(priorDeployment(api, '300'), /pipeline_deployment_summary_missing/)
    else {
      const prior = await priorDeployment(api, '300')
      assert.equal(prior.run.id, 201)
      assert.equal(baselineOrigin(prior.summary), null)
    }
  }
})

test('an executed deployment cannot use a forged admission report to hide a partial release', async () => {
  for (const target of ['staging', 'production']) for (const status of ['failed', 'passed']) {
    const original = { ...run(), id: 201, path: '.github/workflows/cloudflare-app-deploy.yml', event: 'workflow_run',
      conclusion: 'failure', run_attempt: 1 }
    const summary = { version: 1, target, status, admission: 'rejected', failedStep: 'migration-identity',
      failureCode: 'migration_execution_changed', sourceCommit: source, previousSourceCommit: null,
      manifestSha256: 'b'.repeat(64), changedServices: [], retainedServices: [], services: {}, productionPromoted: false,
      origin: { source, runId: '101', runAttempt: '2', artifactId: '301', event: 'push', archiveSha256: 'c'.repeat(64) },
      previousOrigin: null, deployment: { runId: '201', runAttempt: '1', driverSource: source, operationsSource: 'd'.repeat(40) },
      operationsQualification: { runId: '301', runAttempt: '1', artifactId: '302', privateSource: 'e'.repeat(40) },
      ...(status === 'passed' ? { verification: { status: 'pass' } } : {}) }
    const bytes = execFileSync('python3', ['-c',
      'import io,sys,zipfile\nb=io.BytesIO()\nwith zipfile.ZipFile(b,"w") as z: z.writestr("pipeline-summary.json",sys.argv[1])\nsys.stdout.buffer.write(b.getvalue())', JSON.stringify(summary)])
    const prefix = target === 'production' ? 'deploy-production' : 'deploy-pipeline'
    const artifact = { id: 401, name: `${prefix}-201-1`, expired: false, size_in_bytes: bytes.length,
      digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
      workflow_run: { id: 201, head_sha: source, head_branch: 'main', repository_id: repo.id, head_repository_id: repo.id } }
    const calls = []
    const api = async path => {
      calls.push(path)
      if (path.includes('actions/workflows/')) return { total_count: 2, workflow_runs: [original, { ...original, id: 199 }] }
      if (path.includes('/runs/201/attempts/1/jobs?')) return { total_count: 1, jobs: [{ id: 402,
        name: target === 'production' ? 'pipeline-production' : 'pipeline', status: 'completed', conclusion: 'failure',
        steps: [{ ...execution(), name: target === 'production' ? 'Promote and verify the staged service manifest' : 'Deploy and verify staged service manifest',
          status: 'completed', conclusion: 'failure' }] }] }
      if (path.includes('/runs/201/artifacts?')) return { total_count: 1, artifacts: [artifact] }
      if (path.endsWith('/artifacts/401/zip')) return bytes
      if (path.endsWith('/jobs/402/logs')) return Buffer.from(`MIKKA_DEPLOYMENT_PIPELINE=${JSON.stringify(summary)}\nArtifact ${artifact.name}.zip successfully finalized.\nArtifact ID 401`)
      assert.fail('A forged admission reached older history: ' + path)
    }
    await assert.rejects(priorDeployment(api, '300', undefined, target), /requires_recovery/)
    assert.equal(calls.some(path => path.includes('/runs/199/')), false)
  }
})

test('archive bytes are authenticated and traversal, duplicate members and unexpected private files are rejected', () => {
  const zip = names => execFileSync('python3', ['-c',
    'import io,sys,zipfile,json\nb=io.BytesIO()\nwith zipfile.ZipFile(b,"w") as z:\n for name in json.loads(sys.argv[1]): z.writestr(name,"{\\"version\\":1}")\nsys.stdout.buffer.write(b.getvalue())', JSON.stringify(names)], { stdio: ['ignore', 'pipe', 'pipe'] })
  const metadata = bytes => ({ size_in_bytes: bytes.length, digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex') })
  const good = zip(['release-manifest.json'])
  assert.deepEqual(readArtifactMembers(good, metadata(good)), { 'release-manifest.json': { version: 1 } })
  assert.throws(() => readArtifactMembers(good, { ...metadata(good), digest: 'sha256:' + '0'.repeat(64) }))
  for (const names of [['../release-manifest.json'], ['release-manifest.json', 'release-manifest.json'], ['private-receipt.json']]) {
    const bytes = zip(names)
    assert.throws(() => readArtifactMembers(bytes, metadata(bytes)), /pipeline_artifact_format_invalid/)
  }
})

test('automatic, manual staging and production candidate selection require migration execution v3 before further requests', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'mikka-migration-candidate-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const env = { GITHUB_REPOSITORY: repo.full_name, GITHUB_REPOSITORY_ID: '1427517699', GITHUB_REPOSITORY_OWNER_ID: '183887963', GITHUB_REF: 'refs/heads/main', GITHUB_ACTOR_ID: '183887963',
    GITHUB_EVENT_NAME: 'workflow_run', GITHUB_EVENT_PATH: join(directory, 'event.json'), RUNNER_TEMP: directory,
    GITHUB_RUN_ID: '201', GITHUB_RUN_ATTEMPT: '1', INPUT_STAGE_ARTIFACT: '401', INPUT_OPERATIONS_SOURCE: 'f'.repeat(40) }
  await writeFile(env.GITHUB_EVENT_PATH, JSON.stringify(event(run())))
  const manifest = manifestFixture()
  const old = structuredClone(manifest)
  delete old.migrations.version
  delete old.migrations.execution
  const incomplete = structuredClone(manifest)
  delete incomplete.migrations.execution
  const candidateApi = candidate => {
    const calls = []
    const bytes = execFileSync('python3', ['-c',
      'import io,sys,zipfile\nb=io.BytesIO()\nwith zipfile.ZipFile(b,"w") as z: z.writestr("release-manifest.json",sys.argv[1])\nsys.stdout.buffer.write(b.getvalue())', JSON.stringify(candidate)])
    const artifact = { id: 301, name: 'release-manifest-101-2', expired: false, size_in_bytes: bytes.length,
      digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
      workflow_run: { id: 101, head_sha: source, head_branch: 'main', repository_id: repo.id, head_repository_id: repo.id } }
    const api = async path => {
      calls.push(path)
      if (path.endsWith('/runs/101') || path.endsWith('/runs/101/attempts/2')) return run()
      if (path.includes('/runs/101/artifacts?')) return { total_count: 1, artifacts: [artifact] }
      if (path.endsWith('/artifacts/301/zip')) return bytes
      if (path.endsWith('/git/ref/heads/main')) return { object: { sha: 'd'.repeat(40) } }
      assert.fail('Candidate validation reached an unexpected request: ' + path)
    }
    return { api, calls }
  }
  for (const candidate of [old, incomplete]) {
    for (const selection of [
      api => selectPipeline({ env, api }),
      api => selectPipeline({ env: { ...env, GITHUB_EVENT_NAME: 'workflow_dispatch', MIKKA_DEPLOYMENT_PHASE: 'pipeline-stage', INPUT_RELEASE_RUN: '101',
        GITHUB_ACTOR: 'alexj11324', GITHUB_TRIGGERING_ACTOR: 'alexj11324' }, api }),
      api => selectPromotion({ env, api }),
    ]) {
      const { api, calls } = candidateApi(candidate)
      await assert.rejects(selection(api))
      assert.equal(calls.length, 3)
      assert.equal(calls.some(path => path.includes('mikka-cloud')), false)
    }
  }
  const valid = candidateApi(manifest)
  assert.equal((await selectPipeline({ env, api: valid.api })).status, 'superseded')
  assert.equal(valid.calls.length, 4)
})

test('original candidate ZIP runtime declarations are checked before private inputs or further selection', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'mikka-runtime-candidate-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const env = { GITHUB_REPOSITORY: repo.full_name, GITHUB_REPOSITORY_ID: String(repo.id), GITHUB_REPOSITORY_OWNER_ID: '183887963',
    GITHUB_REF: 'refs/heads/main', GITHUB_ACTOR_ID: '183887963', GITHUB_EVENT_NAME: 'workflow_run',
    GITHUB_EVENT_PATH: join(directory, 'event.json'), RUNNER_TEMP: directory,
    GITHUB_RUN_ID: '201', GITHUB_RUN_ATTEMPT: '1', INPUT_STAGE_ARTIFACT: '401', INPUT_OPERATIONS_SOURCE: 'f'.repeat(40) }
  await writeFile(env.GITHUB_EVENT_PATH, JSON.stringify(event(run())))
  const manifest = manifestFixture(), service = manifest.services.litellm
  service.workerRuntime = { version: 1, service: 'litellm', sourceCommit: service.sourceCommit,
    workerArtifact: { name: 'worker', ...service.artifacts.worker },
    compatibilityDate: '2026-11-01', compatibilityFlags: ['nodejs_compat'] }
  service.digest = serviceDigest(service)
  const candidateApi = candidate => {
    const calls = []
    const bytes = execFileSync('python3', ['-c',
      'import io,sys,zipfile\nb=io.BytesIO()\nwith zipfile.ZipFile(b,"w") as z: z.writestr("release-manifest.json",sys.argv[1])\nsys.stdout.buffer.write(b.getvalue())', JSON.stringify(candidate)])
    const artifact = { id: 301, name: 'release-manifest-101-2', expired: false, size_in_bytes: bytes.length,
      digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
      workflow_run: { id: 101, head_sha: source, head_branch: 'main', repository_id: repo.id, head_repository_id: repo.id } }
    const api = async path => {
      calls.push(path)
      if (path.endsWith('/runs/101') || path.endsWith('/runs/101/attempts/2')) return run()
      if (path.includes('/runs/101/artifacts?')) return { total_count: 1, artifacts: [artifact] }
      if (path.endsWith('/artifacts/301/zip')) return bytes
      if (path.endsWith('/git/ref/heads/main')) return { object: { sha: 'd'.repeat(40) } }
      assert.fail('Runtime candidate reached unexpected request: ' + path)
    }
    return { api, calls }
  }
  for (const mutate of [
    value => { value.services.litellm.workerRuntime = null },
    value => { value.services.litellm.workerRuntime.version = 2 },
    value => { value.services.litellm.workerRuntime.extra = true },
    value => { value.services.litellm.workerRuntime.sourceCommit = 'e'.repeat(40) },
    value => { value.services.litellm.workerRuntime.workerArtifact.digest = 'sha256:' + 'e'.repeat(64) },
    value => { value.services.api.workerRuntime = structuredClone(service.workerRuntime) },
  ]) {
    const candidate = structuredClone(manifest); mutate(candidate)
    for (const select of [
      api => selectPipeline({ env, api }),
      api => selectPipeline({ env: { ...env, GITHUB_EVENT_NAME: 'workflow_dispatch', MIKKA_DEPLOYMENT_PHASE: 'pipeline-stage', INPUT_RELEASE_RUN: '101',
        GITHUB_ACTOR: 'alexj11324', GITHUB_TRIGGERING_ACTOR: 'alexj11324' }, api }),
      api => selectPromotion({ env, api }),
    ]) {
      const { api, calls } = candidateApi(candidate)
      await assert.rejects(select(api), /Worker runtime/)
      assert.equal(calls.length, 3)
      assert.equal(calls.some(path => path.includes('mikka-cloud')), false)
    }
  }
  const valid = candidateApi(manifest)
  assert.equal((await selectPipeline({ env, api: valid.api })).status, 'superseded')
  assert.equal(valid.calls.length, 4)
})

// A promoter dispatches pipeline-stage on main with no release_run: the selector stages the CI build of
// the commit the run was dispatched at, exactly as the merge-triggered run would.
async function dispatchedStaging(t, change = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'mikka-dispatched-stage-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const env = { GITHUB_REPOSITORY: repo.full_name, GITHUB_REPOSITORY_ID: String(repo.id), GITHUB_REPOSITORY_OWNER_ID: '183887963',
    GITHUB_REF: 'refs/heads/main', GITHUB_SHA: source, GITHUB_ACTOR_ID: '183887963', GITHUB_ACTOR: 'alexj11324',
    GITHUB_TRIGGERING_ACTOR: 'alexj11324', GITHUB_EVENT_NAME: 'workflow_dispatch', MIKKA_DEPLOYMENT_PHASE: 'pipeline-stage',
    GITHUB_ENV: join(directory, 'env'), RUNNER_TEMP: directory, GITHUB_RUN_ID: '201', GITHUB_RUN_ATTEMPT: '1', ...change.env }
  const mergify = { id: 37929162, login: 'mergify[bot]' }
  const producer = { ...run(), ...(change.automatic && { actor: mergify, triggering_actor: mergify }), ...change.producerRun }
  if (change.automatic) {
    Object.assign(env, { GITHUB_EVENT_NAME: 'workflow_run', GITHUB_EVENT_PATH: join(directory, 'event.json'),
      GITHUB_ACTOR_ID: String(mergify.id), GITHUB_ACTOR: mergify.login, GITHUB_TRIGGERING_ACTOR: mergify.login })
    await writeFile(env.GITHUB_EVENT_PATH, JSON.stringify(event(producer)))
  }
  await writeFile(env.GITHUB_ENV, '')
  const bytes = zipped({ 'release-manifest.json': manifestFixture() })
  const artifact = { id: 301, name: 'release-manifest-101-2', expired: false, size_in_bytes: bytes.length,
    digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
    workflow_run: { id: 101, head_sha: source, head_branch: 'main', repository_id: repo.id, head_repository_id: repo.id } }
  const readQualification = qualificationRequests(change.qualifications ?? [qualificationFixture()], change.comparisons,
    change.qualificationRunTotal, change.qualificationHistoryPage)
  // A rebuild of the same commit with the current overlay pin, dispatched by the release bot.
  const releaseBot = { id: 359292689, login: 'mikka-aspectly-labs[bot]' }
  const rebuild = { ...run(), id: 102, run_attempt: 1, event: 'workflow_dispatch', actor: releaseBot, triggering_actor: releaseBot, ...change.rebuild }
  const rebuildArtifact = { ...artifact, id: 302, name: `release-manifest-102-${rebuild.run_attempt}`, workflow_run: { ...artifact.workflow_run, id: 102 } }
  const current = { ...run(), id: 201, run_attempt: 1, path: '.github/workflows/cloudflare-app-deploy.yml', event: env.GITHUB_EVENT_NAME,
    status: 'in_progress', conclusion: null }
  const calls = []
  const api = async path => {
    calls.push(path)
    if (path === 'alexj11324/Mikka/git/ref/heads/main') return { object: { sha: change.main ?? source } }
    if (path.includes('workflows/cloudflare-api-image.yml/runs?')) {
      assert.match(path, new RegExp(`branch=main&status=success&head_sha=${env.GITHUB_SHA}`))
      const runs = change.builds ?? [run()]
      return { total_count: runs.length, workflow_runs: runs }
    }
    if (path.endsWith('/runs/101/attempts/2') || path.endsWith('/runs/101')) return producer
    if (path.includes('/runs/101/artifacts?')) return { total_count: 1, artifacts: [artifact] }
    if (path.endsWith('/artifacts/301/zip')) return bytes
    if (path.endsWith(`/runs/102/attempts/${rebuild.run_attempt}`)) return rebuild
    if (path.includes('/runs/102/artifacts?')) return { total_count: 1, artifacts: change.rebuildManifest === false ? [] : [rebuildArtifact] }
    if (path.endsWith('/artifacts/302/zip')) return bytes
    if (path.includes('workflows/cloudflare-app-deploy.yml/runs?')) return { total_count: 1, workflow_runs: [current] }
    if (path.endsWith('mikka-cloud/git/ref/heads/main')) return { object: { sha: 'f'.repeat(40) } }
    const qualified = readQualification(path)
    if (qualified !== undefined) return qualified
    assert.fail('Unexpected dispatched staging request: ' + path)
  }
  return { env, api, calls, read: () => readFile(env.GITHUB_ENV, 'utf8') }
}

test('a dispatched pipeline-stage without release_run selects the CI build of the main commit it runs at', async t => {
  for (const env of [{}, { GITHUB_ACTOR_ID: '158243242', GITHUB_ACTOR: 'devin-ai-integration[bot]', GITHUB_TRIGGERING_ACTOR: 'devin-ai-integration[bot]' }]) {
    const f = await dispatchedStaging(t, { env })
    const result = await selectPipeline({ env: f.env, api: f.api })
    assert.equal(result.status, 'selected')
    assert.equal(result.source, source)
    assert.equal(result.releaseRun, '101')
    assert.equal(result.releaseAttempt, '2')
    const variables = Object.fromEntries((await f.read()).trim().split('\n').map(line => line.split('=')))
    assert.equal(variables.MIKKA_RELEASE_RUN_ID, '101')
    assert.equal(variables.MIKKA_PIPELINE_TARGET, 'staging')
  }
  // Main moved on while the run waited in the deployment queue: nothing is staged; the newer commit's own run stages it.
  const moved = await dispatchedStaging(t, { main: 'd'.repeat(40) })
  assert.deepEqual(await selectPipeline({ env: moved.env, api: moved.api }), { status: 'superseded', source })
  assert.equal(moved.calls.some(path => path.includes('cloudflare-api-image.yml')), false)
  assert.equal(await moved.read(), '')
})

const pinnedOperations = 'f'.repeat(40), offOps = 'b'.repeat(40), ancestorOps = 'c'.repeat(40), forkOps = 'd'.repeat(40)
const qualificationCompare = sha => `alexj11324/mikka-cloud/compare/${sha}...${pinnedOperations}?per_page=1`
const compare = (status, sha, fork, ahead_by, behind_by) => ({ status, base_commit: { sha }, merge_base_commit: { sha: fork }, ahead_by, behind_by })
const divergence = { [qualificationCompare(offOps)]: compare('diverged', offOps, forkOps, 14, 1) }
const uploadStart = 'With the provided path, there will be 1 file uploaded', multiFile = uploadStart.replace('1 file', '2 files')
const uploadGroup = ['##[group]Run actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02', '##[endgroup]']
const timestamped = lines => lines.map(line => '2026-12-01T10:00:00.0000000Z ' + line).join('\n')
const latestQualification = (options = {}) => qualificationFixture({ id: 502, artifactId: 602, ...options })
const listed = (q, patch) => ({ ...q.original, ...patch })
const running = { status: 'in_progress', conclusion: null }, qualificationOwner = { id: 183887963 }, outsider = { id: 17 }
const firstAttempt = /\/runs\/502\/attempts\/1$/, checkedArchive = /\/runs\/502\/artifacts\?/, expiredZip = /\/artifacts\/602\/zip$/
const olderRun = /\/runs\/501\//, artifactInventory = /\/runs\/(501|502)\/artifacts\?/
const rankRows = Array.from({ length: 100 }, (_, i) => ({ id: 7000 + i, name: `unrelated-${i}`, expired: false }))
const page = (key, total_count, rows) => ({ total_count, [key]: rows })
const filteredHistory = rows => (_page, path) => {
  const query = new URL(path, 'https://api.github.com').searchParams
  const visible = rows.filter(row => (!query.has('event') || row.event === query.get('event')) &&
    (!query.has('status') || row.conclusion === query.get('status')))
  return page('workflow_runs', visible.length, visible)
}
const code = reason => reason.startsWith('pipeline_') ? reason : 'pipeline_operations_qualification_' + reason

async function checkQualification(t, latest, { reason, chosen = 502, reads = [], unread = [],
  qualifications = [latest, qualificationFixture()], ...change } = {}) {
  const f = await dispatchedStaging(t, { qualifications, ...change })
  const selection = selectPipeline({ env: f.env, api: f.api })
  const result = reason ? await assert.rejects(selection, typeof reason === 'string' ? err => selectionDiagnostic(err) === code(reason) : reason) : await selection
  if (reason) assert.equal(await f.read(), '')
  else {
    assert.equal(result.status, 'selected')
    assert.match(await f.read(), new RegExp(`^MIKKA_OPERATIONS_CI_RUN_ID=${chosen}\nMIKKA_OPERATIONS_CI_RUN_ATTEMPT=1\nMIKKA_OPERATIONS_CI_ARTIFACT_ID=${chosen + 100}$`, 'm'))
  }
  for (const pattern of reads) assert.ok(f.calls.some(path => pattern.test(path)), `missing expected read ${pattern}`)
  for (const pattern of reason ? [olderRun, ...unread] : unread) assert.ok(!f.calls.some(path => pattern.test(path)), `unexpected read ${pattern}`)
  return { ...f, result }
}

const stockUploadLog = ({ id, name, digest }) => [uploadStart, 'Beginning upload of artifact content to blob storage', 'Finished uploading artifact content to blob storage!',
    `SHA256 digest of uploaded artifact zip is ${digest.slice(7)}`, `Artifact ${name}.zip successfully finalized. Artifact ID ${id}`, ''].join('\n')

test('stock staging selects the verified ancestor, not off-lineage or unresolved qualifications', async t => {
  const off = latestQualification({ privateSource: offOps }), older = qualificationFixture({ privateSource: ancestorOps })
  const comparisons = { ...divergence, [qualificationCompare(ancestorOps)]: compare('ahead', ancestorOps, ancestorOps, 100, 0) }
  const f = await checkQualification(t, off, { automatic: true, qualifications: [off, older], comparisons, chosen: 501 })
  const vars = Object.fromEntries((await f.read()).trim().split('\n').map(line => line.split('=')))
  assert.equal(vars.MIKKA_CF_OPERATIONS_SHA, pinnedOperations)
  assert.ok(f.calls.indexOf(qualificationCompare(offOps)) < f.calls.indexOf(qualificationCompare(ancestorOps)))
  assert.ok(!Object.values(vars).includes(offOps) && !Object.values(vars).includes(ancestorOps))
  await checkQualification(t, off, { automatic: true, qualifications: [off], comparisons, reason: 'required' })
  for (const [answer, reason, change = () => {}] of [
    [compare('ahead', offOps, forkOps, 1, 0), 'ancestry_unproven'], [null, 'ancestry_unproven'],
    [compare('diverged', offOps, [forkOps], 14, 1), 'ancestry_unproven'],
    [divergence[qualificationCompare(offOps)], 'upload_unproven', q => { q.log += stockUploadLog({ ...q.artifact, id: 603, digest: 'sha256:' + '2'.repeat(64) }) }],
  ]) {
    const q = latestQualification({ privateSource: offOps }); change(q)
    const held = await checkQualification(t, q, { reason, comparisons: { [qualificationCompare(offOps)]: answer } })
    if (reason === 'upload_unproven') assert.ok(!held.calls.includes(qualificationCompare(offOps)))
  }
})

test('unproven qualification metadata, inventory and archive hold before an older selection', async t => {
  const expiredCase = edit => q => { q.artifact.expired = true; edit(q) }
  const peer = (q, kind, name) => { q[kind + 's'] = [q[kind], { ...q[kind], id: q[kind].id + 1, name, expired: false }] }
  for (const [reason, variants, unread = []] of [
    ['owner_unproven', [q => { delete q.original.triggering_actor }, ...[null, {}, { id: 'unknown' }, { id: [183887963] }]
      .map(value => q => { q.original.triggering_actor = value }), q => { q.original.actor = { id: 0 } }]],
    ['original_archive_unproven', [q => { q.artifacts = [] }, q => { q.artifact.name += '-unrelated' },
      q => { q.artifacts = [q.artifact, { ...q.artifact, id: 612, expired: true }] }]],
    ['freshness_unproven', [q => { delete q.artifact.expired }, ...['true', 'false', 0].map(value => q => { q.artifact.expired = value })]],
    ['pipeline_artifact_run_mismatch', [expiredCase(q => { q.artifact.workflow_run.id = 999 })]],
    ['inventory_unproven', [expiredCase(q => { q.artifact.id = [602] }),
      ...[undefined, ' '].map(name => expiredCase(q => peer(q, 'artifact', name))),
      ...[undefined, ['unrelated']].map(name => q => peer(q, 'job', name)),
      expiredCase(q => { q.artifactPage = () => page('artifacts', 2, [q.artifact]) }),
      ...[true, false].map(changed => expiredCase(q => { q.artifactPage = n => n === 1 ?
        page('artifacts', 101, [q.artifact, ...rankRows.slice(0, 99)]) : page('artifacts', changed ? 100 : 101, [changed ? { id: 7999, name: 'other', expired: false } : rankRows[0]]) }))]],
    ['job_required', [q => { q.job.run_attempt = 2 }, expiredCase(q => { q.job.steps[1].status = 'pending' })]],
    ['upload_unproven', [q => { q.log = q.log.replace('Artifact ID 602', 'Artifact ID 6029') }]],
    ['log_mismatch', [q => { q.log += q.log.split('\n', 1)[0] + '\n' }]],
    ['pipeline_artifact_digest_mismatch', [q => { q.bytes[4] ^= 1 }]],
    ['owner_required', [expiredCase(q => { q.attemptRun = listed(q, { triggering_actor: { id: 7 } }) })], [expiredZip]],
    ['attempt_mismatch', [expiredCase(q => { q.attemptRun = listed(q, { head_sha: offOps }) })], [expiredZip]],
    ['upload_unproven', [expiredCase(q => { q.log = '' }), expiredCase(q => { q.log = q.log.replace('Artifact ID 602', 'Artifact ID 603') }),
      expiredCase(q => { q.log = q.log.replace(q.artifact.digest.slice(7), '3'.repeat(64)) })], [expiredZip]],
    ['log_mismatch', [expiredCase(q => { q.log = q.log.split('\n').slice(1).join('\n') })], [expiredZip]],
    ['receipt_invalid', [expiredCase(q => { q.log = q.log.replace(`"publicSource":"${source}"`, `"publicSource":"${offOps}"`) }),
      expiredCase(q => { q.log = q.log.replace('"receipt":', '"extra":') })], [expiredZip]],
  ]) for (const [i, change] of variants.entries()) await t.test(`${reason} ${i + 1}`, async sub => {
    const q = latestQualification(); change(q)
    await checkQualification(sub, q, { reason, unread })
  })
  await checkQualification(t, null, { qualifications: [qualificationFixture()], qualificationRunTotal: 2, reason: 'inventory_unproven' })
})

test('exact upload order, digest and stock single-member count apply even when bytes expire', async t => {
  const q = latestQualification(), [marker, prep, transfer, finish, digest, final] = q.log.trimEnd().split('\n')
  for (const [reason, log] of [
    ['log_mismatch', [uploadGroup[0], marker, uploadGroup[1], prep, transfer, finish, digest, final]],
    ['log_mismatch', [...uploadGroup, prep, transfer, finish, digest, final, marker]],
    ['upload_unproven', [...uploadGroup, marker, ...uploadGroup, prep, transfer, finish, digest, final]],
  ]) await checkQualification(t, { ...q, artifact: { ...q.artifact, expired: true }, log: timestamped(log) }, { reason })
  for (const expired of [false, true]) for (const [name, reason, log] of [
    ['after transfer', 'log_mismatch', [transfer, finish, marker, digest, final]], ['digest only', 'upload_unproven', [marker, digest, final]],
    ['retrograde start', 'upload_unproven', [transfer, marker, prep, finish, digest, final]],
    ['transfer without a count', null, [marker, transfer, finish, digest, final]],
    ...(expired ? [['explicit single file', null, [marker, prep, transfer, finish, digest, final]],
      ['explicit multiple files', 'upload_unproven', [marker, multiFile, transfer, finish, digest, final]],
      ['conflicting counts', 'upload_unproven', [marker, prep, multiFile, transfer, finish, digest, final]]] : []),
  ]) await t.test(`${expired ? 'expired' : 'active'}: ${name}`, sub => checkQualification(sub,
    { ...q, artifact: { ...q.artifact, expired }, log: timestamped(log) },
    { reason, chosen: expired ? 501 : 502, reads: !expired && !reason ? [expiredZip] : [], unread: expired || reason ? [expiredZip] : [] }))
  const wrongDigest = 'sha256:' + '2'.repeat(64), log = stockUploadLog({ ...q.artifact, id: 699, name: 'unrelated-output' })
  await checkQualification(t, q, { qualifications: [{ ...q, log: log + q.log }] })
  await checkQualification(t, { ...q, log: marker + '\n' + log + stockUploadLog({ ...q.artifact, digest: wrongDigest }) }, { reason: 'upload_unproven' })
  const duplicate = { ...q, log: q.log + stockUploadLog({ ...q.artifact, id: 603, digest: wrongDigest }) }
  const held = await checkQualification(t, duplicate, { reason: 'upload_unproven', comparisons: divergence })
  assert.ok(!held.calls.includes(qualificationCompare(offOps)))
  await checkQualification(t, { ...q, log: q.log + stockUploadLog({ ...q.artifact, name: 'unrelated-output' }) }, { reason: 'upload_unproven' })
})

test('known non-owner, retained expiry and named unrelated upload records preserve normal choices', async t => {
  const outsiderRun = qualificationFixture({ id: 503, artifactId: 603 }), expired = latestQualification()
  outsiderRun.original.actor = outsiderRun.original.triggering_actor = outsider
  expired.artifact.expired = true
  const [marker, ...transfer] = expired.log.trimEnd().split('\n')
  expired.log = timestamped([marker, ...uploadGroup, ...transfer])
  await checkQualification(t, expired, { qualifications: [outsiderRun, expired, qualificationFixture()], chosen: 501,
    reads: [firstAttempt, /\/jobs\/5502\/logs$/], unread: [/\/runs\/503\/attempts\//, expiredZip] })
  const q = latestQualification({ privateSource: offOps })
  q.artifacts = [q.artifact, { ...q.artifact, id: 603, name: 'unrelated archive' }]
  q.jobs = [q.job, { ...q.job, id: 5503, name: 'unrelated job (Linux)' }]
  const f = await checkQualification(t, q, { automatic: true, qualifications: [q],
    comparisons: { [qualificationCompare(offOps)]: compare('ahead', offOps, offOps, 3, 0) } })
  assert.ok(f.calls.includes(qualificationCompare(offOps)))
})

test('complete pages and immutable run rank select the original, never mutable rerun provenance', async t => {
  const older = qualificationFixture({ id: 901, artifactId: 601, runNumber: 20 }), q = latestQualification({ runNumber: 200 })
  const padding = rankRows.slice(0, 99).map((row, i) => ({ ...older.original, id: row.id, run_number: 21 + i, actor: outsider, triggering_actor: outsider }))
  const both = { automatic: true, qualifications: [older, q], unread: [/\/runs\/901\/artifacts\?/] }
  await checkQualification(t, q, { ...both, qualificationHistoryPage: n => page('workflow_runs', 101, n === 1 ? [older.original, ...padding] : [q.original]) })
  older.listed = listed(older, { run_attempt: 9, updated_at: '2030-05-12T12:34:56Z' })
  q.listed = listed(q, { run_attempt: 2, triggering_actor: outsider, updated_at: '2026-12-05T12:34:56Z' })
  const rerun = { ...q.artifact, id: 603, name: 'cloud-services-ci-receipt-502-2' }
  q.artifacts = [rerun, q.artifact]
  await checkQualification(t, q, { ...both, reads: [firstAttempt], unread: [/runs\/(901\/attempts\/9|502\/attempts\/2)|artifacts\/603\/zip/] })
  q.artifacts = [rerun]
  await checkQualification(t, q, { qualifications: [older, q], unread: both.unread, reason: 'original_archive_unproven' })
  for (const rank of [undefined, 502, '501', 'exact-conflict']) {
    const first = qualificationFixture(), newest = latestQualification()
    if (rank === undefined) delete first.original.run_number
    else if (rank === 'exact-conflict') newest.attemptRun = listed(newest, { run_number: 505 })
    else first.original.run_number = rank
    await checkQualification(t, newest, { qualifications: [first, newest], unread: [artifactInventory],
      reason: rank === 'exact-conflict' ? 'attempt_mismatch' : 'rank_unproven' })
  }
  const p = latestQualification()
  p.artifactPage = n => page('artifacts', 101, n === 1 ? rankRows : [p.artifact])
  await checkQualification(t, p, { reads: [/\/runs\/502\/artifacts\?.*page=2$/], unread: [olderRun] })
})

test('dispatch selection follows the exact first-attempt outcome even after reruns', async t => {
  const q = latestQualification(), older = qualificationFixture(), reads = [firstAttempt], unread = [/\/runs\/502\/attempts\/2/]
  for (const state of [{ conclusion: 'failure' }, { conclusion: 'cancelled' }, running]) {
    q.listed = listed(q, { run_attempt: 2, ...state })
    await checkQualification(t, q, { qualifications: [older, q], qualificationHistoryPage: filteredHistory([older.original, q.listed]), reads, unread })
  }
  const push = listed(older, { event: 'push' })
  q.listed = listed(q, { run_attempt: 2, conclusion: 'failure' })
  const filter = { qualifications: [q], qualificationHistoryPage: filteredHistory([push, q.listed]) }
  await checkQualification(t, q, { ...filter, reads, unread: [olderRun, ...unread] })
  q.attemptRun = listed(q, { event: 'push' })
  await checkQualification(t, q, { ...filter, reason: 'pipeline_run_event_mismatch', unread: [checkedArchive] })
  delete q.attemptRun; q.listed = listed(q, running)
  await checkQualification(t, q)
  for (const [conclusion, rerun] of [['failure', true], ['cancelled', true], ['startup_failure', false], ['startup_failure', true]]) {
    const later = latestQualification(); later.original.conclusion = conclusion
    if (rerun) later.listed = listed(later, { run_attempt: 2, conclusion: 'success' })
    await checkQualification(t, later, { chosen: 501, reads, unread: [...unread, checkedArchive, /\/runs\/502\/attempts\/1\/jobs\?/] })
  }
})

test('original attempt conflicts, malformed outcomes and invalid main refs hold', async t => {
  const q = latestQualification(), path = q.original.path, unread = [checkedArchive]
  const onMain = { ...q, attemptRun: listed(q, { path: path + '@main' }) }
  await checkQualification(t, onMain, { qualifications: [onMain] })
  for (const [reason, fixture] of [
    ...['@refs/tags/main', '@other', false].map(suffix => ['pipeline_run_workflow_mismatch', { attemptRun: listed(q, { path: suffix ? path + suffix : '.github/workflows/other.yml@main' }) }]),
    ['pipeline_run_branch_required', { attemptRun: listed(q, { path: path + '@main', head_branch: 'other' }) }],
    ['attempt_unproven', { attemptRun: null }], ['original_unsettled', { original: listed(q, running) }],
    ['original_outcome_unproven', { original: listed(q, { ...running, conclusion: 'success' }) }],
    ['original_outcome_unproven', { original: listed(q, { conclusion: 'unknown-outcome' }) }],
    ['attempt_mismatch', { attemptRun: listed(q, { head_sha: offOps, conclusion: 'failure' }) }],
    ...[['success', 'failure'], ['failure', 'success'], ['cancelled', 'timed_out']].map(([a, b]) =>
      ['original_outcome_unproven', { listed: listed(q, { conclusion: a }), attemptRun: listed(q, { conclusion: b }) }]),
    ...[[qualificationOwner, outsider, 'mixed'], [outsider, qualificationOwner, 'mixed'], [qualificationOwner, outsider, 'owner'], [qualificationOwner, outsider, 'rerun']].map(([actor, triggering_actor, kind]) =>
      [/qualification_owner_(?:required|unproven)/, { listed: listed(q, { actor, triggering_actor, run_attempt: kind === 'rerun' ? 2 : 1 }),
        attemptRun: kind === 'owner' ? q.original : listed(q, { actor, triggering_actor }) }]),
  ]) await checkQualification(t, { ...q, ...fixture }, { reason, unread, reads: [firstAttempt] })
})

test('manual staging keeps the explicit build and pin without a same-commit comparison', async t => {
  const f = await checkQualification(t, null, { qualifications: [qualificationFixture()], chosen: 501,
    env: { INPUT_RELEASE_RUN: '101', INPUT_CLOUD_SOURCE: pinnedOperations }, unread: [/mikka-cloud\/compare\//] })
  assert.equal(f.result.releaseRun, '101')
  assert.equal(f.result.operations, pinnedOperations)
})

test('a dispatched pipeline-stage takes the newest build of the commit: a trusted rebuild, else the push build', async t => {
  const f = await dispatchedStaging(t, { builds: [{ ...run(), id: 102, run_attempt: 1, event: 'workflow_dispatch',
    actor: { id: 359292689, login: 'mikka-aspectly-labs[bot]' }, triggering_actor: { id: 359292689, login: 'mikka-aspectly-labs[bot]' } }, run()] })
  const result = await selectPipeline({ env: f.env, api: f.api })
  assert.equal(result.status, 'selected')
  assert.equal(result.releaseRun, '102')
  assert.equal(result.releaseAttempt, '1')
  // A dispatch that built no release manifest (the legacy owner publication) is skipped for the push build.
  const legacy = await dispatchedStaging(t, { rebuildManifest: false, builds: [{ ...run(), id: 102, run_attempt: 1, event: 'workflow_dispatch',
    actor: { id: 183887963, login: 'alexj11324' }, triggering_actor: { id: 183887963, login: 'alexj11324' } }, run()] })
  assert.equal((await selectPipeline({ env: legacy.env, api: legacy.api })).releaseRun, '101')
  // An untrusted or re-run dispatch of the producer is never a build.
  for (const patch of [{ run_attempt: 2 }, { actor: { id: 7, login: 'outsider' }, triggering_actor: { id: 7, login: 'outsider' } },
    { actor: { id: 37929162, login: 'mergify[bot]' }, triggering_actor: { id: 37929162, login: 'mergify[bot]' } }]) {
    const bad = { ...run(), id: 102, run_attempt: 1, event: 'workflow_dispatch', actor: { id: 359292689, login: 'mikka-aspectly-labs[bot]' },
      triggering_actor: { id: 359292689, login: 'mikka-aspectly-labs[bot]' }, ...patch }
    const g = await dispatchedStaging(t, { rebuild: patch, builds: [bad, run()] })
    await assert.rejects(selectPipeline({ env: g.env, api: g.api }), /pipeline_run_actor_untrusted|pipeline_release_attempt_mismatch|pipeline_original_artifact_required/, JSON.stringify(patch))
  }
})

test('a dispatched pipeline-stage refuses non-promoters, the bot identities, a missing or untrusted build and a non-main ref', async t => {
  for (const [change, code] of [
    [{ env: { GITHUB_ACTOR_ID: '7', GITHUB_ACTOR: 'outsider', GITHUB_TRIGGERING_ACTOR: 'outsider' } }, /pipeline_actor_untrusted/],
    [{ env: { GITHUB_TRIGGERING_ACTOR: 'outsider' } }, /pipeline_actor_untrusted/],
    [{ env: { GITHUB_ACTOR: 'renamed' } }, /pipeline_actor_untrusted/],
    [{ env: { GITHUB_ACTOR_ID: '37929162', GITHUB_ACTOR: 'mergify[bot]', GITHUB_TRIGGERING_ACTOR: 'mergify[bot]' } }, /pipeline_actor_untrusted/],
    [{ env: { GITHUB_ACTOR_ID: '359292689', GITHUB_ACTOR: 'mikka-aspectly-labs[bot]', GITHUB_TRIGGERING_ACTOR: 'mikka-aspectly-labs[bot]' } }, /pipeline_actor_untrusted/],
    [{ env: { GITHUB_REF: 'refs/heads/feature' } }, /pipeline_main_ref_required/],
    [{ env: { MIKKA_DEPLOYMENT_PHASE: 'pipeline-promote' } }, /pipeline_deployment_phase_invalid/],
    [{ env: { MIKKA_DEPLOYMENT_PHASE: 'stage-all' } }, /pipeline_deployment_phase_invalid/],
    [{ env: { GITHUB_SHA: '' } }, /pipeline_main_sha_required/],
    // No successful CI build of that commit yet, or one whose provenance fails the producer checks.
    [{ builds: [] }, /pipeline_main_release_missing/],
    [{ builds: [{ ...run(), head_sha: 'd'.repeat(40) }] }, /pipeline_main_release_missing/],
    [{ producerRun: { actor: { id: 7, login: 'outsider' } } }, /pipeline_run_actor_untrusted/],
    // A dispatch of the producer counts only as a trusted rebuild (promoter or release bot, first attempt).
    [{ producerRun: { event: 'workflow_dispatch' } }, /pipeline_run_actor_untrusted/],
    [{ producerRun: { event: 'workflow_run' } }, /pipeline_run_event_mismatch/],
  ]) {
    const f = await dispatchedStaging(t, change)
    await assert.rejects(selectPipeline({ env: f.env, api: f.api }), code, JSON.stringify(change))
    assert.equal(await f.read(), '', 'A refused selection exports nothing')
  }
})

// An automatic promotion: the merge-triggered run 201 promotes its own staging result of release run 101.
async function automaticPromotion(t, change = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'mikka-promotion-history-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const env = { GITHUB_REPOSITORY: repo.full_name, GITHUB_REPOSITORY_ID: String(repo.id), GITHUB_REPOSITORY_OWNER_ID: '183887963',
    GITHUB_REF: 'refs/heads/main', GITHUB_ACTOR_ID: '183887963', GITHUB_EVENT_NAME: 'workflow_run',
    GITHUB_EVENT_PATH: join(directory, 'event.json'), GITHUB_ENV: join(directory, 'env'), RUNNER_TEMP: directory,
    GITHUB_STEP_SUMMARY: join(directory, 'summary.md'),
    GITHUB_RUN_ID: '201', GITHUB_RUN_ATTEMPT: '1', INPUT_STAGE_ARTIFACT: '401', INPUT_OPERATIONS_SOURCE: 'f'.repeat(40) }
  const producer = { ...run(), ...change.producerRun }
  await writeFile(env.GITHUB_EVENT_PATH, JSON.stringify(event(producer)))
  await writeFile(env.GITHUB_ENV, '')
  await writeFile(env.GITHUB_STEP_SUMMARY, '')
  const manifest = manifestFixture()
  const current = { ...run(), id: 201, run_attempt: 1, path: '.github/workflows/cloudflare-app-deploy.yml', event: 'workflow_run' }
  const bot = { id: 118344674, login: 'github-merge-queue[bot]' }
  const earlier = { ...current, id: 199, actor: bot, triggering_actor: bot }
  const readQualification = qualificationRequests([qualificationFixture()])
  function packet(origin, id, prefix, files) {
    const bytes = execFileSync('python3', ['-c',
      'import io,json,sys,zipfile\nb=io.BytesIO()\nwith zipfile.ZipFile(b,"w") as z:\n for name,value in json.loads(sys.argv[1]).items(): z.writestr(name,json.dumps(value))\nsys.stdout.buffer.write(b.getvalue())', JSON.stringify(files)])
    return { bytes, artifact: { id, name: `${prefix}-${origin.id}-${origin.run_attempt}`, expired: false, size_in_bytes: bytes.length,
      digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'), workflow_run: {
        id: origin.id, head_sha: source, head_branch: 'main', repository_id: repo.id, head_repository_id: repo.id } } }
  }
  const release = packet(producer, 301, 'release-manifest', { 'release-manifest.json': manifest })
  const stage = packet(current, 401, 'deploy-pipeline', { 'release-manifest.json': manifest,
    'pipeline-summary.json': { status: 'passed', target: 'staging' } })
  // The operations commit the staging switch read: automatic production is on.
  const policy = 'policy' in change ? change.policy : { version: 1, autoProduction: true, mobileProduction: false,
    promoters: [{ id: 183887963, login: 'alexj11324', note: 'owner' }, { id: 158243242, login: 'devin-ai-integration[bot]', note: 'Devin' }],
    requiredChecks: { production: change.productionChecks ?? [], desktop: [], mobile: [] } }
  const policyBytes = Buffer.from(typeof policy === 'string' ? policy : JSON.stringify(policy))
  const policyRecord = { type: 'file', path: 'docs/operations/releases/deploy-pipeline.json', encoding: 'base64', size: policyBytes.length,
    content: policyBytes.toString('base64'), sha: createHash('sha1').update('blob ' + policyBytes.length + '\0').update(policyBytes).digest('hex') }
  const state = { scanned: false, calls: [] }
  const api = async path => {
    state.calls.push(path)
    if (path.endsWith(`/runs/101/attempts/${producer.run_attempt}`)) return producer
    if (path.endsWith('/runs/201/attempts/1')) return current
    for (const [id, value] of [[101, release], [201, stage]]) {
      if (path.includes(`/runs/${id}/artifacts?`)) return { total_count: 1, artifacts: [value.artifact] }
      if (path.endsWith(`/artifacts/${value.artifact.id}/zip`)) return value.bytes
    }
    if (path === 'alexj11324/mikka-cloud/contents/docs/operations/releases/deploy-pipeline.json?ref=' + 'f'.repeat(40)) return policyRecord
    if (path.includes(`/commits/${source}/check-runs?`)) return { total_count: (change.checkRuns ?? []).length, check_runs: change.checkRuns ?? [] }
    if (path.endsWith('/actions/runs/601')) return { id: 601, path: '.github/workflows/browser-gate.yml', head_sha: source, head_branch: 'main', status: 'completed',
      conclusion: 'success', event: 'push', repository: { id: 1427517699 }, head_repository: { id: 1427517699 } }
    if (path.endsWith('/actions/jobs/1')) return { id: 1, run_id: 601, name: 'Browser e2e', head_sha: source, status: 'completed', conclusion: 'success' }
    if (path.includes('workflows/cloudflare-app-deploy.yml/runs?')) return { total_count: 1, workflow_runs: [earlier] }
    if (path.includes('/runs/199/attempts/1/jobs?')) {
      state.scanned = true
      const jobs = [{ name: 'pipeline', status: 'completed', conclusion: 'success' }, ...(change.production ? [change.production] : [])]
      return { total_count: jobs.length, jobs }
    }
    const qualified = readQualification(path)
    if (qualified !== undefined) return qualified
    if (path.endsWith(`/contents/packages/protocol/src/device.ts?ref=${source}`))
      return { encoding: 'base64', content: Buffer.from("// export const MIN_DAEMON_VERSION = '9.9.9'\nimport { MIN_DAEMON_VERSION as minDaemonVersion } from './version-constants.mjs'\nexport const MIN_DAEMON_VERSION = minDaemonVersion\n").toString('base64') }
    if (path.endsWith(`/contents/packages/protocol/src/version-constants.mjs?ref=${source}`))
      return { encoding: 'base64', content: Buffer.from("export const MIN_DAEMON_VERSION = '0.0.456'\n").toString('base64') }
    assert.fail('Unexpected promotion request: ' + path)
  }
  return { env, api, state, bot, read: () => readFile(env.GITHUB_ENV, 'utf8'), summary: () => readFile(env.GITHUB_STEP_SUMMARY, 'utf8'),
    npmLatest: async () => '0.0.500' }
}

test('an owner rerun of a Mergify build can supply staging evidence only', async t => {
  const bot = { id: 37929162, login: 'mergify[bot]' }
  const owner = { id: 183887963, login: 'alexj11324' }
  const f = await automaticPromotion(t, { producerRun: { actor: bot, triggering_actor: owner } })
  await assert.rejects(selectPromotion({ env: f.env, api: f.api, npmLatest: f.npmLatest }), /pipeline_actor_untrusted/)
  assert.equal(f.state.calls.some(path => path.includes('/runs/201/')), false)
  assert.equal(await f.read(), '')
})

test('promotion by the owner or the merge queue scans staging history and selects the staged release', async t => {
  for (const production of [undefined, { name: 'pipeline-production', conclusion: 'skipped' }]) {
    const { env, api, state, bot, npmLatest } = await automaticPromotion(t, { production })
    const result = await selectPromotion({ env, api, npmLatest })
    assert.equal(result.status, 'selected')
    assert.equal(result.source, source)
    assert.equal(state.scanned, true)
    state.scanned = false
    const queued = await selectPromotion({ env: { ...env, GITHUB_ACTOR_ID: String(bot.id), GITHUB_ACTOR: bot.login }, api, npmLatest })
    // The automatic path holds back a candidate whose daemon floor is above npm latest, too.
    assert.deepEqual(await selectPromotion({ env, api, npmLatest: async () => '0.0.455' }),
      { status: 'not-ready', source, reason: 'pipeline_daemon_latest_behind', detail: 'npm:latestBehind', check: '' })
    // An npm registry outage is held back the same way, and says so.
    assert.equal((await selectPromotion({ env, api, npmLatest: async () => undefined })).detail, 'npm:latestUnreadable')
    assert.equal(queued.status, 'selected')
    assert.equal(queued.source, source)
    assert.equal(state.scanned, true)
  }
})

test('a promoter\'s rebuild promotes automatically under autoProduction; the release bot\'s, merge or Actions bots never do', async t => {
  const releaseBot = { id: 359292689, login: 'mikka-aspectly-labs[bot]' }
  const devin = { id: 158243242, login: 'devin-ai-integration[bot]' }
  const devinEnv = { GITHUB_ACTOR_ID: '158243242', GITHUB_ACTOR: 'devin-ai-integration[bot]', GITHUB_TRIGGERING_ACTOR: 'devin-ai-integration[bot]' }
  const promoted = await automaticPromotion(t, { producerRun: { run_attempt: 1, event: 'workflow_dispatch', actor: devin, triggering_actor: devin } })
  assert.equal((await selectPromotion({ env: { ...promoted.env, ...devinEnv }, api: promoted.api, npmLatest: promoted.npmLatest })).status, 'selected')
  // Like a Mergify merge, the release bot's rebuild only stages.
  const botEnv = { GITHUB_ACTOR_ID: '359292689', GITHUB_ACTOR: 'mikka-aspectly-labs[bot]', GITHUB_TRIGGERING_ACTOR: 'mikka-aspectly-labs[bot]' }
  const f = await automaticPromotion(t, { producerRun: { run_attempt: 1, event: 'workflow_dispatch', actor: releaseBot, triggering_actor: releaseBot } })
  await assert.rejects(selectPromotion({ env: { ...f.env, ...botEnv }, api: f.api, npmLatest: f.npmLatest }), /pipeline_actor_untrusted/)
  await assert.rejects(selectPromotion({ env: { ...f.env, ...devinEnv }, api: f.api, npmLatest: f.npmLatest }), /pipeline_actor_untrusted/)
  for (const env of [{ ...botEnv, GITHUB_TRIGGERING_ACTOR: 'outsider' }, { GITHUB_ACTOR_ID: '41898282', GITHUB_ACTOR: 'github-actions[bot]' },
    { GITHUB_ACTOR_ID: '359292689', GITHUB_ACTOR: 'renamed', GITHUB_TRIGGERING_ACTOR: 'renamed' }])
    await assert.rejects(selectPromotion({ env: { ...f.env, ...env }, api: f.api, npmLatest: f.npmLatest }), /pipeline_actor_untrusted/, JSON.stringify(env))
  // A re-run attempt of a rebuild is never a candidate.
  const rerun = await automaticPromotion(t, { producerRun: { run_attempt: 2, event: 'workflow_dispatch', actor: devin, triggering_actor: devin } })
  await assert.rejects(selectPromotion({ env: { ...rerun.env, ...devinEnv }, api: rerun.api, npmLatest: rerun.npmLatest }), /pipeline_run_actor_untrusted/)
  // autoProduction off: the automatic path refuses whatever started it.
  const off = await automaticPromotion(t, { producerRun: { run_attempt: 1, event: 'workflow_dispatch', actor: devin, triggering_actor: devin },
    policy: { version: 1, autoProduction: false, mobileProduction: false, promoters: [{ id: 183887963, login: 'alexj11324', note: 'owner' },
      { id: 158243242, login: 'devin-ai-integration[bot]', note: 'Devin' }], requiredChecks: { production: [], desktop: [], mobile: [] } } })
  await assert.rejects(selectPromotion({ env: { ...off.env, ...devinEnv }, api: off.api, npmLatest: off.npmLatest }), /pipeline_auto_production_disabled/)
})

test('a promoter\'s one-button release promotes with autoProduction off; nothing else stands in for the switch', async t => {
  const promoters = [{ id: 183887963, login: 'alexj11324', note: 'owner' }, { id: 158243242, login: 'devin-ai-integration[bot]', note: 'Devin' }]
  const paused = { version: 1, autoProduction: false, mobileProduction: false, promoters, requiredChecks: { production: [], desktop: [], mobile: [] } }
  const devin = { id: 158243242, login: 'devin-ai-integration[bot]' }
  const devinEnv = { GITHUB_ACTOR_ID: '158243242', GITHUB_ACTOR: 'devin-ai-integration[bot]', GITHUB_TRIGGERING_ACTOR: 'devin-ai-integration[bot]' }
  const rebuild = (patch = {}) => ({ run_attempt: 1, event: 'workflow_dispatch', actor: devin, triggering_actor: devin,
    display_title: 'Release main to production', ...patch })
  const released = await automaticPromotion(t, { producerRun: rebuild(), policy: paused })
  assert.equal((await selectPromotion({ env: { ...released.env, ...devinEnv }, api: released.api, npmLatest: released.npmLatest })).status, 'selected')
  // Every same gate holds: a daemon floor above npm latest still holds production back.
  const held = await automaticPromotion(t, { producerRun: rebuild(), policy: paused })
  assert.equal((await selectPromotion({ env: { ...held.env, ...devinEnv }, api: held.api, npmLatest: async () => '0.0.455' })).status, 'not-ready')
  // A plain rebuild, a promoter the private policy no longer lists, or a push titled the same never promote while paused.
  for (const [producerRun, policy] of [[rebuild({ display_title: 'Rebuild main' }), paused], [rebuild({ display_title: undefined }), paused],
    [rebuild(), { ...paused, promoters: [promoters[0]] }]]) {
    const f = await automaticPromotion(t, { producerRun, policy })
    await assert.rejects(selectPromotion({ env: { ...f.env, ...devinEnv }, api: f.api, npmLatest: f.npmLatest }), /pipeline_auto_production_disabled/,
      JSON.stringify(producerRun.display_title))
  }
  const pushed = await automaticPromotion(t, { producerRun: { display_title: 'Release main to production' }, policy: paused })
  await assert.rejects(selectPromotion({ env: pushed.env, api: pushed.api, npmLatest: pushed.npmLatest }), /pipeline_auto_production_disabled/)
  // The release bot asking for production is still refused before any read.
  const releaseBot = { id: 359292689, login: 'mikka-aspectly-labs[bot]' }
  const bot = await automaticPromotion(t, { producerRun: rebuild({ actor: releaseBot, triggering_actor: releaseBot }), policy: paused })
  await assert.rejects(selectPromotion({ env: { ...bot.env, GITHUB_ACTOR_ID: '359292689', GITHUB_ACTOR: releaseBot.login,
    GITHUB_TRIGGERING_ACTOR: releaseBot.login }, api: bot.api, npmLatest: bot.npmLatest }), /pipeline_actor_untrusted/)
})

test('an automatic promotion re-reads the policy and needs its production checks, like a manual one', async t => {
  const e2e = { name: 'browser-e2e', kind: 'check-run', repository: 'public', checkRun: 'Browser e2e', workflow: '.github/workflows/browser-gate.yml' }
  const passing = [{ name: 'Browser e2e', head_sha: source, status: 'completed', conclusion: 'success', app: { id: 15368 },
    details_url: 'https://github.com/alexj11324/Mikka/actions/runs/601/job/1' }]
  const passed = await automaticPromotion(t, { productionChecks: [e2e], checkRuns: passing })
  assert.equal((await selectPromotion({ env: passed.env, api: passed.api, npmLatest: passed.npmLatest })).status, 'selected')
  assert.ok(passed.state.calls.some(path => path.includes(`/commits/${source}/check-runs?`)), 'the check reads the candidate commit')
  // Evidence that has not arrived yet holds production back without failing the run, and a check that
  // finished unsuccessfully is told apart from one still pending or never started (a wrong name or path).
  for (const [checkRuns, detail] of [[[{ ...passing[0], conclusion: 'failure' }], 'releaseChecks:checkRunFailed'],
    [[{ ...passing[0], conclusion: 'timed_out' }], 'releaseChecks:checkRunFailed'],
    [[{ ...passing[0], status: 'in_progress', conclusion: null }], 'releaseChecks:checkRunMissing'], [[], 'releaseChecks:checkRunMissing']]) {
    const f = await automaticPromotion(t, { productionChecks: [e2e], checkRuns })
    assert.deepEqual(await selectPromotion({ env: f.env, api: f.api, npmLatest: f.npmLatest }),
      { status: 'not-ready', source, reason: 'pipeline_required_check_failed', detail, check: 'browser-e2e' }, JSON.stringify(checkRuns))
    assert.equal(await f.read(), '', 'A held-back promotion exports nothing to later steps')
    assert.equal((await readdir(f.env.RUNNER_TEMP)).includes('deploy-production'), false, 'nor writes deployment inputs')
  }
  for (const [change, code] of [
    // A check the policy cannot run is a misconfiguration, not a pending result: it fails the run.
    [{ productionChecks: [{ name: 'mobile-smoke', kind: 'builtin' }] }, /pipeline_required_check_failed/],
    // The switch the staging job read must still be on at the operations commit this run deploys.
    [{ policy: { version: 1, autoProduction: false, mobileProduction: false, promoters: [], requiredChecks: { production: [], desktop: [], mobile: [] } } }, /pipeline_auto_production_disabled/],
    [{ policy: { version: 1, autoProduction: true, mobileProduction: false } }, /pipeline_policy_unreadable/],
    [{ policy: '{not json' }, /pipeline_policy_unreadable/],
  ]) {
    const f = await automaticPromotion(t, change)
    await assert.rejects(selectPromotion({ env: f.env, api: f.api, npmLatest: f.npmLatest }), code, JSON.stringify(change))
    assert.equal(await f.read(), '', 'A refused promotion exports nothing to later steps')
    assert.equal((await readdir(f.env.RUNNER_TEMP)).includes('deploy-production'), false, 'nor writes deployment inputs')
  }
})

test('canonical GitHub reads keep the Actions and private operations token scopes separate', async t => {
  const original = [process.env.GH_TOKEN, process.env.MIKKA_PUBLIC_ACTIONS_TOKEN]
  process.env.GH_TOKEN = 'private-fixture'
  process.env.MIKKA_PUBLIC_ACTIONS_TOKEN = 'public-fixture'
  t.after(() => {
    for (const [index, key] of ['GH_TOKEN', 'MIKKA_PUBLIC_ACTIONS_TOKEN'].entries()) {
      if (original[index] === undefined) delete process.env[key]
      else process.env[key] = original[index]
    }
  })
  const calls = []
  t.mock.method(globalThis, 'fetch', (url, options) => {
    calls.push([url, options.headers.authorization])
    return Promise.resolve(Response.json({}))
  })
  await github('alexj11324/Mikka/actions/runs/1')
  await github('alexj11324/mikka-cloud/git/ref/heads/main')
  await assert.rejects(github('other/Mikka/actions/runs/1'), /pipeline_repository_scope/)
  assert.deepEqual(calls, [
    ['https://api.github.com/repositories/1427517699/actions/runs/1', 'Bearer public-fixture'],
    ['https://api.github.com/repositories/1448851980/git/ref/heads/main', 'Bearer private-fixture'],
  ])
})

test('a completed stage-all resets the staging baseline to bootstrap without affecting production or other phases', async () => {
  const stageAllRun = { ...run(), id: 250, run_attempt: 1, path: '.github/workflows/cloudflare-app-deploy.yml', event: 'workflow_dispatch' }
  const olderStage = { ...run(), id: 240, run_attempt: 1, path: '.github/workflows/cloudflare-app-deploy.yml', event: 'workflow_run' }
  const applyStep = { ...execution(2), name: 'Deploy the reviewed public artifacts and verify the selected phase', conclusion: 'success' }
  const receiptLine = phase => Buffer.from(
    `2026-11-24T18:00:00Z MIKKA_PUBLIC_DEPLOYMENT_PHASE=${JSON.stringify({ version: 1, phase, status: 'completed', operator: { runId: '250', runAttempt: '1' } })}\n`,
  )
  const makeApi = phase => async path => {
    if (path.includes('workflows/cloudflare-app-deploy.yml/runs?')) return { total_count: 2, workflow_runs: [stageAllRun, olderStage] }
    if (path.includes('/runs/250/attempts/1/jobs?')) return { total_count: 1, jobs: [{ id: 9001, name: 'deploy-application', status: 'completed', conclusion: 'success', steps: [applyStep] }] }
    if (path.endsWith('/jobs/9001/logs')) return receiptLine(phase)
    if (path.includes('/runs/240/attempts/1/jobs?')) return { total_count: 1, jobs: [{ id: 9000, name: 'pipeline', status: 'completed', conclusion: 'skipped' }] }
    assert.fail('Unexpected request: ' + path)
  }
  assert.equal(await priorDeployment(makeApi('stage-all'), '260', undefined, 'staging'), null)
  // Production never reads stage-all logs or resets its baseline on stage-all.
  let readLog = false
  const prodApi = async path => {
    if (path.endsWith('/jobs/9001/logs')) { readLog = true; return receiptLine('stage-all') }
    return makeApi('stage-all')(path)
  }
  assert.equal(await priorDeployment(prodApi, '260', undefined, 'production'), null)
  assert.equal(readLog, false)
  // Non-stage-all deploy-application phases (for example stage-verify or production-web) keep scanning past.
  let scannedOlder = false
  const otherPhaseApi = async path => {
    if (path.includes('/runs/240/attempts/1/jobs?')) { scannedOlder = true }
    return makeApi('stage-verify')(path)
  }
  assert.equal(await priorDeployment(otherPhaseApi, '260', undefined, 'staging'), null)
  assert.equal(scannedOlder, true)
})

test('a re-run attempt that deployed after a later-created rollback is the latest writer, and a pre-write failure keeps it', async t => {
  // 2026-11-28: run 46153558280 attempt 1 failed selection, rollback 46153661413 was created and passed,
  // then attempt 2 of 46153558280 deployed staging. The next run failed at existing-resources
  // because selection followed creation order and took the rollback's baseline.
  const deploy = '.github/workflows/cloudflare-app-deploy.yml'
  const origin = (runId, artifactId) => ({ runId, runAttempt: '1', artifactId, event: 'push' })
  const stale = origin('46137585197', '15259644661')
  const staged = origin('46153271386', '15267020550')
  const runs = {
    next: { ...run(), id: 46154900000, run_attempt: 1, path: deploy, event: 'workflow_run', status: 'in_progress', conclusion: null,
      run_started_at: '2026-11-28T14:40:00Z' },
    failed: { ...run(), id: 46154833179, run_attempt: 1, path: deploy, event: 'workflow_run', conclusion: 'failure',
      run_started_at: '2026-11-28T14:31:00Z' },
    rollback: { ...run(), id: 46153661413, run_attempt: 1, path: deploy, event: 'workflow_dispatch',
      run_started_at: '2026-11-28T14:14:47Z' },
    rerun: { ...run(), id: 46153558280, run_attempt: 2, path: deploy, event: 'workflow_run',
      run_started_at: '2026-11-28T14:22:55Z' },
  }
  const summaries = {
    failed: postWrite => ({ version: 1, target: 'staging', status: 'failed', failedStep: postWrite ? 'api' : 'existing-resources',
      origin: origin('46154553751', '15267206916'), previousOrigin: stale }),
    rollback: () => ({ version: 1, target: 'staging', status: 'passed', verification: { status: 'pass' }, rollback: { status: 'passed' },
      origin: staged, previousOrigin: stale }),
    rerun: () => ({ version: 1, target: 'staging', status: 'passed', verification: { status: 'pass' }, origin: staged, previousOrigin: stale }),
  }
  const makeApi = ({ postWrite = false, calls = [], target = 'staging', failedSummary = {} } = {}) => {
    const fixtures = Object.fromEntries(Object.entries(summaries).map(([key, summary], index) => {
      const item = runs[key]
      const body = { ...summary(postWrite), target, ...(key === 'failed' ? failedSummary : {}),
        deployment: { runId: String(item.id), runAttempt: String(item.run_attempt) } }
      const bytes = execFileSync('python3', ['-c',
        'import io,sys,zipfile\nb=io.BytesIO()\nwith zipfile.ZipFile(b,"w") as z: z.writestr("pipeline-summary.json",sys.argv[1])\nsys.stdout.buffer.write(b.getvalue())', JSON.stringify(body)])
      const artifact = { id: 500 + index, name: `${target === 'production' ? 'deploy-production' : 'deploy-pipeline'}-${item.id}-${item.run_attempt}`, expired: false, size_in_bytes: bytes.length,
        digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
        workflow_run: { id: item.id, head_sha: source, head_branch: 'main', repository_id: repo.id, head_repository_id: repo.id } }
      const timing = { failed: execution(32, 14), rollback: execution(15, 14), rerun: execution(23, 14) }[key]
      return [String(item.id), { item, body, bytes, artifact, job: 700 + index, timing }]
    }))
    return async path => {
      calls.push(path)
      if (path.includes('workflows/cloudflare-app-deploy.yml/runs?')) return { total_count: 4,
        workflow_runs: [runs.next, runs.failed, runs.rollback, runs.rerun] }
      for (const [id, fixture] of Object.entries(fixtures)) {
        if (path.includes(`/runs/${id}/attempts/${fixture.item.run_attempt}/jobs?`)) return { total_count: 1, jobs: [{ id: fixture.job,
          name: target === 'production' ? 'pipeline-production' : 'pipeline', status: 'completed', conclusion: fixture.body.status === 'passed' ? 'success' : 'failure',
          steps: [{ ...fixture.timing, name: target === 'production' ? 'Promote and verify the staged service manifest' : 'Deploy and verify staged service manifest', status: 'completed',
            conclusion: fixture.body.status === 'passed' ? 'success' : 'failure' }] }] }
        if (path.includes(`/runs/${id}/artifacts?`)) return { total_count: 1, artifacts: [fixture.artifact] }
        if (path.endsWith(`/artifacts/${fixture.artifact.id}/zip`)) return fixture.bytes
        if (path.endsWith(`/jobs/${fixture.job}/logs`))
          return Buffer.from(`Artifact ${fixture.artifact.name}.zip successfully finalized.\nArtifact ID ${fixture.artifact.id}\nMIKKA_DEPLOYMENT_PIPELINE={}`)
      }
      assert.fail('Unexpected request: ' + path)
    }
  }
  const calls = []
  const prior = await priorDeployment(makeApi({ calls }), String(runs.next.id))
  assert.equal(prior.run.id, runs.rerun.id)
  assert.equal(prior.run.run_attempt, 2)
  assert.deepEqual(baselineOrigin(prior.summary), staged)
  // Attempt 1 started before the rollback, so it is never read once attempt 2 is the writer.
  assert.equal(calls.some(path => path.includes(`/runs/${runs.rerun.id}/attempts/1`)), false)
  // A promotion of the re-run sees it as what staging serves.
  const promoted = await priorDeployment(makeApi(), '46154999999', undefined, 'staging')
  assert.equal(promoted.run.id, runs.rerun.id)
  // A failure after its first write still blocks, whatever ran before it.
  const blocked = await priorDeployment(makeApi({ postWrite: true }), String(runs.next.id))
  assert.equal(blocked.run.id, runs.failed.id)
  assert.throws(() => baselineOrigin(blocked.summary), /requires_recovery/)

  // A safe pre-write label only has meaning inside the known summary contract.
  // Keep the archive, digest, run/attempt identity and upload evidence valid.
  for (const target of ['staging', 'production']) for (const failedStep of ['artifacts', 'existing-resources']) {
    await t.test(`${target} ${failedStep}: a valid pre-write failure keeps the latest writer`, async () => {
      const prior = await priorDeployment(makeApi({ target, failedSummary: { failedStep } }), String(runs.next.id), undefined, target)
      assert.equal(prior.run.id, runs.rerun.id)
      assert.deepEqual(baselineOrigin(prior.summary, target), staged)
    })
    for (const [label, change, code] of [
      ['unknown version', { version: 2 }, /pipeline_summary_version_required/],
      ['missing version', { version: undefined }, /pipeline_summary_version_required/],
      ['null version', { version: null }, /pipeline_summary_version_required/],
      ['string version', { version: '1' }, /pipeline_summary_version_required/],
      ['wrong target', { target: target === 'staging' ? 'production' : 'staging' }, /pipeline_summary_target_mismatch/],
      ['missing target', { target: undefined }, /pipeline_summary_target_mismatch/],
      ['null target', { target: null }, /pipeline_summary_target_mismatch/],
    ]) await t.test(`${target} ${failedStep}: reject ${label} before selecting an older writer`, async () => {
      await assert.rejects(priorDeployment(makeApi({ target, failedSummary: { failedStep, ...change } }),
        String(runs.next.id), undefined, target), code)
    })
  }
})

test('selection failures report their pipeline code even when assert appends a diff', () => {
  const failure = (() => { try { baselineOrigin({ version: 1, target: 'staging', status: 'failed' }) } catch (error) { return error } })()
  assert.equal(selectionError(failure), 'pipeline_previous_release_requires_recovery')
  assert.equal(selectionError(new Error('pipeline_github_request_failed')), 'pipeline_github_request_failed')
  assert.equal(selectionError(new Error('The expression evaluated to a falsy value')), 'pipeline_selection_failed')
  assert.equal(selectionError('pipeline_not_an_error'), 'pipeline_selection_failed')
})

test('GitHub rejections retain a stable code and safe diagnostics through the policy cause', async t => {
  let status = 404
  t.mock.method(globalThis, 'fetch', async () => new Response('private response body', { status }))
  const path = 'alexj11324/mikka-cloud/git/ref/heads/main'
  for (status of [401, 403, 404, 500]) {
    await assert.rejects(github(path + '?access_token=private-query#private-fragment', { token: 'private-token' }), error => {
      assert.equal(selectionError(error), 'pipeline_github_request_rejected')
      assert.equal(selectionDiagnostic(error), `pipeline_github_request_rejected status=${status} path=${path}`)
      assert.equal(error.path, path)
      return true
    })
  }
  status = 403
  const fixture = await automaticPromotion(t)
  await assert.rejects(selectPromotion({ env: fixture.env, npmLatest: fixture.npmLatest,
    api: path => path.startsWith('alexj11324/mikka-cloud/contents/')
      ? github(path, { token: 'private-token' }) : fixture.api(path),
  }), error => {
    assert.equal(selectionError(error), 'pipeline_policy_unreadable')
    assert.equal(selectionDiagnostic(error), 'pipeline_policy_unreadable (pipeline_github_request_rejected status=403'
      + ' path=alexj11324/mikka-cloud/contents/docs/operations/releases/deploy-pipeline.json)')
    assert.equal(selectionDiagnostic(new Error('pipeline_required_check_failed', { cause: error })),
      'pipeline_required_check_failed (pipeline_github_request_rejected status=403'
      + ' path=alexj11324/mikka-cloud/contents/docs/operations/releases/deploy-pipeline.json)')
    return true
  })
  assert.equal(await fixture.read(), '', 'A refused promotion exports nothing to later steps')
  assert.equal((await readdir(fixture.env.RUNNER_TEMP)).includes('deploy-production'), false)
})

test('historical Actions jobs GET retries once within its original request deadline', async t => {
  const path = 'alexj11324/Mikka/actions/runs/45273976938/attempts/1/jobs'
  const paged = path + '?per_page=100&page=1#private-fragment'
  const token = 'synthetic-github-read-fixture'
  const transport = Object.assign(new TypeError('Private:TransportCredential'), { code: 'ECONNRESET' })
  for (const [label, first, jobsPath = paged] of [
    ['GitHub 500', () => new Response('private response body', { status: 500 }),
      'alexj11324/Mikka/actions/runs/44732446490/attempts/1/jobs?per_page=100&page=1'],
    ['GitHub 502', () => new Response('private response body', { status: 502 })],
    ['transport failure', () => { throw transport }],
  ]) await t.test(label, async t => {
    const signals = []
    t.mock.method(globalThis, 'fetch', async (_url, { signal }) => {
      signals.push(signal)
      return signals.length === 1 ? first() : Response.json({ total_count: 1, jobs: [{ id: 401 }] })
    })
    assert.deepEqual(await github(jobsPath, { token }), { total_count: 1, jobs: [{ id: 401 }] })
    assert.equal(signals.length, 2)
    assert.equal(signals[1], signals[0], 'the retry must share the original 60-second deadline')
  })

  await t.test('repeated HTTP and transport failures retain the terminal code and safe path', async t => {
    let calls = 0
    let failure = () => new Response('private response body', { status: 502 })
    t.mock.method(globalThis, 'fetch', async () => { calls++; return failure() })
    await assert.rejects(github(paged, { token }), error => {
      assert.equal(selectionDiagnostic(error), 'pipeline_github_request_rejected status=502 path=' + path)
      return true
    })
    assert.equal(calls, 2)
    calls = 0
    failure = () => { throw transport }
    await assert.rejects(github(paged, { token }), error => {
      assert.equal(error.cause, transport)
      assert.equal(selectionDiagnostic(error), 'pipeline_github_request_failed path=' + path)
      return true
    })
    assert.equal(calls, 2)
  })

  await t.test('other statuses, paths and writes are not retried', async t => {
    let calls = 0
    let status = 403
    t.mock.method(globalThis, 'fetch', async () => { calls++; return new Response(null, { status }) })
    await assert.rejects(github(paged, { token }), { status: 403 })
    assert.equal(calls, 1)
    status = 429
    await assert.rejects(github(paged, { token }), { status: 429 })
    assert.equal(calls, 2)
    status = 502
    await assert.rejects(github('alexj11324/Mikka/actions/runs/45273976938', { token }), { status: 502 })
    assert.equal(calls, 3)
    await assert.rejects(github(paged, { token, method: 'POST' }), { status: 502 })
    assert.equal(calls, 4)
  })

  await t.test('an exhausted deadline is not retried', async t => {
    const budget = new AbortController()
    t.mock.method(AbortSignal, 'timeout', ms => { assert.equal(ms, 60_000); return budget.signal })
    let calls = 0
    t.mock.method(globalThis, 'fetch', async () => {
      calls++
      budget.abort(new Error('test deadline exhausted'))
      throw budget.signal.reason
    })
    await assert.rejects(github(paged, { token }), error => error.cause === budget.signal.reason)
    assert.equal(calls, 1)
  })
})

test('historical Actions log reads retry a gateway outage and preserve the exact bytes', async t => {
  const path = 'alexj11324/Mikka/actions/jobs/140990527843/logs'
  const bytes = Buffer.from('reviewed deployment evidence\r\n')
  const options = { token: 'synthetic-github-read-fixture', bytes: true }
  const signals = []
  let status = 200
  const fetch = t.mock.method(globalThis, 'fetch', async (_url, { signal }) => {
    signals.push(signal)
    return signals.length === 1 ? new Response('provider busy', { status: 503 }) : new Response(bytes, { status })
  })
  assert.deepEqual(await github(path, options), bytes)
  assert.equal(fetch.mock.callCount(), 2)
  assert.equal(signals[0], signals[1])

  fetch.mock.resetCalls()
  signals.length = 0
  status = 504
  await assert.rejects(github(path, options), { message: 'pipeline_github_request_rejected', path, status: 504 })
  assert.equal(fetch.mock.callCount(), 2)
})

test('selection diagnostics drop untrusted metadata and preserve existing refusal codes', () => {
  const rejected = (status, path) => Object.assign(new Error('pipeline_github_request_rejected'), { status, path })
  for (const path of ['https://private.invalid/token', 'other/Mikka/actions/runs/1', 'alexj11324/Mikka/private\n::error::secret',
    'alexj11324/Mikka/%0Asecret', 'alexj11324/Mikka/' + 'a'.repeat(512), undefined]) {
    assert.equal(selectionDiagnostic(rejected('403 private-token', path)), 'pipeline_github_request_rejected')
  }
  for (const status of [0, 200, 399, 600, 403.5, NaN, undefined])
    assert.equal(selectionDiagnostic(rejected(status)), 'pipeline_github_request_rejected')
  assert.equal(selectionDiagnostic(rejected(404, 'alexj11324/Mikka/actions/runs/1?private-query#private-fragment')),
    'pipeline_github_request_rejected status=404 path=alexj11324/Mikka/actions/runs/1')
  const refusal = new Error('pipeline_daemon_latest_behind', { cause: new Error('npm:latestUnreadable') })
  assert.equal(selectionDiagnostic(refusal), 'pipeline_daemon_latest_behind (npm:latestUnreadable)')
  const cycle = new Error('pipeline_policy_unreadable')
  cycle.cause = cycle
  assert.equal(selectionDiagnostic(cycle), 'pipeline_policy_unreadable')
  assert.equal(selectionDiagnostic(new Error('private message', { cause: new Error('private cause') })), 'pipeline_selection_failed')
})

test('selector CLI prints the rejected request and fails without exporting deployment inputs', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'mikka-selection-rejection-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const fixture = 'data:text/javascript,' + encodeURIComponent("globalThis.fetch = async () => new Response('private response body', { status: 404 })")
  const result = spawnSync(process.execPath, ['--import', fixture, 'scripts/release/pipeline-inputs.mjs'], {
    cwd: new URL('../..', import.meta.url), encoding: 'utf8', timeout: 10_000,
    env: { GITHUB_REPOSITORY: repo.full_name, GITHUB_REPOSITORY_ID: String(repo.id), GITHUB_REPOSITORY_OWNER_ID: '183887963',
      GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'workflow_dispatch', MIKKA_DEPLOYMENT_PHASE: 'pipeline-stage',
      GITHUB_ACTOR_ID: '183887963', GITHUB_ACTOR: 'alexj11324', GITHUB_TRIGGERING_ACTOR: 'alexj11324', INPUT_RELEASE_RUN: '101', RUNNER_TEMP: directory, GITHUB_ENV: join(directory, 'env'),
      GITHUB_OUTPUT: join(directory, 'output'), GH_TOKEN: 'private-token' },
  })
  assert.equal(result.status, 1)
  assert.equal(result.stdout, '')
  assert.equal(result.stderr, 'pipeline_github_request_rejected status=404 path=alexj11324/Mikka/actions/runs/101\n')
  assert.deepEqual(await readdir(directory), ['deploy-pipeline'])
})

test('the real selector CLI admits Mergify provenance but still refuses a source-only run with no manifest', async t => {
  const bot = { id: 37929162, login: 'mergify[bot]' }
  const original = { ...run(), actor: bot, triggering_actor: bot }
  const bytes = zipped({ 'release-manifest.json': manifestFixture() })
  const artifact = { id: 301, name: 'release-manifest-101-2', expired: false, size_in_bytes: bytes.length,
    digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
    workflow_run: { id: 101, head_sha: source, head_branch: 'main', repository_id: repo.id, head_repository_id: repo.id } }
  for (const hasManifest of [false, true]) await t.test(hasManifest ? 'complete but superseded' : 'source-only, zero artifacts', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'mikka-mergify-selection-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    const eventPath = join(directory, 'event.json'), output = join(directory, 'output')
    await writeFile(eventPath, JSON.stringify(event(original)))
    // Only GitHub reads are substituted; execute the original CLI, ZIP reader and source checks.
    const fixture = 'data:text/javascript,' + encodeURIComponent(`
      import assert from 'node:assert/strict';
      globalThis.fetch = async (url, options) => {
        assert.equal(options.method, 'GET');
        const parsed = new URL(url), path = parsed.pathname;
        assert.equal(parsed.origin, 'https://api.github.com');
        assert.ok(path.startsWith('/repositories/1427517699/'));
        if (path.endsWith('/runs/101/attempts/2')) return Response.json(${JSON.stringify(original)});
        if (path.endsWith('/runs/101/artifacts')) return Response.json(${JSON.stringify({ total_count: hasManifest ? 1 : 0, artifacts: hasManifest ? [artifact] : [] })});
        if (path.endsWith('/artifacts/301/zip')) return new Response(Buffer.from('${bytes.toString('base64')}', 'base64'));
        if (path.endsWith('/git/ref/heads/main')) return Response.json({ object: { sha: '${'b'.repeat(40)}' } });
        assert.fail('Unexpected GitHub read');
      };
    `)
    const result = spawnSync(process.execPath, ['--import', fixture, 'scripts/release/pipeline-inputs.mjs'], {
      cwd: new URL('../..', import.meta.url), encoding: 'utf8', timeout: 10_000,
      env: { PATH: process.env.PATH, GITHUB_REPOSITORY: repo.full_name, GITHUB_REPOSITORY_ID: String(repo.id),
        GITHUB_REPOSITORY_OWNER_ID: '183887963', GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'workflow_run',
        GITHUB_ACTOR_ID: String(bot.id), GITHUB_ACTOR: bot.login, GITHUB_TRIGGERING_ACTOR: bot.login,
        GITHUB_EVENT_PATH: eventPath, RUNNER_TEMP: directory, GITHUB_ENV: join(directory, 'env'),
        GITHUB_OUTPUT: output, GH_TOKEN: 'synthetic-github-read-fixture' },
    })
    assert.ifError(result.error)
    assert.equal(result.signal, null)
    assert.equal(result.status, hasManifest ? 0 : 1)
    assert.equal(result.stderr, hasManifest ? '' : 'pipeline_original_artifact_required\n')
    assert.equal(result.stdout, hasManifest ? JSON.stringify({ status: 'superseded', source }) + '\n' : '')
    if (hasManifest) assert.equal(await readFile(output, 'utf8'), `status=superseded\nsource=${source}\n`)
    else await assert.rejects(readFile(output), { code: 'ENOENT' })
    await assert.rejects(readFile(join(directory, 'env')), { code: 'ENOENT' })
    assert.deepEqual(await readdir(join(directory, 'deploy-pipeline')), [])
  })
})

function zipped(files) {
  return execFileSync('python3', ['-c',
    'import io,json,sys,zipfile\nb=io.BytesIO()\nwith zipfile.ZipFile(b,"w") as z:\n for name,value in json.loads(sys.argv[1]).items(): z.writestr(name,json.dumps(value))\nsys.stdout.buffer.write(b.getvalue())', JSON.stringify(files)])
}

function qualificationFixture({ id = 501, artifactId = 601, privateSource = 'f'.repeat(40), runNumber = id } = {}) {
  const original = { ...run(), id, run_number: runNumber, run_attempt: 1, path: '.github/workflows/cloud-services-ci.yml', event: 'workflow_dispatch' }
  const context = { provider: 'github-actions', repository: repo.full_name, publicSource: original.head_sha, privateSource,
    branch: 'main', ref: 'refs/heads/main', workflowRef: `${repo.full_name}/${original.path}@refs/heads/main`,
    workflowSha: original.head_sha, runId: String(id), runAttempt: '1', actorId: '183887963', buildId: `${id}-1` }
  const qualifiedArtifact = { privateSource, modelSource: 'e'.repeat(40), publicSource: context.publicSource,
    runId: context.runId, runAttempt: context.runAttempt, localImageId: 'sha256:' + 'f'.repeat(64),
    workerDigest: '1'.repeat(64), githubWebhookDigest: '3'.repeat(64), manifestSha256: '2'.repeat(64) }
  const stages = [
    'platform', 'github-source-download', 'submodule', 'install-private', 'install-public', 'browser-install', 'browser-platform',
    'ops-python', 'ops-contracts', 'typecheck-core', 'typecheck-models', 'typecheck-ui', 'postgres17-core-models-and-eve', 'vercel-build',
    'vercel-startup', 'browser-capture', 'node-build', 'artifact-check', 'worker-dry-run', 'docker-build', 'image-postgres-runtime',
    'current-public-postgres17',
  ].map(name => ({ name, exit: 0 }))
  const { privateSource: pinnedSource, ...publicContext } = context
  const receipt = { version: 1, context: { ...publicContext, sha: pinnedSource }, qualifiedArtifact, stages,
    publicMainCompatibilitySha: 'c'.repeat(40), artifactSha256: 'd'.repeat(64),
    databaseIntegration: 'isolated-postgresql-17-core-models-and-eve', imageRuntimeExecutor: 'image-files-node24', publication: 'none' }
  const registryDigest = 'sha256:' + '1'.repeat(64)
  const reference = 'registry.cloudflare.com/d8f6630c7869111a5139bc5ed4d24ace/mikka-cloud-services@' + registryDigest
  const packet = { version: 1, publication: 'registry-only', context, receipt,
    cloudArtifact: { ...qualifiedArtifact, image: reference, reference, registryDigest } }
  const bytes = zipped({ 'receipt.json': packet })
  const artifact = { id: artifactId, name: `cloud-services-ci-receipt-${id}-1`, expired: false, size_in_bytes: bytes.length,
    digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'), workflow_run: {
      id, head_sha: source, head_branch: 'main', repository_id: repo.id, head_repository_id: repo.id } }
  const job = { id: id + 5000, run_id: id, run_attempt: 1, name: 'qualify', head_sha: source, status: 'completed', conclusion: 'success',
    steps: ['Qualify the pinned Cloud Services source', 'Verify the Cloud Services qualification',
      'Publish the qualified Cloud Services artifact', 'Upload the qualification receipt'].map(name => ({ name, status: 'completed', conclusion: 'success' })) }
  const log = `MIKKA_GITHUB_CLOUD_CI_RECEIPT=${JSON.stringify(packet)}\n` + stockUploadLog(artifact)
  return { original, artifact, bytes, job, log }
}

function qualificationRequests(evidence, comparisons = {}, reportedRuns = evidence.length, historyPage) {
  return path => {
    if (path.includes('workflows/cloud-services-ci.yml/runs?')) return historyPage
      ? historyPage(Number(/(?:\?|&)page=(\d+)$/.exec(path)?.[1]), path)
      : { total_count: reportedRuns, workflow_runs: evidence.map(value => value.listed ?? value.original) }
    for (const { original, attemptRun = original, artifact, artifacts = [artifact],
      artifactPage, bytes, job, jobs = [job], log } of evidence) {
      const attempt = `/runs/${original.id}/attempts/${original.run_attempt}`
      if (path.endsWith(attempt)) return attemptRun
      if (path.includes(attempt + '/jobs?')) return { total_count: jobs.length, jobs }
      if (path.includes(`/runs/${original.id}/artifacts?`)) {
        if (artifactPage) return artifactPage(Number(/(?:\?|&)page=(\d+)$/.exec(path)?.[1]))
        return { total_count: artifacts.length, artifacts }
      }
      if (path.endsWith(`/artifacts/${artifact.id}/zip`)) return bytes
      if (path.endsWith(`/jobs/${job.id}/logs`)) return Buffer.from(log)
    }
    return comparisons[path]
  }
}

// A paused production: the owner dispatches pipeline-promote naming staging run 199 and its commit.
async function manualPromotion(t, change = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'mikka-manual-promotion-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const deploy = '.github/workflows/cloudflare-app-deploy.yml'
  const bot = { id: 118344674, login: 'github-merge-queue[bot]' }
  const env = { GITHUB_REPOSITORY: repo.full_name, GITHUB_REPOSITORY_ID: String(repo.id), GITHUB_REPOSITORY_OWNER_ID: '183887963',
    GITHUB_REF: 'refs/heads/main', GITHUB_ACTOR_ID: '183887963', GITHUB_ACTOR: 'alexj11324', GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_ENV: join(directory, 'env'), RUNNER_TEMP: directory, GITHUB_RUN_ID: '201', GITHUB_RUN_ATTEMPT: '1',
    MIKKA_DEPLOYMENT_PHASE: 'pipeline-promote', INPUT_PIPELINE_RUN: '199', INPUT_PROMOTE_SOURCE: source,
    INPUT_CLOUD_SOURCE: 'f'.repeat(40), GITHUB_SHA: 'e'.repeat(40), GITHUB_WORKFLOW_SHA: 'e'.repeat(40),
    GITHUB_WORKFLOW_REF: repo.full_name + '/.github/workflows/cloudflare-app-deploy.yml@refs/heads/main', ...change.env }
  if (!('GITHUB_TRIGGERING_ACTOR' in env)) env.GITHUB_TRIGGERING_ACTOR = change.triggeringActor?.login ?? env.GITHUB_ACTOR
  await writeFile(env.GITHUB_ENV, '')
  const manifest = manifestFixture()
  const stageRun = { ...run(), id: 199, run_attempt: 1, path: deploy, event: 'workflow_run', actor: bot, triggering_actor: bot, ...change.stageRun }
  const dispatcher = change.dispatcher ?? { id: Number(env.GITHUB_ACTOR_ID), login: env.GITHUB_ACTOR }
  const current = { ...run(), id: 201, run_attempt: 1, path: deploy, event: 'workflow_dispatch', status: 'in_progress', conclusion: null,
    head_sha: 'e'.repeat(40), actor: dispatcher, triggering_actor: change.triggeringActor ?? dispatcher, ...change.current }
  const policy = change.policy ?? { version: 1, autoProduction: false, mobileProduction: false,
    promoters: [{ id: 183887963, login: 'alexj11324', note: 'owner' }, { id: 158243242, login: 'devin-ai-integration[bot]', note: 'Devin' }],
    requiredChecks: { production: change.productionChecks ?? [], desktop: [], mobile: [] } }
  const policyBytes = Buffer.from(typeof policy === 'string' ? policy : JSON.stringify(policy))
  const policyRecord = { type: 'file', path: 'docs/operations/releases/deploy-pipeline.json', encoding: 'base64', size: policyBytes.length,
    content: policyBytes.toString('base64'), sha: createHash('sha1').update('blob ' + policyBytes.length + '\0').update(policyBytes).digest('hex') }
  const readQualification = qualificationRequests([qualificationFixture()])
  const packet = (origin, id, prefix, files, sha = source) => {
    const bytes = zipped(files)
    return { bytes, artifact: { id, name: `${prefix}-${origin.id}-${origin.run_attempt}`, expired: false, size_in_bytes: bytes.length,
      digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'), workflow_run: {
        id: origin.id, head_sha: sha, head_branch: 'main', repository_id: repo.id, head_repository_id: repo.id } } }
  }
  const summary = { version: 1, target: 'staging', status: 'passed', productionPromoted: false, verification: { status: 'pass' },
    deployment: { runId: '199', runAttempt: '1' },
    origin: { source, runId: '101', runAttempt: '2', artifactId: '301', event: 'push', archiveSha256: 'e'.repeat(64) }, ...change.summary }
  const packets = { 101: packet(run(), 301, 'release-manifest', { 'release-manifest.json': manifest }),
    199: packet(stageRun, 401, 'deploy-pipeline', { 'release-manifest.json': change.stagedManifest ?? manifest, 'pipeline-summary.json': summary },
      stageRun.head_sha) }
  // The serving production baseline: an earlier automatic promotion of an older commit.
  const older = 'c'.repeat(40)
  const oldRelease = { ...run(), id: 90, run_attempt: 1, head_sha: older }
  const production = { ...run(), id: 150, run_attempt: 1, path: deploy, event: 'workflow_run', head_sha: older }
  packets[90] = packet(oldRelease, 290, 'release-manifest', { 'release-manifest.json': manifestFixture(older) }, older)
  packets[150] = packet(production, 450, 'deploy-production', { 'release-manifest.json': manifestFixture(older), 'pipeline-summary.json': {
    version: 1, target: 'production', status: 'passed', verification: { status: 'pass' }, deployment: { runId: '150', runAttempt: '1' },
    origin: { runId: '90', runAttempt: '1', artifactId: '290' } } }, older)
  // A later staging writer: a pipeline-rollback dispatch that restored the previous staging release.
  const newer = { ...run(), id: 200, run_attempt: 1, path: deploy, event: 'workflow_dispatch' }
  packets[200] = packet(newer, 402, 'deploy-pipeline', { 'release-manifest.json': manifest, 'pipeline-summary.json': {
    version: 1, target: 'staging', status: 'passed', verification: { status: 'pass' }, deployment: { runId: '200', runAttempt: '1' },
    rollback: { status: 'passed' }, origin: summary.origin, previousOrigin: summary.origin, ...change.newerSummary } })
  const stageJobs = change.stageJobs ?? [{ id: 7199, name: 'pipeline', status: 'completed', conclusion: 'success', steps: [
    { ...execution(2), name: 'Deploy and verify staged service manifest', status: 'completed', conclusion: 'success' },
    { name: 'Upload pipeline receipts', status: 'completed', conclusion: 'success' }] },
    { name: 'pipeline-production', status: 'completed', conclusion: 'skipped' }]
  const calls = []
  const api = async path => {
    calls.push(path)
    if (path.endsWith('/runs/101/attempts/2')) return { ...run(), ...change.producerRun }
    if (path.endsWith('/runs/201/attempts/1')) return current
    if (path === 'alexj11324/mikka-cloud/contents/docs/operations/releases/deploy-pipeline.json?ref=' + 'f'.repeat(40)) return policyRecord
    if (path.endsWith(`/contents/packages/protocol/src/device.ts?ref=${source}`))
      return { encoding: 'base64', content: Buffer.from(`export const MIN_DAEMON_VERSION = '${change.daemonFloor ?? '0.0.456'}'\n`).toString('base64') }
    if (path.includes(`/commits/${source}/check-runs?`)) return { total_count: 1, check_runs: change.checkRuns ?? [] }
    if (path.endsWith('/actions/runs/601')) return { id: 601, path: '.github/workflows/browser-gate.yml', head_sha: source, head_branch: 'main', status: 'completed',
      conclusion: 'success', event: 'push', repository: { id: 1427517699 }, head_repository: { id: 1427517699 } }
    if (path.endsWith('/actions/jobs/1')) return { id: 1, run_id: 601, name: 'Browser e2e', head_sha: source, status: 'completed', conclusion: 'success' }
    if (path.endsWith('/runs/90/attempts/1')) return oldRelease
    if (path.endsWith('/actions/runs/199')) return stageRun
    if (path.includes('/runs/199/attempts/1/jobs?')) return { total_count: stageJobs.length, jobs: stageJobs }
    for (const [id, value] of Object.entries(packets)) {
      if (path.includes(`/runs/${id}/artifacts?`)) return { total_count: 1, artifacts: [value.artifact] }
      if (path.endsWith(`/artifacts/${value.artifact.id}/zip`)) return value.bytes
    }
    if (path.endsWith('mikka-cloud/git/ref/heads/main')) return { object: { sha: 'f'.repeat(40) } }
    if (path.includes('workflows/cloudflare-app-deploy.yml/runs?')) {
      const runs = [current, ...(change.newerStaging ? [newer] : []), stageRun, ...(change.production ? [production] : [])]
      return { total_count: runs.length, workflow_runs: runs }
    }
    if (path.endsWith('/jobs/7199/logs')) return Buffer.from((change.stagePhases ?? ['pipeline-stage', 'pipeline-stage'])
      .map(phase => `2026-11-30T23:04:31.9999985Z   MIKKA_DEPLOYMENT_PHASE: ${phase}\n`).join('')
      + 'Artifact deploy-pipeline-199-1.zip successfully finalized.\nArtifact ID 401\n')
    if (path.includes('workflows/cloudflare-api-image.yml/runs?')) {
      const builds = (change.builds ?? [run()]).filter(build => path.includes(`head_sha=${build.head_sha}`))
      return { total_count: builds.length, workflow_runs: builds }
    }
    // Another build of the same commit: it has its own release manifest.
    for (const build of change.builds ?? []) if (build.id !== 101 && path.includes(`/runs/${build.id}/artifacts?`))
      return { total_count: 1, artifacts: [{ id: 900, name: `release-manifest-${build.id}-${build.run_attempt}`, expired: false }] }
    if (path.includes('/runs/200/attempts/1/jobs?')) return { total_count: 1, jobs: [{ id: 7200, name: 'pipeline', status: 'completed', conclusion: 'success',
      steps: [{ ...execution(3), name: 'Deploy and verify staged service manifest', conclusion: 'success' }] }] }
    if (path.endsWith('/jobs/7200/logs')) return Buffer.from('Artifact deploy-pipeline-200-1.zip successfully finalized.\nArtifact ID 402\n')
    if (path.includes('/runs/150/attempts/1/jobs?')) return { total_count: 1, jobs: [{ id: 7150, name: 'pipeline-production', status: 'completed',
      conclusion: 'success', steps: [{ ...execution(), name: 'Promote and verify the staged service manifest', conclusion: 'success' }] }] }
    if (path.endsWith('/jobs/7150/logs')) return Buffer.from('Artifact deploy-production-150-1.zip successfully finalized.\nArtifact ID 450\n')
    if (path.endsWith(`/compare/${older}...${source}`)) return { status: change.compare ?? 'ahead' }
    const qualified = readQualification(path)
    if (qualified !== undefined) return qualified
    assert.fail('Unexpected manual promotion request: ' + path)
  }
  return { env, api, calls, read: () => readFile(env.GITHUB_ENV, 'utf8'), npmLatest: async () => ('npmLatest' in change ? change.npmLatest : '0.0.500') }
}

test('a paused production promotes only the staging run and commit a listed promoter names in a dispatch', async t => {
  for (const production of [false, true]) {
    const f = await manualPromotion(t, { production })
    const result = await selectPromotion({ env: f.env, api: f.api, npmLatest: f.npmLatest })
    assert.deepEqual(result, { status: 'selected', source, operations: 'f'.repeat(40), report: join(f.env.RUNNER_TEMP, 'deploy-production') })
    const variables = Object.fromEntries((await f.read()).trim().split('\n').map(line => line.split('=')))
    assert.equal(variables.MIKKA_STAGE_RUN_ID, '199')
    assert.equal(variables.MIKKA_STAGE_RUN_ATTEMPT, '1')
    assert.equal(variables.MIKKA_STAGE_ARTIFACT_ID, '401')
    assert.equal(variables.MIKKA_RELEASE_RUN_ID, '101')
    assert.equal(variables.MIKKA_CF_OPERATIONS_SHA, 'f'.repeat(40))
    assert.equal(variables.MIKKA_PRODUCTION_RELEASE_RUN_ID, production ? '90' : undefined)
    assert.equal(f.calls.some(path => path.includes('/compare/')), production)
  }
  // An agent on the promoters list promotes exactly like the owner; a required production check must pass.
  const devin = { GITHUB_ACTOR_ID: '158243242', GITHUB_ACTOR: 'devin-ai-integration[bot]' }
  const agent = await manualPromotion(t, { env: devin })
  assert.equal((await selectPromotion({ env: agent.env, api: agent.api, npmLatest: agent.npmLatest })).status, 'selected')
  const e2e = { name: 'browser-e2e', kind: 'check-run', repository: 'public', checkRun: 'Browser e2e', workflow: '.github/workflows/browser-gate.yml' }
  const passed = await manualPromotion(t, { productionChecks: [e2e], checkRuns: [{ name: 'Browser e2e', head_sha: source, status: 'completed',
    conclusion: 'success', app: { id: 15368 }, details_url: 'https://github.com/alexj11324/Mikka/actions/runs/601/job/1' }] })
  assert.equal((await selectPromotion({ env: passed.env, api: passed.api, npmLatest: passed.npmLatest })).status, 'selected')
})

test('a listed promoter can select a fully evidenced Mergify build and staging run without granting the bot promotion', async t => {
  const bot = { id: 37929162, login: 'mergify[bot]' }
  const f = await manualPromotion(t, { producerRun: { actor: bot, triggering_actor: bot },
    stageRun: { actor: bot, triggering_actor: bot } })
  const result = await selectPromotion({ env: f.env, api: f.api, npmLatest: f.npmLatest })
  assert.equal(result.status, 'selected')
  assert.equal(result.source, source)
  const variables = Object.fromEntries((await f.read()).trim().split('\n').map(line => line.split('=')))
  assert.equal(variables.MIKKA_STAGE_RUN_ID, '199')
  assert.equal(variables.MIKKA_RELEASE_RUN_ID, '101')
  assert.equal(f.env.GITHUB_ACTOR, 'alexj11324')
})

test('a manual promotion refuses other actors, missing or mismatched inputs, unfinished staging and downgrades', async t => {
  const untrusted = async () => assert.fail('An untrusted dispatch must not read GitHub')
  for (const [env, code] of [
    [{ GITHUB_ACTOR_ID: '118344674', GITHUB_ACTOR: 'github-merge-queue[bot]' }, /pipeline_actor_untrusted/],
    [{ GITHUB_ACTOR_ID: '41898282', GITHUB_ACTOR: 'github-actions[bot]' }, /pipeline_actor_untrusted/],
    [{ GITHUB_WORKFLOW_REF: repo.full_name + '/.github/workflows/cloudflare-app-deploy.yml@refs/heads/feature' }, /pipeline_workflow_ref_required/],
    [{ GITHUB_WORKFLOW_SHA: 'd'.repeat(40) }, /pipeline_workflow_ref_required/],
    [{ MIKKA_DEPLOYMENT_PHASE: 'pipeline-stage' }, /pipeline_deployment_phase_invalid/],
    [{ INPUT_PIPELINE_RUN: '' }, /pipeline_promotion_stage_run_required/],
    [{ INPUT_PIPELINE_RUN: '201' }, /pipeline_promotion_stage_run_required/],
    [{ INPUT_PROMOTE_SOURCE: '' }, /pipeline_promotion_source_required/],
    [{ GITHUB_EVENT_NAME: 'push' }, /pipeline_workflow_run_event_required/],
  ]) {
    const f = await manualPromotion(t, { env })
    await assert.rejects(selectPromotion({ env: f.env, api: untrusted }), code, JSON.stringify(env))
  }
  const failedJob = [{ name: 'pipeline', status: 'completed', conclusion: 'failure', steps: [] }]
  const rolledBack = { rollback: { status: 'passed' } }
  for (const [change, code] of [
    [{ env: { INPUT_PROMOTE_SOURCE: 'd'.repeat(40) } }, /pipeline_promotion_source_mismatch/],
    [{ env: { INPUT_CLOUD_SOURCE: 'e'.repeat(40) } }, /pipeline_operations_source_must_be_current_main/],
    [{ stageRun: { event: 'workflow_dispatch' } }, /pipeline_run_actor_untrusted/],
    [{ stageRun: { event: 'push' } }, /pipeline_run_event_mismatch/],
    [{ stageRun: { conclusion: 'failure' } }, /pipeline_run_unsuccessful/],
    [{ stageRun: { actor: { id: 7, login: 'outsider' } } }, /pipeline_run_actor_untrusted/],
    [{ stageJobs: failedJob }, /pipeline_stage_incomplete/],
    [{ summary: rolledBack }, /pipeline_stage_rollback_rejected/],
    [{ summary: { status: 'failed' } }, /pipeline_stage_incomplete/],
    [{ summary: { target: 'production' } }, /pipeline_stage_target_mismatch/],
    [{ summary: { verification: { status: 'fail' } } }, /pipeline_summary_verification_required/],
    [{ summary: { deployment: { runId: '198', runAttempt: '1' } } }, /pipeline_deployment_summary_run_mismatch/],
    [{ stagedManifest: manifestFixture('d'.repeat(40)) }, /pipeline_stage_manifest_mismatch/],
    [{ production: true, compare: 'behind' }, /pipeline_promotion_downgrade_rejected/],
    [{ production: true, compare: 'diverged' }, /pipeline_promotion_downgrade_rejected/],
    // A candidate whose daemon floor is above npm latest would refuse every installed daemon.
    [{ daemonFloor: '0.0.501' }, /pipeline_daemon_latest_behind/],
    [{ npmLatest: undefined, daemonFloor: '0.0.1' }, /pipeline_daemon_latest_behind/],
    [{ daemonFloor: 'next' }, /pipeline_daemon_floor_unreadable/],
    // A rollback (or any later staging run) since the candidate staged makes it no longer promotable.
    [{ newerStaging: true }, /pipeline_stage_not_current/],
    [{ triggeringActor: { id: 158243242, login: 'devin-ai-integration[bot]' }, env: { GITHUB_TRIGGERING_ACTOR: 'alexj11324' } }, /pipeline_run_identity_mismatch/],
    [{ policy: { version: 1, autoProduction: false, mobileProduction: false, promoters: [{ id: 183887963, login: 'alexj11324', note: 'owner' }],
      requiredChecks: { production: [], desktop: [], mobile: [] } } }, /pipeline_promoters_diverged/],
    // Gate on the promoters list and the run's real identity, including a re-run by someone else.
    [{ env: { GITHUB_ACTOR_ID: '7', GITHUB_ACTOR: 'outsider' } }, /pipeline_actor_not_promoter/],
    [{ triggeringActor: { id: 7, login: 'outsider' } }, /pipeline_actor_not_promoter/],
    [{ env: { GITHUB_ACTOR: 'renamed' } }, /pipeline_actor_not_promoter/],
    [{ current: { actor: { id: 158243242, login: 'devin-ai-integration[bot]' } } }, /pipeline_run_identity_mismatch/],
    [{ current: { head_branch: 'feature' } }, /pipeline_run_identity_mismatch/],
    [{ current: { path: '.github/workflows/other.yml' } }, /pipeline_run_identity_mismatch/],
    [{ policy: { version: 1, autoProduction: false, mobileProduction: false, promoters: [], requiredChecks: { production: [], desktop: [], mobile: [] } } }, /pipeline_actor_not_promoter/],
    [{ policy: { version: 1, autoProduction: false, mobileProduction: false, requiredChecks: { production: [], desktop: [], mobile: [] } } }, /pipeline_policy_unreadable/],
    [{ policy: '{not json' }, /pipeline_policy_unreadable/],
    [{ productionChecks: [{ name: 'browser-e2e', kind: 'check-run', repository: 'public', checkRun: 'Browser e2e', workflow: '.github/workflows/browser-gate.yml' }],
      checkRuns: [{ name: 'Browser e2e', head_sha: source, status: 'completed', conclusion: 'failure' }] }, /pipeline_required_check_failed/],
    [{ productionChecks: [{ name: 'mobile-smoke', kind: 'builtin' }] }, /pipeline_required_check_failed/],
  ]) {
    const f = await manualPromotion(t, change)
    await assert.rejects(selectPromotion({ env: f.env, api: f.api, npmLatest: f.npmLatest }), code, JSON.stringify(change))
    assert.equal(await f.read(), '', 'A refused promotion exports nothing to later steps')
  }
})

// A promoter dispatched pipeline-stage on main at the commit it staged (no release_run: the selector took
// that commit's own CI build). Provenance is the commit and its build, not the trigger event.
const owner = { id: 183887963, login: 'alexj11324' }
const devin = { id: 158243242, login: 'devin-ai-integration[bot]' }
const dispatchedStage = (patch = {}) => ({ event: 'workflow_dispatch', actor: owner, triggering_actor: owner, ...patch })

test('a promoter-dispatched pipeline-stage of the main commit it ran at is promotable like a merge-triggered one', async t => {
  for (const stageRun of [dispatchedStage(), dispatchedStage({ actor: devin, triggering_actor: devin })]) {
    const f = await manualPromotion(t, { stageRun })
    const result = await selectPromotion({ env: f.env, api: f.api, npmLatest: f.npmLatest })
    assert.equal(result.status, 'selected')
    assert.equal(result.source, source)
    const variables = Object.fromEntries((await f.read()).trim().split('\n').map(line => line.split('=')))
    assert.equal(variables.MIKKA_STAGE_RUN_ID, '199')
    assert.equal(variables.MIKKA_RELEASE_RUN_ID, '101')
  }
  // A later staging run that failed before any migration or service write changed nothing: the
  // dispatched stage is still what staging serves, so it stays promotable.
  for (const failedStep of ['artifacts', 'existing-resources']) {
    const f = await manualPromotion(t, { stageRun: dispatchedStage(), newerStaging: true,
      newerSummary: { status: 'failed', failedStep, rollback: undefined, previousOrigin: undefined } })
    assert.equal((await selectPromotion({ env: f.env, api: f.api, npmLatest: f.npmLatest })).status, 'selected', failedStep)
  }
})

test('a dispatched staging run is refused from another ref, actor or phase, for another commit, or after a partial write', async t => {
  const stageAll = [{ id: 7199, name: 'deploy-application', status: 'completed', conclusion: 'success', steps: [
    { ...execution(2), name: 'Deploy the reviewed public artifacts and verify the selected phase', status: 'completed', conclusion: 'success' }] },
    { name: 'pipeline', status: 'completed', conclusion: 'skipped', steps: [] }]
  const promoteOnly = [{ name: 'pipeline', status: 'completed', conclusion: 'skipped', steps: [] },
    { name: 'pipeline-production', status: 'completed', conclusion: 'success', steps: [] }]
  const outsider = { id: 7, login: 'outsider' }
  for (const [change, code] of [
    // Dispatched from a branch other than main.
    [{ stageRun: dispatchedStage({ head_branch: 'feature' }) }, /pipeline_run_branch_required/],
    // Not a listed promoter, a re-run by someone else, a renamed account, or automation identities.
    [{ stageRun: dispatchedStage({ actor: outsider, triggering_actor: outsider }) }, /pipeline_run_actor_untrusted/],
    [{ stageRun: dispatchedStage({ triggering_actor: outsider }) }, /pipeline_run_actor_untrusted/],
    [{ stageRun: dispatchedStage({ actor: { id: 183887963, login: 'renamed' } }) }, /pipeline_run_actor_untrusted/],
    [{ stageRun: dispatchedStage({ actor: { id: 37929162, login: 'mergify[bot]' }, triggering_actor: { id: 37929162, login: 'mergify[bot]' } }) },
      /pipeline_run_actor_untrusted/],
    [{ stageRun: dispatchedStage({ actor: { id: 359292689, login: 'mikka-aspectly-labs[bot]' },
      triggering_actor: { id: 359292689, login: 'mikka-aspectly-labs[bot]' } }) }, /pipeline_run_actor_untrusted/],
    // Not a pipeline-stage: stage-all (deploy-application), a pipeline-rollback, or a promote dispatch.
    [{ stageRun: dispatchedStage(), stageJobs: stageAll }, /pipeline_stage_incomplete/],
    [{ stageRun: dispatchedStage(), summary: { rollback: { status: 'passed' } } }, /pipeline_stage_rollback_rejected/],
    [{ stageRun: dispatchedStage(), stageJobs: promoteOnly }, /pipeline_stage_incomplete/],
    // The staged build is not of the main commit the run was dispatched at (main moved, or a replay).
    [{ stageRun: dispatchedStage({ head_sha: 'd'.repeat(40) }) }, /pipeline_promotion_stage_not_main_head/],
    // A release_run replay of another build of the same commit: not the build the selector takes.
    [{ stageRun: dispatchedStage(), builds: [{ ...run(), id: 103, run_attempt: 1 }] }, /pipeline_promotion_stage_not_main_head/],
    [{ stageRun: dispatchedStage(), builds: [{ ...run(), run_attempt: 3 }] }, /pipeline_promotion_stage_not_main_head/],
    [{ stageRun: dispatchedStage(), builds: [] }, /pipeline_promotion_stage_not_main_head/],
    // Positive proof of phase from the job log: a pipeline-rollback (even one whose summary lacks a
    // rollback block), a log without the phase, or mixed phases are refused.
    [{ stageRun: dispatchedStage(), stagePhases: ['pipeline-rollback'] }, /pipeline_stage_phase_unproven/],
    [{ stageRun: dispatchedStage(), stagePhases: ['pipeline-stage', 'pipeline-rollback'] }, /pipeline_stage_phase_unproven/],
    [{ stageRun: dispatchedStage(), stagePhases: [] }, /pipeline_stage_phase_unproven/],
    // A staging failure rehearsal is never promotable.
    [{ stageRun: dispatchedStage(), summary: { verification: { status: 'pass', failureDrill: { kind: 'route-404', status: 404 } } } },
      /pipeline_stage_failure_drill_rejected/],
    [{ summary: { verification: { status: 'pass', failureDrill: { kind: 'route-404', status: 404 } } } }, /pipeline_stage_failure_drill_rejected/],
    // A later staging write that failed part-way (or a rollback) leaves staging no longer what was staged.
    [{ stageRun: dispatchedStage(), newerStaging: true, newerSummary: { status: 'failed', failedStep: 'services', rollback: undefined } },
      /pipeline_stage_not_current/],
    [{ stageRun: dispatchedStage(), newerStaging: true }, /pipeline_stage_not_current/],
    [{ stageRun: dispatchedStage(), summary: { status: 'failed', failedStep: 'existing-resources' } }, /pipeline_stage_incomplete/],
  ]) {
    const f = await manualPromotion(t, change)
    await assert.rejects(selectPromotion({ env: f.env, api: f.api, npmLatest: f.npmLatest }), code, JSON.stringify(change))
    assert.equal(await f.read(), '', 'A refused promotion exports nothing to later steps')
  }
})

test('a pending production check holds an automatic promotion back and refuses a manual one, before any input is written', async t => {
  const e2e = { name: 'browser-e2e', kind: 'check-run', repository: 'public', checkRun: 'Browser e2e', workflow: '.github/workflows/browser-gate.yml' }
  const pending = { productionChecks: [e2e], checkRuns: [{ name: 'Browser e2e', head_sha: source, status: 'in_progress', conclusion: null }] }
  const automatic = await automaticPromotion(t, pending)
  assert.equal((await selectPromotion({ env: automatic.env, api: automatic.api, npmLatest: automatic.npmLatest })).status, 'not-ready')
  const manual = await manualPromotion(t, pending)
  await assert.rejects(selectPromotion({ env: manual.env, api: manual.api, npmLatest: manual.npmLatest }), /pipeline_required_check_failed/)
  for (const f of [automatic, manual]) {
    assert.equal(await f.read(), '')
    assert.equal((await readdir(f.env.RUNNER_TEMP)).includes('deploy-production'), false)
  }
})

test('a staging run whose automatic promotion was held back for a pending check stays promotable by hand once it passes', async t => {
  const e2e = { name: 'browser-e2e', kind: 'check-run', repository: 'public', checkRun: 'Browser e2e', workflow: '.github/workflows/browser-gate.yml' }
  const pendingRun = { name: 'Browser e2e', head_sha: source, status: 'in_progress', conclusion: null }
  // 1. The merge-triggered run stages, then its production job finds the required check still running.
  const automatic = await automaticPromotion(t, { productionChecks: [e2e], checkRuns: [pendingRun] })
  const held = await selectPromotion({ env: automatic.env, api: automatic.api, npmLatest: automatic.npmLatest })
  assert.equal(held.status, 'not-ready')
  assert.equal(await automatic.read(), '')
  // 2. The production job succeeds with every writer step skipped, so the run concludes successfully,
  //    and the production record job (which files failure issues) does not run for it.
  const heldJobs = [{ id: 7199, name: 'pipeline', status: 'completed', conclusion: 'success', steps: [
    { ...execution(2), name: 'Deploy and verify staged service manifest', status: 'completed', conclusion: 'success' },
    { name: 'Upload pipeline receipts', status: 'completed', conclusion: 'success' }] },
    { id: 7201, name: 'pipeline-production', status: 'completed', conclusion: 'success', steps: [
      { name: 'Select the verified staging result and production baseline', status: 'completed', conclusion: 'success' },
      { name: 'Promote and verify the staged service manifest', status: 'completed', conclusion: 'skipped' },
      { name: 'Upload production receipts', status: 'completed', conclusion: 'skipped' }] }]
  // 3. The check passes on the same commit; a promoter dispatches pipeline-promote naming that staging run.
  const passed = [{ name: 'Browser e2e', head_sha: source, status: 'completed', conclusion: 'success', app: { id: 15368 },
    details_url: 'https://github.com/alexj11324/Mikka/actions/runs/601/job/1' }]
  for (const production of [false, true]) {
    const manual = await manualPromotion(t, { production, productionChecks: [e2e], checkRuns: passed, stageJobs: heldJobs,
      stageRun: { conclusion: 'success' } })
    const result = await selectPromotion({ env: manual.env, api: manual.api, npmLatest: manual.npmLatest })
    assert.equal(result.status, 'selected')
    assert.equal(result.source, source)
    const variables = Object.fromEntries((await manual.read()).trim().split('\n').map(line => line.split('=')))
    assert.equal(variables.MIKKA_STAGE_RUN_ID, '199')
    // The held-back production job is not mistaken for a production writer: the baseline is still the earlier one.
    assert.equal(variables.MIKKA_PRODUCTION_RELEASE_RUN_ID, production ? '90' : undefined)
  }
  // Before the fix the automatic refusal failed the run, and a failed staging run is never promotable.
  const failedRun = await manualPromotion(t, { productionChecks: [e2e], checkRuns: passed, stageJobs: heldJobs, stageRun: { conclusion: 'failure' } })
  await assert.rejects(selectPromotion({ env: failedRun.env, api: failedRun.api, npmLatest: failedRun.npmLatest }), /pipeline_run_unsuccessful/)
})

test('a held-back automatic promotion writes a step summary with the reason and the exact recovery dispatch', async t => {
  const e2e = { name: 'browser-e2e', kind: 'check-run', repository: 'public', checkRun: 'Browser e2e', workflow: '.github/workflows/browser-gate.yml' }
  const recovery = `dispatch \`pipeline-promote\` with \`pipeline_run=201\` and \`promote_source=${source}\``
  // Still pending: a wait, with the check named and the dispatch that recovers this run.
  const pending = await automaticPromotion(t, { productionChecks: [e2e], checkRuns: [{ name: 'Browser e2e', head_sha: source, status: 'queued', conclusion: null }] })
  await selectPromotion({ env: pending.env, api: pending.api, npmLatest: pending.npmLatest })
  const waiting = await pending.summary()
  assert.match(waiting, /^### Production held back: a required check has not passed yet$/m)
  assert.match(waiting, /`pipeline_required_check_failed` \(`releaseChecks:checkRunMissing`\)/)
  assert.ok(waiting.includes(`once \`browser-e2e\` passes on \`${source}\`, ${recovery}`), waiting)
  assert.doesNotMatch(waiting, /likely a real failure/)
  // Finished as a failure: flagged as a likely real failure that needs attention, with the same recovery.
  for (const conclusion of ['failure', 'cancelled', 'timed_out']) {
    const failed = await automaticPromotion(t, { productionChecks: [e2e], checkRuns: [{ name: 'Browser e2e', head_sha: source, status: 'completed', conclusion, app: { id: 15368 } }] })
    await selectPromotion({ env: failed.env, api: failed.api, npmLatest: failed.npmLatest })
    const attention = await failed.summary()
    assert.match(attention, /^### Production held back: a required check failed$/m, conclusion)
    assert.match(attention, /\*\*Attention: this is likely a real failure\.\*\*/)
    assert.match(attention, /`releaseChecks:checkRunFailed`/)
    assert.ok(attention.includes(`once \`browser-e2e\` passes on \`${source}\`, ${recovery}`), attention)
  }
  // The daemon floor names the registry state; a selected or refused promotion writes no such block.
  const floor = await automaticPromotion(t)
  await selectPromotion({ env: floor.env, api: floor.api, npmLatest: async () => undefined })
  assert.match(await floor.summary(), /npm registry did not answer[\s\S]*pipeline_run=201/)
  const selected = await automaticPromotion(t)
  assert.equal((await selectPromotion({ env: selected.env, api: selected.api, npmLatest: selected.npmLatest })).status, 'selected')
  assert.equal(await selected.summary(), '')
})

// Authenticated archive boundary, with independent run and actual Deploy-step clocks.
// The older-created run executes last, as a rerun may after a later-created rollback.
function history({ target = 'staging', enqueue = 'equal', laterStep = {}, laterSummary = {}, missingArchive = false,
  missingRunStart = false, reverseListing = false, bootstrap = false, laterAttempt = 2 } = {}) {
  const source = 'a'.repeat(40)
  const repo = { id: 1427517699, full_name: 'alexj11324/Mikka', fork: false, private: false }
  const common = { path: '.github/workflows/cloudflare-app-deploy.yml', status: 'completed', conclusion: 'success',
    head_sha: source, head_branch: 'main', actor: { id: 183887963 }, triggering_actor: { id: 183887963 },
    repository: repo, head_repository: repo }
  const earlier = { ...common, id: 203, run_attempt: 1, event: 'workflow_dispatch', run_started_at: '2026-11-28T14:14:47Z' }
  const later = { ...common, id: 202, run_attempt: laterAttempt, event: 'workflow_run', run_started_at:
    missingRunStart ? undefined : enqueue === 'inverted' ? '2026-11-28T14:14:40Z' : earlier.run_started_at }
  const origin = runId => ({ runId, runAttempt: '1', artifactId: '401' })
  const prefix = target === 'production' ? 'deploy-production' : 'deploy-pipeline'
  const fixtures = [earlier, later].map((run, index) => {
    const summary = { version: 1, target, status: 'passed', verification: { status: 'pass' },
      deployment: { runId: String(run.id), runAttempt: String(run.run_attempt) }, origin: origin(String(100 + index)),
      ...(index ? laterSummary : { rollback: { status: 'passed' }, previousOrigin: origin('100') }) }
    const bytes = execFileSync('python3', ['-c',
      'import io,sys,zipfile\nb=io.BytesIO()\nwith zipfile.ZipFile(b,"w") as z: z.writestr("pipeline-summary.json",sys.argv[1])\nsys.stdout.buffer.write(b.getvalue())', JSON.stringify(summary)])
    const artifact = { id: 500 + index, name: `${prefix}-${run.id}-${run.run_attempt}`, expired: false,
      size_in_bytes: bytes.length, digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
      workflow_run: { id: run.id, head_sha: source, head_branch: 'main', repository_id: repo.id, head_repository_id: repo.id } }
    const step = { name: target === 'production' ? 'Promote and verify the staged service manifest' : 'Deploy and verify staged service manifest',
      status: 'completed', conclusion: 'success', started_at: index ? '2026-11-28T14:23:00Z' : '2026-11-28T14:15:00Z',
      completed_at: index ? '2026-11-28T14:29:00Z' : '2026-11-28T14:18:00Z', ...(index ? laterStep : {}) }
    if (bootstrap && !index) step.name = 'Deploy the reviewed public artifacts and verify the selected phase'
    return { run, summary, bytes, artifact, step, job: { id: 700 + index, name: bootstrap && !index ? 'deploy-application'
      : target === 'production' ? 'pipeline-production' : 'pipeline', status: 'completed', conclusion: 'success', steps: [step] } }
  })
  const calls = []
  const api = async path => {
    calls.push(path)
    if (path.includes('workflows/cloudflare-app-deploy.yml/runs?'))
      return { total_count: 2, workflow_runs: reverseListing ? [later, earlier] : [earlier, later] }
    for (const f of fixtures) {
      if (path.includes(`/runs/${f.run.id}/attempts/${f.run.run_attempt}/jobs?`)) return { total_count: 1, jobs: [f.job] }
      if (path.includes(`/runs/${f.run.id}/artifacts?`))
        return { total_count: missingArchive && f.run === later ? 0 : 1, artifacts: missingArchive && f.run === later ? [] : [f.artifact] }
      if (path.endsWith(`/artifacts/${f.artifact.id}/zip`)) return f.bytes
      if (path.endsWith(`/jobs/${f.job.id}/logs`)) return Buffer.from(bootstrap && f.run === earlier
        ? `MIKKA_PUBLIC_DEPLOYMENT_PHASE=${JSON.stringify({ version: 1, phase: 'stage-all', status: 'completed', operator: { runId: '203', runAttempt: '1' } })}`
        : `Artifact ${f.artifact.name}.zip successfully finalized.\nArtifact ID ${f.artifact.id}\nMIKKA_DEPLOYMENT_PIPELINE={}`)
    }
    assert.fail('Unexpected original-evidence request: ' + path)
  }
  return { api, calls, later, earlier, read: () => priorDeployment(api, '204', undefined, target) }
}

for (const target of ['staging', 'production']) {
  test(`${target}: an authenticated recent writer bounds historical job reads`, async () => {
    const f = history({ target, reverseListing: true })
    const runs = [f.later, ...Array.from({ length: 996 }, (_, index) => ({
      ...f.earlier, id: 1_000 + index, updated_at: '2026-11-28T14:22:59Z',
    }))]
    const api = async path => {
      if (path.includes('workflows/cloudflare-app-deploy.yml/runs?')) {
        const page = Number(new URLSearchParams(path.split('?')[1]).get('page'))
        return { total_count: runs.length, workflow_runs: runs.slice((page - 1) * 100, page * 100) }
      }
      return f.api(path)
    }
    const prior = await priorDeployment(api, '204', undefined, target)
    assert.equal(prior.run.id, f.later.id)
  })

  test(`${target}: a run that may overlap the verified writer still requires job evidence`, async () => {
    for (const updated of [
      undefined, 0, 'invalid', 'Sat, 28 Nov 2026 14:22:59 GMT', '2026-11-28T14:00:00Z',
      '2026-11-28T14:23:00Z', '2026-11-28T15:00:00Z',
    ]) {
      const f = history({ target, reverseListing: true })
      f.earlier.updated_at = updated
      assert.equal((await f.read()).run.id, f.later.id)
      assert.ok(f.calls.some(path => path.includes(`/runs/${f.earlier.id}/attempts/1/jobs?`)), updated)
    }
  })

  test(`${target}: a rerun still requires job evidence when the run timestamp is older`, async () => {
    const f = history({ target, reverseListing: true })
    f.earlier.run_attempt = 2
    f.earlier.updated_at = '2026-11-28T14:22:59Z'
    assert.equal((await f.read()).run.id, f.later.id)
    assert.ok(f.calls.some(path => path.includes(`/runs/${f.earlier.id}/attempts/2/jobs?`)))
  })

  test(`${target}: enqueue clocks and listing order cannot conceal the latest nonoverlapping writer`, async () => {
    for (const enqueue of ['equal', 'inverted']) for (const reverseListing of [false, true]) {
      const f = history({ target, enqueue, reverseListing })
      f.earlier.updated_at = '2026-11-28T14:18:01Z'
      f.later.updated_at = '2026-11-28T14:29:01Z'
      const prior = await f.read()
      assert.equal(prior.run.id, f.later.id)
      assert.equal(prior.run.run_attempt, 2)
      assert.equal(baselineOrigin(prior.summary, target).runId, '101')
    }
  })

  test(`${target}: the later writer's absent original archive or partial write cannot select an older baseline`, async () => {
    await assert.rejects(history({ target, missingArchive: true }).read(), /pipeline_original_artifact_required/)
    await assert.rejects(history({ target, missingArchive: true,
      laterStep: { started_at: '2026-11-28T14:17:00Z' } }).read(), /pipeline_original_artifact_required/)
    const f = history({ target, laterSummary: { status: 'failed', failedStep: 'api', verification: undefined } })
    const prior = await f.read()
    assert.equal(prior.run.id, f.later.id)
    assert.throws(() => baselineOrigin(prior.summary, target), /pipeline_previous_release_requires_recovery/)
  })

  test(`${target}: a missing attempt start remains invalid even when the step interval is present`, async () => {
    await assert.rejects(history({ target, missingRunStart: true }).read(), /pipeline_deployment_start_required/)
  })

  test(`${target}: missing, malformed or reversed Deploy intervals fail closed`, async () => {
    for (const laterStep of [
      { started_at: undefined }, { completed_at: undefined }, { started_at: null }, { completed_at: 'invalid' },
      { started_at: 0 }, { completed_at: '2026-11-28T14:22:00Z' },
    ]) await assert.rejects(history({ target, laterStep }).read(), /pipeline_deployment_interval_required/)
  })

  test(`${target}: a Deploy step that never started (cancelled job) neither blocks nor sets the baseline`, async () => {
    const f = history({ target, laterAttempt: 1, laterStep: { status: 'pending', conclusion: null, started_at: null, completed_at: null } })
    const prior = await f.read()
    assert.equal(prior.run.id, f.earlier.id)
  })

  test(`${target}: equal or overlapping Deploy intervals cannot be ordered by the run clock`, async () => {
    for (const reverseListing of [false, true]) for (const laterStep of [
      { started_at: '2026-11-28T14:18:00Z' },
      { started_at: '2026-11-28T14:17:00Z' },
      { started_at: '2026-11-28T14:15:00Z', completed_at: '2026-11-28T14:18:00Z' },
    ]) await assert.rejects(history({ target, laterStep, reverseListing }).read(), /pipeline_deployment_order_ambiguous/)
  })
}

test('an earlier completed stage-all cannot hide a later ordinary staging writer with the same run clock', async () => {
  for (const reverseListing of [false, true]) {
    const f = history({ bootstrap: true, reverseListing })
    assert.equal((await f.read()).run.id, f.later.id)
  }
})

for (const target of ['staging', 'production']) {
  test(`${target}: a skipped untrusted workflow_run with zero-step skipped jobs does not block priorDeployment`, async () => {
    const untrusted = { id: 7, login: 'untrusted[bot]' }
    const f = history({ target })
    const skippedRun = {
      id: 205, run_attempt: 1, path: '.github/workflows/cloudflare-app-deploy.yml', event: 'workflow_run',
      status: 'completed', conclusion: 'skipped', head_sha: source, head_branch: 'main',
      run_started_at: '2026-11-28T15:00:00Z', actor: untrusted, triggering_actor: untrusted,
      repository: repo, head_repository: repo,
    }
    const skippedJobs = [
      { id: 901, name: 'pipeline', status: 'completed', conclusion: 'skipped', steps: [] },
      { id: 902, name: 'pipeline-production', status: 'completed', conclusion: 'skipped', steps: [] },
    ]
    const wrap = (extraRuns, jobMap = {}) => async path => {
      if (path.includes('workflows/cloudflare-app-deploy.yml/runs?')) {
        const base = await f.api(path)
        return { total_count: base.workflow_runs.length + extraRuns.length, workflow_runs: [...extraRuns, ...base.workflow_runs] }
      }
      for (const extra of extraRuns) {
        if (path.endsWith(`/runs/${extra.id}`)) return extra
        if (path.endsWith(`/runs/${extra.id}/attempts/1`)) return extra.attempt1 ?? extra
        if (path.includes(`/runs/${extra.id}/attempts/`)) {
          const match = /\/attempts\/(\d+)\/jobs\?/.exec(path)
          if (match) {
            const jobs = jobMap[`${extra.id}:${match[1]}`] ?? skippedJobs
            return { total_count: jobs.length, jobs }
          }
        }
      }
      return f.api(path)
    }

    // Verified all-skipped zero-step untrusted workflow_run is skipped and the real prior writer is returned.
    const prior = await priorDeployment(wrap([skippedRun]), '206', undefined, target)
    assert.equal(prior.run.id, f.later.id)

    // Old Mergify runs with no executed jobs remain non-writers after actor admission.
    const bot = { id: 37929162, login: 'mergify[bot]' }
    const oldMergifyRun = { ...skippedRun, actor: bot, triggering_actor: bot }
    assert.equal((await priorDeployment(wrap([oldMergifyRun]), '206', undefined, target)).run.id, f.later.id)
    await assert.rejects(priorDeployment(wrap([oldMergifyRun]), '206', '205', target), /pipeline_requested_release_missing/)

    // Trusted actor with untrusted triggering_actor and all-skipped zero-step jobs is also skipped.
    const untrustedTriggerSkipped = { ...skippedRun, actor: { id: 183887963, login: 'alexj11324' }, triggering_actor: untrusted }
    assert.equal((await priorDeployment(wrap([untrustedTriggerSkipped]), '206', undefined, target)).run.id, f.later.id)

    // Explicitly selecting that run still fails closed on actor trust.
    await assert.rejects(priorDeployment(wrap([skippedRun]), '206', '205', target), /pipeline_run_actor_untrusted/)

    // Any non-skipped conclusion, non-workflow_run event, empty/partial/non-completed/non-array-steps job list, or untrusted triggering_actor fails closed.
    for (const [override, jobs, pattern] of [
      [{ conclusion: 'failure' }, skippedJobs, /pipeline_run_actor_untrusted/],
      [{ conclusion: 'success' }, skippedJobs, /pipeline_run_actor_untrusted/],
      [{ event: 'push' }, skippedJobs, /pipeline_run_actor_untrusted/],
      [{}, [], /pipeline_run_actor_untrusted/],
      [{}, [{ id: 901, name: 'pipeline', status: 'completed', conclusion: 'failure', steps: [] }], /pipeline_run_actor_untrusted/],
      [{}, [{ id: 901, name: 'pipeline', status: 'in_progress', conclusion: 'skipped', steps: [] }], /pipeline_run_actor_untrusted/],
      [{}, [{ id: 901, name: 'pipeline', status: 'completed', conclusion: 'skipped', steps: null }], /pipeline_run_actor_untrusted/],
      [{}, [{ id: 901, name: 'pipeline', status: 'completed', conclusion: 'skipped' }], /pipeline_run_actor_untrusted/],
      [{}, [skippedJobs[0], { id: 902, name: 'pipeline-production', status: 'completed', conclusion: 'failure', steps: [] }], /pipeline_run_actor_untrusted/],
      [{}, [{ id: 901, name: 'pipeline', status: 'completed', conclusion: 'skipped', steps: [{ name: 'step', conclusion: 'skipped' }] }], /pipeline_run_actor_untrusted/],
      [{ actor: { id: 183887963, login: 'alexj11324' }, triggering_actor: untrusted }, [{ id: 901, name: 'pipeline', status: 'completed', conclusion: 'failure', steps: [] }], /pipeline_run_trigger_untrusted/],
      [{ actor: { id: 183887963, login: 'alexj11324' }, triggering_actor: untrusted, conclusion: 'failure' }, skippedJobs, /pipeline_run_trigger_untrusted/],
      [{ head_branch: 'feature' }, skippedJobs, /pipeline_run_branch_required/],
      [{ run_started_at: undefined }, skippedJobs, /pipeline_deployment_start_required/],
    ]) {
      const bad = { ...skippedRun, ...override }
      await assert.rejects(priorDeployment(wrap([bad], { '205:1': jobs }), '206', undefined, target), pattern)
    }

    // A multi-attempt untrusted run whose attempt 2 is skipped cannot hide an executed attempt 1.
    const multi = { ...skippedRun, run_attempt: 2, attempt1: { ...skippedRun, run_attempt: 1, conclusion: 'failure' } }
    await assert.rejects(priorDeployment(wrap([multi], { '205:2': skippedJobs, '205:1': skippedJobs }), '206', undefined, target),
      /pipeline_run_actor_untrusted/)

    // A multi-attempt run whose attempt 2 was skipped by an untrusted trigger still inspects and recovers a trusted attempt 1 writer.
    const f1 = history({ target, laterAttempt: 1 })
    const multiTrustedAttempt1 = { ...skippedRun, id: f1.later.id, run_attempt: 2, actor: { id: 183887963, login: 'alexj11324' }, triggering_actor: untrusted }
    const multiApi = async path => {
      if (path.includes('workflows/cloudflare-app-deploy.yml/runs?')) {
        const base = await f1.api(path)
        return { total_count: base.workflow_runs.length, workflow_runs: base.workflow_runs.map(r => (r.id === f1.later.id ? multiTrustedAttempt1 : r)) }
      }
      if (path.endsWith(`/runs/${f1.later.id}/attempts/1`)) return f1.later
      if (path.includes(`/runs/${f1.later.id}/attempts/2/jobs?`)) return { total_count: skippedJobs.length, jobs: skippedJobs }
      return f1.api(path)
    }
    const recovered = await priorDeployment(multiApi, '206', undefined, target)
    assert.equal(recovered.run.id, f1.later.id)
    assert.equal(recovered.run.run_attempt, 1)
  })
}


// Production recovery: production promotion run 160 restored every service, then its restored-baseline check failed.
async function productionRecovery(t, change = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'mikka-production-recovery-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const deploy = '.github/workflows/cloudflare-app-deploy.yml'
  const owner = { id: 183887963, login: 'alexj11324' }
  const env = { GITHUB_REPOSITORY: repo.full_name, GITHUB_REPOSITORY_ID: String(repo.id), GITHUB_REPOSITORY_OWNER_ID: '183887963',
    GITHUB_REF: 'refs/heads/main', GITHUB_ACTOR_ID: '183887963', GITHUB_ACTOR: 'alexj11324', GITHUB_TRIGGERING_ACTOR: 'alexj11324',
    GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_ENV: join(directory, 'env'), RUNNER_TEMP: directory, GITHUB_RUN_ID: '201',
    GITHUB_RUN_ATTEMPT: '1', MIKKA_DEPLOYMENT_PHASE: 'pipeline-recover-production', INPUT_PIPELINE_RUN: '160',
    INPUT_CLOUD_SOURCE: 'f'.repeat(40), GITHUB_SHA: 'e'.repeat(40), GITHUB_WORKFLOW_SHA: 'e'.repeat(40),
    GITHUB_WORKFLOW_REF: repo.full_name + '/' + deploy + '@refs/heads/main', ...change.env }
  await writeFile(env.GITHUB_ENV, '')
  const dispatcher = { id: Number(env.GITHUB_ACTOR_ID), login: env.GITHUB_ACTOR }
  const current = { ...run(), id: 201, run_attempt: 1, path: deploy, event: 'workflow_dispatch', status: 'in_progress', conclusion: null,
    head_sha: 'e'.repeat(40), actor: dispatcher, triggering_actor: { login: env.GITHUB_TRIGGERING_ACTOR,
      id: { alexj11324: 183887963, 'devin-ai-integration[bot]': 158243242 }[env.GITHUB_TRIGGERING_ACTOR] ?? 7 } }
  const policy = { version: 1, autoProduction: false, mobileProduction: false,
    promoters: [{ id: 183887963, login: 'alexj11324', note: 'owner' }, { id: 158243242, login: 'devin-ai-integration[bot]', note: 'Devin' }],
    requiredChecks: { production: [], desktop: [], mobile: [] } }
  const policyBytes = Buffer.from(JSON.stringify(policy))
  const policyRecord = { type: 'file', path: 'docs/operations/releases/deploy-pipeline.json', encoding: 'base64', size: policyBytes.length,
    content: policyBytes.toString('base64'), sha: createHash('sha1').update('blob ' + policyBytes.length + '\0').update(policyBytes).digest('hex') }
  const readQualification = qualificationRequests([qualificationFixture()])
  const packet = (origin, id, prefix, files, sha = source) => {
    const bytes = zipped(files)
    return { bytes, artifact: { id, name: `${prefix}-${origin.id}-${origin.run_attempt}`, expired: false, size_in_bytes: bytes.length,
      digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'), workflow_run: {
        id: origin.id, head_sha: sha, head_branch: 'main', repository_id: repo.id, head_repository_id: repo.id } } }
  }
  const older = 'c'.repeat(40)
  const oldRelease = { ...run(), id: 90, run_attempt: 1, head_sha: older }
  const failed = { ...run(), id: 160, run_attempt: 1, path: deploy, event: 'workflow_dispatch', conclusion: 'failure', head_sha: 'e'.repeat(40),
    actor: owner, triggering_actor: owner }
  const services = [...serviceNames]
  const summary = { version: 1, target: 'production', status: 'failed', sourceCommit: source, previousSourceCommit: older,
    origin: { source, runId: '101', runAttempt: '2', artifactId: '301', event: 'push', archiveSha256: 'e'.repeat(64) },
    previousOrigin: { source: older, runId: '90', runAttempt: '1', artifactId: '290', event: 'push', archiveSha256: 'd'.repeat(64) },
    deployment: { runId: '160', runAttempt: '1' }, bootstrap: false, changedServices: services, retainedServices: [],
    productionPromoted: false, failedStep: 'production-probes', verification: { status: 'fail', smoke: { status: 'fail', results: [] } },
    manifestSha256: createHash('sha256').update(JSON.stringify(manifestFixture())).digest('hex'),
    services: Object.fromEntries(Object.entries(manifestFixture().services).map(([name, value]) => [name,
      { digest: value.digest, contextDigest: value.contextDigest, sourceCommit: value.sourceCommit, reused: value.reused }])),
    rollback: { status: 'failed', services: [...services].reverse(), database: 'additive-schema-retained' }, ...change.summary }
  const packets = {
    101: packet(run(), 301, 'release-manifest', { 'release-manifest.json': manifestFixture() }),
    90: packet(oldRelease, 290, 'release-manifest', { 'release-manifest.json': manifestFixture(older) }, older),
    160: packet(failed, 460, 'deploy-production', { 'release-manifest.json': manifestFixture(), 'pipeline-summary.json': summary }, 'e'.repeat(40)),
  }
  // A later production writer (an automatic promotion that passed) makes run 160 no longer the one to recover.
  const later = { ...run(), id: 170, run_attempt: 1, path: deploy, event: 'workflow_dispatch', head_sha: 'e'.repeat(40), actor: owner, triggering_actor: owner }
  packets[170] = packet(later, 470, 'deploy-production', { 'release-manifest.json': manifestFixture(), 'pipeline-summary.json': {
    version: 1, target: 'production', status: 'passed', verification: { status: 'pass' }, deployment: { runId: '170', runAttempt: '1' },
    origin: summary.origin } }, 'e'.repeat(40))
  const productionJob = (id, minute, conclusion) => ({ total_count: 1, jobs: [{ id, name: 'pipeline-production', status: 'completed', conclusion,
    steps: [{ ...execution(minute), name: 'Promote and verify the staged service manifest', conclusion }] }] })
  const calls = []
  const api = async path => {
    calls.push(path)
    if (path.endsWith('/runs/201/attempts/1')) return current
    if (path === 'alexj11324/mikka-cloud/contents/docs/operations/releases/deploy-pipeline.json?ref=' + 'f'.repeat(40)) return policyRecord
    if (path.endsWith('mikka-cloud/git/ref/heads/main')) return { object: { sha: 'f'.repeat(40) } }
    if (path.endsWith('/actions/runs/160')) return failed
    if (path.endsWith('/runs/101/attempts/2')) return run()
    if (path.endsWith('/runs/90/attempts/1')) return oldRelease
    if (path.includes('/runs/160/attempts/1/jobs?')) return productionJob(7160, 5, 'failure')
    if (path.endsWith('/jobs/7160/logs')) return Buffer.from('Artifact deploy-production-160-1.zip successfully finalized.\nArtifact ID 460\n')
    if (path.includes('/runs/170/attempts/1/jobs?')) return productionJob(7170, 9, 'success')
    if (path.endsWith('/jobs/7170/logs')) return Buffer.from('Artifact deploy-production-170-1.zip successfully finalized.\nArtifact ID 470\n')
    for (const [id, value] of Object.entries(packets)) {
      if (path.includes(`/runs/${id}/artifacts?`)) return { total_count: 1, artifacts: [value.artifact] }
      if (path.endsWith(`/artifacts/${value.artifact.id}/zip`)) return value.bytes
    }
    if (path.includes('workflows/cloudflare-app-deploy.yml/runs?')) {
      const runs = [current, ...(change.later ? [later] : []), failed]
      return { total_count: runs.length, workflow_runs: runs }
    }
    const qualified = readQualification(path)
    if (qualified !== undefined) return qualified
    assert.fail('Unexpected production recovery request: ' + path)
  }
  return { env, api, calls, summary, read: () => readFile(env.GITHUB_ENV, 'utf8') }
}

test('a promoter recovers a production promotion whose services were all restored but whose baseline check failed', async t => {
  for (const actor of [{}, { GITHUB_ACTOR_ID: '158243242', GITHUB_ACTOR: 'devin-ai-integration[bot]', GITHUB_TRIGGERING_ACTOR: 'devin-ai-integration[bot]' }]) {
    const f = await productionRecovery(t, { env: actor })
    const result = await selectPromotion({ env: f.env, api: f.api, npmLatest: async () => assert.fail('recovery promotes nothing') })
    assert.deepEqual(result, { status: 'selected', source, operations: 'f'.repeat(40), report: join(f.env.RUNNER_TEMP, 'deploy-production') })
    const variables = Object.fromEntries((await f.read()).trim().split('\n').map(line => line.split('=')))
    assert.equal(variables.MIKKA_PIPELINE_TARGET, 'production')
    assert.equal(variables.MIKKA_RELEASE_RUN_ID, '101')
    assert.equal(variables.MIKKA_PRODUCTION_RELEASE_RUN_ID, '90')
    assert.equal(variables.MIKKA_PRODUCTION_RELEASE_ARTIFACT_ID, '290')
    assert.equal(variables.MIKKA_STAGE_RUN_ID, undefined)
    assert.deepEqual(JSON.parse(await readFile(variables.MIKKA_ROLLBACK_RECEIPT, 'utf8')), f.summary)
    assert.equal(JSON.parse(await readFile(variables.MIKKA_PRODUCTION_MANIFEST, 'utf8')).sourceCommit, 'c'.repeat(40))
    // No promotion evidence (checks, daemon floor, downgrade compare) is read for a recovery.
    assert.ok(!f.calls.some(path => /check-runs|device\.ts|\/compare\//.test(path)))
  }
  // The recovered summary is what makes the next promotion's baseline current again.
  const failedSummary = (await productionRecovery(t)).summary
  const recovered = { ...failedSummary, rollback: { status: 'passed', services: [...serviceNames] },
    deployment: { runId: '210', runAttempt: '1' }, recovers: { runId: '160', runAttempt: '1' } }
  assert.deepEqual(baselineOrigin(recovered, 'production'), recovered.previousOrigin)
  assert.throws(() => baselineOrigin(failedSummary, 'production'), /pipeline_previous_release_requires_recovery/)
  // A failed recovery (dispatched run 160 here) is itself the latest writer and is named the same way.
  const again = await productionRecovery(t, { summary: { recovers: { runId: '150', runAttempt: '1' },
    rollback: { status: 'failed', services: [...serviceNames], database: 'additive-schema-retained',
      failure: { status: 'fail', smoke: { status: 'fail', error: 'smoke_sign_in_failed', results: [] } } } } })
  assert.equal((await selectPromotion({ env: again.env, api: again.api })).status, 'selected')
  assert.deepEqual(JSON.parse(await readFile(join(again.env.RUNNER_TEMP, 'deploy-production-recovery.json'), 'utf8')).recovers,
    { runId: '150', runAttempt: '1' })
})

test('a promoter recovers a production promotion that failed at its migrations and deployed nothing', async t => {
  // As run 46566324966: one migration committed, the next failed, no service was written, so no rollback ran.
  const atMigrations = { failedStep: 'migrations', rollback: undefined, verification: undefined }
  const f = await productionRecovery(t, { summary: atMigrations })
  assert.throws(() => baselineOrigin(f.summary, 'production'), /pipeline_previous_release_requires_recovery/)
  const result = await selectPromotion({ env: f.env, api: f.api, npmLatest: async () => assert.fail('recovery promotes nothing') })
  assert.equal(result.status, 'selected')
  const variables = Object.fromEntries((await f.read()).trim().split('\n').map(line => line.split('=')))
  assert.equal(variables.MIKKA_PRODUCTION_RELEASE_RUN_ID, '90')
  assert.deepEqual(JSON.parse(await readFile(variables.MIKKA_ROLLBACK_RECEIPT, 'utf8')), JSON.parse(JSON.stringify(f.summary)))
  // Its passed recovery restored nothing and makes the baseline current again.
  const recovered = { ...f.summary, rollback: { status: 'passed', services: [] }, deployment: { runId: '210', runAttempt: '1' },
    recovers: { runId: '160', runAttempt: '1' } }
  assert.deepEqual(baselineOrigin(recovered, 'production'), recovered.previousOrigin)
  // A failed recovery of it keeps the empty restored list and is named the same way.
  const again = await productionRecovery(t, { summary: { ...atMigrations, recovers: { runId: '150', runAttempt: '1' },
    rollback: { status: 'failed', services: [], failure: { status: 'fail', smoke: { status: 'fail', results: [] } } } } })
  assert.equal((await selectPromotion({ env: again.env, api: again.api })).status, 'selected')
  // A migration-only release plans no service writes; fe247a32 still required a non-empty planned list, so
  // pipeline-recover-production refused it and left production half-migrated with no dispatch that could clear it.
  const migrationOnly = await productionRecovery(t, { summary: { ...atMigrations, changedServices: [], retainedServices: [...serviceNames] } })
  assert.equal((await selectPromotion({ env: migrationOnly.env, api: migrationOnly.api })).status, 'selected')
  const migrationOnlyFailed = await productionRecovery(t, { summary: { ...atMigrations, changedServices: [], retainedServices: [...serviceNames],
    recovers: { runId: '150', runAttempt: '1' }, rollback: { status: 'failed', services: [],
      failure: { status: 'fail', smoke: { status: 'fail', results: [] } } } } })
  assert.equal((await selectPromotion({ env: migrationOnlyFailed.env, api: migrationOnlyFailed.api })).status, 'selected')
  // Anything restored, or no rollback after a later step, is not this case.
  for (const [summary, code] of [
    [{ ...atMigrations, rollback: { status: 'failed', services: [...serviceNames] } }, /pipeline_recovery_restore_incomplete/],
    [{ ...atMigrations, changedServices: [], retainedServices: [...serviceNames],
      rollback: { status: 'failed', services: [...serviceNames] } }, /pipeline_recovery_restore_incomplete/],
    [{ ...atMigrations, rollback: { status: 'passed', services: [] } }, /pipeline_recovery_not_required/],
    [{ ...atMigrations, productionPromoted: true }, /pipeline_recovery_not_required/],
    [{ failedStep: 'api', rollback: undefined }, /pipeline_recovery_not_required/],
    // A pre-write failure changed nothing: it is not a production writer to name.
    [{ failedStep: 'existing-resources', rollback: undefined }, /pipeline_requested_release_missing/],
  ]) {
    const refused = await productionRecovery(t, { summary })
    await assert.rejects(selectPromotion({ env: refused.env, api: refused.api }), code, JSON.stringify(summary))
    assert.equal(await refused.read(), '')
  }
})

test('production recovery refuses other actors, a superseded or unfinished run, and any incomplete restoration', async t => {
  const untrusted = async () => assert.fail('An untrusted dispatch must not read GitHub')
  for (const [env, code] of [
    [{ GITHUB_ACTOR_ID: '118344674', GITHUB_ACTOR: 'github-merge-queue[bot]' }, /pipeline_actor_untrusted/],
    [{ GITHUB_WORKFLOW_SHA: 'd'.repeat(40) }, /pipeline_workflow_ref_required/],
  ]) {
    const f = await productionRecovery(t, { env })
    await assert.rejects(selectPromotion({ env: f.env, api: untrusted }), code, JSON.stringify(env))
  }
  const restoredFive = [...serviceNames].slice(1)
  for (const [change, code] of [
    [{ env: { GITHUB_ACTOR_ID: '7', GITHUB_ACTOR: 'outsider', GITHUB_TRIGGERING_ACTOR: 'outsider' } }, /pipeline_actor_not_promoter/],
    [{ env: { GITHUB_TRIGGERING_ACTOR: 'outsider' } }, /pipeline_actor_not_promoter/],
    [{ env: { INPUT_CLOUD_SOURCE: 'e'.repeat(40) } }, /pipeline_operations_source_must_be_current_main/],
    [{ env: { INPUT_PIPELINE_RUN: '' } }, /pipeline_recovery_run_required/],
    [{ env: { INPUT_PIPELINE_RUN: '201' } }, /pipeline_recovery_run_required/],
    [{ env: { INPUT_PROMOTE_SOURCE: source } }, /pipeline_recovery_promotes_nothing/],
    [{ later: true }, /pipeline_recovery_not_current/],
    [{ summary: { status: 'passed', verification: { status: 'pass' } } }, /pipeline_recovery_not_required/],
    [{ summary: { productionPromoted: true } }, /pipeline_recovery_not_required/],
    [{ summary: { rollback: { status: 'passed', services: [...serviceNames] } } }, /pipeline_recovery_not_required/],
    [{ summary: { rollback: undefined } }, /pipeline_recovery_not_required/],
    [{ summary: { rollback: { status: 'failed', services: restoredFive } } }, /pipeline_recovery_restore_incomplete/],
    [{ summary: { rollback: { status: 'failed', services: [...restoredFive, restoredFive[0]] } } }, /pipeline_recovery_restore_incomplete/],
    [{ summary: { rollback: { status: 'failed', services: [] }, changedServices: [] } }, /pipeline_recovery_restore_incomplete/],
    [{ summary: { previousOrigin: null, previousSourceCommit: null, bootstrap: true } }, /pipeline_recovery_baseline_required/],
    [{ summary: { previousSourceCommit: 'd'.repeat(40) } }, /pipeline_recovery_release_mismatch/],
    [{ summary: { target: 'staging' } }, /pipeline_summary_target_mismatch/],
  ]) {
    const f = await productionRecovery(t, change)
    await assert.rejects(selectPromotion({ env: f.env, api: f.api }), code, JSON.stringify(change))
    assert.equal(await f.read(), '', 'A refused recovery exports nothing to later steps')
  }
})

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { attestCodingWorkspace, readWorkspaceReviewOptions } from './coding-review-ci.mjs'

const app = 'a'.repeat(40), source = 'b'.repeat(40), worker = 'c'.repeat(40), token = 'synthetic-private-github-token'
const repo = 'alexj11324/Mikka', api = `https://api.github.com/repos/${repo}`
const readApi = 'https://api.github.com/repositories/1427517699'
const env = () => ({ GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: repo, GITHUB_REPOSITORY_ID: '1427517699', GITHUB_REPOSITORY_OWNER_ID: '183887963', GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main',
  GITHUB_SHA: app, APPLICATION_SHA: app, EXPECTED_SOURCE_SHA: app, GITHUB_RUN_ID: '990', GITHUB_RUN_ATTEMPT: '1', GITHUB_TOKEN: token,
  EXPECTED_WORKER_SHA: worker, EXPECTED_WORKER_SOURCE_SHA: source, EXPECTED_CLAUDE_TEMPLATE: 'released-claude', EXPECTED_CODEX_TEMPLATE: 'released-codex',
  WORKSPACE_REVIEW_RELEASE_RUN_ID: '123', WORKSPACE_REVIEW_RELEASE_RUN_ATTEMPT: '2', ACCEPTANCE_MODE: 'workspace-review',
  TASK_SECRETS_MODEL_CASE: 'all', PRODUCTION_CANARY: 'false', FACTORY_ACCEPTANCE_REQUESTED: 'false', TASK_SECRETS_WINDOW: '' })

function fixture({ buildTime = false } = {}) {
  const now = Date.now(), workflow = { id: 456, name: 'E2B additive runtime release', path: '.github/workflows/e2b-official-runtime.yml', state: 'active' }
  const run = { id: 123, run_attempt: 2, workflow_id: 456, name: workflow.name, path: workflow.path, head_sha: source, head_branch: 'main',
    event: 'push', status: 'completed', conclusion: 'success', run_started_at: new Date(now - 60000).toISOString(),
    repository: { id: 1427517699, full_name: repo, owner: { id: 183887963 } },
    head_repository: { id: 1427517699, full_name: repo, owner: { id: 183887963 } } }
  const names = buildTime ? ['test', 'check', 'web-ready', 'release / recheck', 'release / validate / build',
    'release / await-web', 'release / templates', 'release / cleanup', 'release / remember-failure']
    : ['test', 'check', 'validate / build', 'await-web', 'subscriptions', 'publish / deploy', 'cleanup']
  const jobs = { total_count: names.length, jobs: names.map((name, index) => ({ id: index + 1, name, run_id: 123, run_attempt: 2,
    head_sha: source, status: 'completed', conclusion: name === 'release / remember-failure' ? 'skipped' : 'success',
    ...(name === 'release / templates' ? { steps: [
      { number: 11, name: 'Make only fully accepted candidates public', status: 'completed', conclusion: 'success' },
      { number: 12, name: 'Preserve the complete public release report', status: 'completed', conclusion: 'success' },
    ] } : {}) })) }
  const artifact = { id: 321, name: 'e2b-release-evidence-123-2', expired: false, size_in_bytes: 1000, digest: 'sha256:' + 'd'.repeat(64),
    created_at: new Date(now - 10000).toISOString(), expires_at: new Date(now + 3600000).toISOString(),
    url: `${api}/actions/artifacts/321`, archive_download_url: `${api}/actions/artifacts/321/zip`,
    workflow_run: { id: 123, repository_id: 1427517699, head_repository_id: 1427517699, head_branch: 'main', head_sha: source } }
  const report = { sourceCommit: source, workerSha: worker,
    templates: Object.fromEntries(['desktop', 'claude', 'codex'].map(kind => [kind, { name: `mikka-${source.slice(0, 12)}-123-2-${kind}`,
      baseTemplate: kind, templateId: `released-${kind}`, buildId: `build-${kind}`, preinstalled: true, public: true, buildStatus: 'ready' }])),
    subscriptionAcceptance: Object.fromEntries([['claude', 'claude_code', 'remote-alpha'], ['codex', 'codex', 'remote-zeta']].map(([kind, harness, model]) => [kind, {
      status: 'passed', sourceCommit: source, workerSha: worker, templateId: `released-${kind}`, harness, model,
      credentialRoute: 'subscription', replyVerified: true, replyVerifiedAfterTool: true,
    }])) }
  if (buildTime) delete report.subscriptionAcceptance
  const calls = []; let attestations = 0, reads = 0
  const path = `/compare/${source}...${app}`
  const data = { workflow, run, jobs, artifact, report, mutateFinalRun: false,
    comparisons: { [`${readApi}${path}?per_page=1`]: { url: api + path, base_commit: { sha: source },
      merge_base_commit: { sha: source }, status: 'ahead', ahead_by: 1, behind_by: 0 } } }
  return { data, calls, attestations: () => attestations, dependencies: { now: () => now,
    attest: async received => { assert.equal(received.APPLICATION_SHA, app); attestations++; return { sourceCommit: app, publicBuild: app } },
    fetchImpl: async (url, options) => {
      calls.push(url); assert.ok(url.startsWith(readApi + '/')); assert.equal(options.headers.authorization, 'Bearer ' + token)
      assert.equal(options.redirect, 'error')
      if (url === `${readApi}/actions/workflows/e2b-official-runtime.yml`) return Response.json(data.workflow)
      if (url === `${readApi}/actions/runs/123`) { reads++; return Response.json(data.mutateFinalRun && reads > 1 ? { ...data.run, run_attempt: 3 } : data.run) }
      if (url.endsWith('/attempts/2/jobs?per_page=100')) return Response.json(data.jobs)
      if (url.endsWith('/artifacts?per_page=100')) return Response.json({ total_count: 1, artifacts: [data.artifact] })
      if (url.endsWith('/actions/artifacts/321')) return Response.json(data.artifact)
      if (Object.hasOwn(data.comparisons, url)) return Response.json(data.comparisons[url])
      assert.fail('unexpected upstream read')
    },
    download: async (proof, options) => {
      assert.equal(proof.artifact.id, 321); assert.equal(proof.artifact.sha256, 'd'.repeat(64)); assert.equal(options.token, token)
      return Buffer.from(JSON.stringify(data.report))
    } } }
}

test('workspace-review is exclusive, explicit, main-bound and fixed to both original subscriptions', () => {
  const options = readWorkspaceReviewOptions(['--execute'], env())
  assert.equal(options.sourceCommit, app); assert.equal(options.workerSourceCommit, source)
  assert.equal(options.releaseRunId, 123); assert.equal(options.cleanupOnly, false)
  assert.equal(readWorkspaceReviewOptions(['--cleanup'], env()).cleanupOnly, true)
  const transferred = { ...env(), GITHUB_REPOSITORY: 'aspectly-labs/Mikka', GITHUB_REPOSITORY_OWNER_ID: '359279274' }
  assert.equal(readWorkspaceReviewOptions(['--execute'], transferred).sourceCommit, app)
  for (const patch of [{ GITHUB_REPOSITORY_ID: '999' }, { GITHUB_REPOSITORY_OWNER_ID: '183887963' },
    { GITHUB_REPOSITORY_OWNER_ID: undefined }, { GITHUB_REPOSITORY: 'foreign/Mikka' }])
    assert.throws(() => readWorkspaceReviewOptions(['--execute'], { ...transferred, ...patch }), /workspace_review_guard_refused/)
  for (const args of [[], ['--execute', '--cleanup'], ['--execute', '--production-canary'], ['--prepare']])
    assert.throws(() => readWorkspaceReviewOptions(args, env()), /workspace_review_guard_refused/)
  for (const change of [{ ACCEPTANCE_MODE: 'execute' }, { GITHUB_EVENT_NAME: 'workflow_run' }, { GITHUB_REF: 'refs/heads/other' },
    { GITHUB_REPOSITORY: 'other/Mikka' }, { APPLICATION_SHA: source }, { PRODUCTION_CANARY: 'true' }, { FACTORY_ACCEPTANCE_REQUESTED: 'true' },
    { TASK_SECRETS_MODEL_CASE: 'claude' }, { TASK_SECRETS_WINDOW: 'existing-window' }, { WORKSPACE_REVIEW_RELEASE_RUN_ATTEMPT: '0' },
    { EXPECTED_WORKER_SHA: 'main' }, { EXPECTED_CODEX_TEMPLATE: 'released-claude' }])
    assert.throws(() => readWorkspaceReviewOptions(['--execute'], { ...env(), ...change }), /workspace_review_guard_refused/)
})

test('manual application and exact published worker release are independently bound before any workload credentials', async () => {
  const f = fixture(), environment = env()
  Object.defineProperties(environment, { SMOKE_OWNER_EMAIL: { get() { throw Error('credential read') } },
    SMOKE_OWNER_PASSWORD: { get() { throw Error('credential read') } }, E2B_API_KEY: { get() { throw Error('provider key read') } } })
  const proof = await attestCodingWorkspace(environment, f.dependencies)
  assert.equal(proof.sourceCommit, app); assert.equal(proof.workerSourceCommit, source); assert.equal(proof.workerSha, worker)
  assert.equal(proof.upstream.runAttempt, 2); assert.equal(proof.runtime, 'validated_and_published')
  assert.equal(f.attestations(), 2); assert.equal(JSON.stringify(proof).includes(token), false)
  assert.equal(f.calls.filter(url => url === `${readApi}/actions/runs/123`).length, 2)
})

test('a later main workflow can publish the explicitly pinned older served worker source', async () => {
  for (const buildTime of [false, true]) {
    const f = laterWorkflow(buildTime), workflowSource = 'd'.repeat(40)
    const proof = await attestCodingWorkspace(env(), f.dependencies)
    assert.equal(proof.upstream.sourceCommit, workflowSource)
    assert.equal(proof.workerSourceCommit, source)
    assert.equal(proof.sourceCommit, app)
    assert.equal(f.attestations(), 2)
  }
})

function laterWorkflow(buildTime = true) {
  const f = fixture({ buildTime }), workflowSource = 'd'.repeat(40)
  f.data.run.head_sha = workflowSource; f.data.run.event = 'workflow_dispatch'
  for (const job of f.data.jobs.jobs) job.head_sha = workflowSource
  f.data.artifact.workflow_run.head_sha = workflowSource
  for (const [before, after] of [[source, workflowSource], [workflowSource, app]]) {
    const path = `/compare/${before}...${after}`
    f.data.comparisons[`${readApi}${path}?per_page=1`] = { url: api + path, base_commit: { sha: before },
      merge_base_commit: { sha: before }, status: 'ahead', ahead_by: 1, behind_by: 0 }
  }
  return f
}

test('manual source separation rejects unproved ancestry before artifact or workload access', async () => {
  for (const before of [source, 'd'.repeat(40)]) for (const mutate of [
    value => { value.url = value.url.replace(repo, 'foreign/Mikka') },
    value => { value.base_commit.sha = 'e'.repeat(40) },
    value => { value.merge_base_commit.sha = 'e'.repeat(40) },
    value => { value.status = 'diverged'; value.behind_by = 1 },
    value => { value.status = 'behind'; value.ahead_by = 0; value.behind_by = 1 },
  ]) {
    const f = laterWorkflow(), comparison = Object.values(f.data.comparisons).find(value => value.base_commit.sha === before
      && value.url.endsWith(before === source ? 'd'.repeat(40) : app))
    assert.ok(comparison)
    mutate(comparison)
    await assert.rejects(attestCodingWorkspace(env(), f.dependencies), /workspace_review_guard_refused|webDeploy:invalidCommitComparison/)
    assert.equal(f.calls.some(url => url.includes('/artifacts')), false)
    assert.equal(f.attestations(), 1)
  }
})

test('modern manual publication keeps the explicitly selected report source, artifact head and runtime pins', async () => {
  for (const mutate of [
    value => { value.run.event = 'push' },
    value => { value.artifact.workflow_run.head_sha = source },
    value => { value.report.sourceCommit = 'd'.repeat(40) },
    value => { value.report.workerSha = 'e'.repeat(40) },
    value => { value.report.templates.codex.public = false },
    value => { value.jobs.jobs.find(row => row.name === 'release / templates').steps[1].conclusion = 'skipped' },
    value => { value.mutateFinalRun = true },
  ]) {
    const f = laterWorkflow(); mutate(f.data)
    await assert.rejects(attestCodingWorkspace(env(), f.dependencies))
  }
})

test('a stale attempt, failed publish, wrong subscription/template or changed upstream is refused', async () => {
  for (const mutate of [
    data => { data.run.run_attempt = 1 }, data => { data.jobs.jobs.find(job => job.name === 'publish / deploy').conclusion = 'failure' },
    data => { data.jobs.jobs[2].conclusion = 'skipped' }, data => { data.artifact.workflow_run.head_sha = app },
    data => { data.report.templates.claude.templateId = 'other-template' },
    data => { delete data.report.subscriptionAcceptance.codex.model },
    data => { data.report.subscriptionAcceptance.codex.harness = 'claude_code' },
    data => { data.report.subscriptionAcceptance.claude.credentialRoute = 'api_key' }, data => { data.mutateFinalRun = true },
  ]) {
    const f = fixture(); mutate(f.data)
    await assert.rejects(attestCodingWorkspace(env(), f.dependencies))
  }
})

test('the actual workflow does not fetch E2B/DB/ACME credentials or run another acceptance in workspace-review mode', () => {
  const source = readFileSync(new URL('../../.github/workflows/task-secret-acceptance.yml', import.meta.url), 'utf8')
  assert.ok(source.includes('options: [preflight, execute, workspace-review]'))
  const primary = source.split('\n  acceptance:')[1].split('\n  factory:')[0]
  const secretSteps = primary.split('\n      - name:').filter(step => step.includes('secret-name:'))
  for (const step of secretSteps) {
    const name = /secret-name: ([A-Z0-9_]+)/.exec(step)?.[1]
    if (['SMOKE_OWNER_EMAIL', 'SMOKE_OWNER_PASSWORD'].includes(name)) continue
    assert.ok(['MIKKA_DATABASE_URL', 'E2B_API_KEY'].includes(name))
    assert.ok(step.includes("if: env.ACCEPTANCE_MODE == 'execute'"))
  }
  assert.equal(primary.includes('ACME_DEMO'), false)
  assert.ok(primary.indexOf('await attestCodingWorkspace(process.env)') < primary.indexOf('secret-name: SMOKE_OWNER_EMAIL'))
  const executeSteps = primary.split('\n      - name:').filter(step => /node --import tsx scripts\/acceptance\/(?:coding-review|task-secrets)\.mjs/.test(step)
    && !step.includes('--cleanup'))
  assert.equal(executeSteps.length, 2)
  const workspaceStep = executeSteps.find(step => step.includes('coding-review.mjs --execute'))
  const secretStep = executeSteps.find(step => step.includes('task-secrets.mjs'))
  assert.ok(workspaceStep.includes("if: env.ACCEPTANCE_MODE == 'workspace-review'"))
  assert.ok(secretStep.includes("if: env.ACCEPTANCE_MODE != 'workspace-review'"))
  assert.equal(workspaceStep.includes('task-secrets.mjs'), false)
  assert.equal(secretStep.includes('coding-workspace.mjs'), false)
  assert.ok(primary.includes("if: always() && env.ACCEPTANCE_MODE == 'workspace-review'"))
  assert.ok(primary.includes('coding-review.mjs --cleanup'))
  assert.ok(source.split('\n  factory:')[1].includes("inputs.mode == 'execute'"))
})

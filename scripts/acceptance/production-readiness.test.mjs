import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import {
  ACCEPTANCE_BRANCH, READINESS_ACTIONS, attestReadiness, discoverReadinessActions,
  publicFailure, requestAllowed, runReadiness, runtimePublicationProof, triggerGuard,
} from './production-readiness.mjs'

const APP = 'a'.repeat(40), DRIVER = 'b'.repeat(40), NOW = Date.parse('2026-11-04T22:00:00Z')
const id = n => `11111111-2222-4333-8444-${String(n).padStart(12, '0')}`
const OWNER = 'fixture-smoke-owner', WORKSPACE = id(1)
const EMAIL = 'fixture+mikka-smoke-owner@example.invalid', PASSWORD = 'SYNTHETIC-PASSWORD-DO-NOT-REPORT'
const COOKIE = 'SYNTHETIC-COOKIE-DO-NOT-REPORT'
const env = () => ({ GITHUB_REPOSITORY: 'aspectly-labs/Mikka', GITHUB_SHA: DRIVER,
  GITHUB_REF: ACCEPTANCE_BRANCH, GITHUB_EVENT_NAME: 'push', GH_TOKEN: 'SYNTHETIC-GITHUB-TOKEN',
  SMOKE_OWNER_EMAIL: EMAIL, SMOKE_OWNER_PASSWORD: PASSWORD })
const event = () => ({ repository: { full_name: 'aspectly-labs/Mikka' }, ref: ACCEPTANCE_BRANCH, after: DRIVER, deleted: false })
const plan = () => ({ purpose: 'production-readiness', mode: 'readonly', applicationSha: APP })
const attestation = () => ({ purpose: 'production-readiness', status: 'ready', repository: 'aspectly-labs/Mikka',
  applicationSha: APP, driverRevision: DRIVER, mode: 'readonly',
  metadataReadAuthorized: true, executionReady: false,
  runtime: { status: 'published', runId: 11, sourceCommit: APP, workerSha: null,
    sourceEvidence: 'verified_publish_step', validateJobId: 110, publishJobId: 111 }, checkedAt: new Date(NOW).toISOString() })
const response = (value, status = 200, headers = {}) => new Response(JSON.stringify(value), {
  status, headers: { 'content-type': 'application/json', ...headers },
})
const readinessRpc = { saveIssue: 'issues.saveIssue', getIssueThread: 'agents.getIssueThread', changeModelOrder: 'model-order.changeModelOrder' }
// The public shape emitted by the real Vite application plugin/build script.
const viteManifest = () => ({ version: 1, target: 'web', rendererBuild: 'a'.repeat(64),
  modules: { issues: ['saveIssue'], agents: ['getIssueThread'], 'model-order': ['changeModelOrder'], projects: ['saveProject'] },
  usedActions: [...Object.values(readinessRpc), 'projects.saveProject'], exports: 4,
  sourceActions: 34, inputs: [], serverModules: [] })
const VITE_PIN = '370cc898-local-prebuilt-1'
const viteDocument = (pin = VITE_PIN) => '<script type="module" crossorigin src="/mikka/assets/index-aBc123.js'
  + (pin ? '?dpl=' + pin : '') + '"></script>'
const release = () => ({ id: 11, name: 'E2B additive runtime release',
  path: '.github/workflows/e2b-official-runtime.yml', event: 'workflow_run',
  head_branch: 'main', head_sha: APP, head_repository: { full_name: 'aspectly-labs/Mikka' }, status: 'completed', conclusion: 'success' })
const publishedJobs = ({ runId = 11, runAttempt = 1, headSha = APP } = {}) => [
  { id: 108, run_id: runId, run_attempt: runAttempt, head_sha: headSha, name: 'test', status: 'completed', conclusion: 'success', steps: [] },
  { id: 109, run_id: runId, run_attempt: runAttempt, head_sha: headSha, name: 'check', status: 'completed', conclusion: 'success',
    steps: [{ number: 5, name: 'Compare canonical worker inputs across this push and check failed attempts', status: 'completed', conclusion: 'success' }] },
  { id: 107, run_id: runId, run_attempt: runAttempt, head_sha: headSha, name: 'web-ready', status: 'completed', conclusion: 'success',
    steps: [{ number: 4, name: 'Verify the promoted Cloudflare Web before allocating template builders', status: 'completed', conclusion: 'success' }] },
  { id: 110, run_id: runId, run_attempt: runAttempt, head_sha: headSha, name: 'release / validate / build', status: 'completed', conclusion: 'success',
    steps: [{ number: 6, name: 'Build private versioned candidates and require official file conservation', status: 'completed', conclusion: 'success' }] },
  { id: 111, run_id: runId, run_attempt: runAttempt, head_sha: headSha, name: 'release / templates', status: 'completed', conclusion: 'success',
    steps: [
      { number: 11, name: 'Make only fully accepted candidates public', status: 'completed', conclusion: 'success' },
      { number: 12, name: 'Preserve the complete public release report', status: 'completed', conclusion: 'success' },
    ] },
]
const dispatchReleaseZip = (sourceCommit, runId = 15, runAttempt = 2) => execFileSync('python3', ['-c',
  "import io, sys, zipfile\nbuf = io.BytesIO()\nwith zipfile.ZipFile(buf, 'w', zipfile.ZIP_DEFLATED) as z:\n    z.writestr('release.json', sys.stdin.buffer.read())\nsys.stdout.buffer.write(buf.getvalue())\n",
], { input: Buffer.from(JSON.stringify({
  sourceCommit, workerSha: 'c'.repeat(40),
  templates: Object.fromEntries(['desktop', 'claude', 'codex'].map(kind => [kind, {
    name: `mikka-${sourceCommit.slice(0, 12)}-${runId}-${runAttempt}-${kind}`, baseTemplate: kind,
    templateId: `tpl-${kind}`, buildId: `bld-${kind}`, preinstalled: true, public: true, buildStatus: 'ready',
  }])),
})) })
const skippedJobs = () => [
  ...publishedJobs().slice(0, 2),
  { id: 107, run_id: 11, name: 'web-ready', status: 'completed', conclusion: 'skipped', steps: [] },
  { id: 112, run_id: 11, name: 'release', status: 'completed', conclusion: 'skipped', steps: [] },
]

function fixture(options = {}) {
  const entries = [
    { id: id(11), harness: 'claude_code', provider: 'deepseek', model: 'remote-copper', source: { kind: 'api_key', keyId: id(2) }, credentialOwnerId: OWNER },
    { id: id(12), harness: 'claude_code', provider: 'claude', model: 'claude-haiku-5-5', source: { kind: 'subscription', connectionId: id(3) }, credentialOwnerId: OWNER },
    { id: id(13), harness: 'codex', provider: 'codex', model: 'gpt-6-luna', source: { kind: 'subscription', connectionId: id(4) }, credentialOwnerId: OWNER },
  ]
  const order = { entries, candidates: structuredClone(entries), customized: true, location: 'cloud', cloudReady: true,
    preferredHarness: 'claude_code', cloudModels: Object.fromEntries(entries.map(entry => [entry.id, 'ready'])) }
  options.order?.(order)
  const calls = []
  let orderReads = 0, versionReads = 0
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(input), method = init.method ?? 'GET'
    calls.push({ path: url.pathname + url.search, method, headers: init.headers, body: init.body })
    assert.equal(url.origin, 'https://app.aspectlylabs.com')
    assert.equal(init.redirect, 'error')
    assert.equal(init.headers.authorization, undefined)
    if (url.pathname === '/mikka/api/version') return response({ build: ++versionReads >= (options.buildChangeAt ?? Infinity) ? 'c'.repeat(40) : APP,
      apiBuild: versionReads >= (options.apiChangeAt ?? Infinity) ? 'e'.repeat(40) : 'd'.repeat(40) })
    if (url.pathname === '/mikka/api/auth/sign-in/email') {
      assert.deepEqual(JSON.parse(init.body), { email: EMAIL, password: PASSWORD })
      return response({}, options.loginStatus ?? 200, { 'set-cookie': 'better-auth.session_token=' + COOKIE + '; HttpOnly; Secure' })
    }
    assert.equal(init.headers.cookie, 'better-auth.session_token=' + COOKIE)
    if (url.pathname === '/mikka/api/auth/sign-out') return response({}, options.logoutStatus ?? 200)
    if (url.pathname === '/mikka/api/auth/get-session') return response({ user: { id: OWNER, email: options.foreignEmail ? 'other@example.invalid' : EMAIL } })
    if (url.pathname === '/mikka/api/bots') return response([{ id: id(5), ownerId: options.foreignBot ? 'other-owner' : OWNER, workspaceId: WORKSPACE }])
    if (url.pathname === '/mikka/api/rpc') {
      const { version, action, args } = JSON.parse(init.body)
      assert.deepEqual([version, args, init.headers['x-mikka-rpc']], [1, [WORKSPACE], '1'])
      const rpc = result => response({ version, ok: true, result })
      if (action === 'model-order.getModelOrder') {
        const value = structuredClone(order)
        if (++orderReads > 1 && options.orderChanged) value.entries.reverse()
        return rpc(value)
      }
      if (action === 'model-api-keys.getApiKeys') return options.apiHttpFailure
        ? response({ error: PASSWORD + COOKIE }, 402) : rpc({ keys: [{ id: id(2), provider: 'deepseek' }] })
      assert.equal(action, 'bots.listWorkspaceBots')
      return rpc({ bots: [{ id: id(5), ownerId: OWNER,
        status: options.busy ? 'running' : 'idle', runningThreads: options.busy ? 1 : 0, name: 'PRIVATE BOT NAME' }] })
    }
    if (url.pathname === '/mikka/api/subscriptions') return response({ connections: [
      { id: id(3), provider: 'claude', state: 'connected', paused: false },
      { id: id(4), provider: 'codex', state: 'connected', paused: false },
      ...(options.extraConnections ?? []),
    ] })
    if (url.pathname === '/mikka/en' || url.pathname === '/mikka/en/settings') return new Response(viteDocument())
    if (url.pathname === '/mikka/renderer-manifest.json') {
      assert.equal(url.search, '?dpl=' + VITE_PIN)
      const manifest = viteManifest()
      options.manifest?.(manifest)
      return response(manifest, options.manifestStatus ?? 200, options.manifestHeaders)
    }
    assert.fail('Unexpected readiness request ' + method + ' ' + url.pathname)
  }
  return { calls, order, fetchImpl, run: args => runReadiness({ env: env(), event: event(), plan: plan(), attestation: attestation(),
    fetchImpl, now: () => NOW, ...args }) }
}

test('only the existing acceptance push or a main manual readonly request is authorized', () => {
  assert.deepEqual(triggerGuard(env(), event(), plan()), { applicationSha: APP, driverRevision: DRIVER, mode: 'readonly' })
  const manualEnv = { ...env(), GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main' }
  assert.equal(triggerGuard(manualEnv, { repository: event().repository, inputs: { application_sha: APP } }, plan()).applicationSha, APP)
  for (const change of [{ GITHUB_REF: 'refs/heads/other' }, { GITHUB_EVENT_NAME: 'pull_request' },
    { GITHUB_REPOSITORY: 'foreign/repo' }, { GITHUB_REPOSITORY: 'alexj11324/Mikka' }, { GITHUB_SHA: 'not-a-sha' }])
    assert.throws(() => triggerGuard({ ...env(), ...change }, event(), plan()), /trigger_rejected/)
  // The repository moved; the old name is not the canonical repository.
  assert.throws(() => triggerGuard(env(), { ...event(), repository: { full_name: 'alexj11324/Mikka' } }, plan()), /trigger_rejected/)
  assert.throws(() => triggerGuard(env(), { ...event(), deleted: true }, plan()), /trigger_rejected/)
  assert.throws(() => triggerGuard(env(), { ...event(), after: APP }, plan()), /trigger_rejected/)
  assert.throws(() => triggerGuard(env(), event(), { ...plan(), mode: 'active' }), /plan_invalid/)
  assert.throws(() => triggerGuard(manualEnv, { repository: event().repository, inputs: { application_sha: APP, mode: 'active' } }, plan()), /trigger_rejected/)
})

test('attestation checks the live build and runtime release before smoke credentials and never sends the GitHub token to production', async () => {
  const credentialsUnusable = new Proxy(env(), { get(target, key) { if (String(key).startsWith('SMOKE_')) assert.fail('credential read before attestation'); return target[key] } })
  const calls = []
  const actual = await attestReadiness({ env: credentialsUnusable, event: event(), plan: plan(), now: () => NOW,
    fetchImpl: async (url, init) => {
      calls.push(String(url))
      if (new URL(url).origin === 'https://api.github.com') {
        assert.equal(init.headers.authorization, 'Bearer SYNTHETIC-GITHUB-TOKEN')
        return response(String(url).includes('/jobs?') ? { jobs: publishedJobs() } : { workflow_runs: [release('worker')] })
      }
      assert.equal(init.headers.authorization, undefined)
      return response({ build: APP })
    } })
  assert.deepEqual(actual, attestation())
  assert.equal(calls.length, 4)
})

test('a missing, pending, foreign or wrong-SHA worker is unproven rather than a forged exact release', async () => {
  for (const change of [{ head_sha: DRIVER }, { status: 'in_progress', conclusion: null },
    { head_repository: { full_name: 'foreign/repo' } }, { head_branch: 'other' }]) {
    const result = await attestReadiness({ env: env(), event: event(), plan: plan(), now: () => NOW,
      fetchImpl: async url => new URL(url).origin === 'https://api.github.com'
        ? response({ workflow_runs: [{ ...release('worker'), ...change }] }) : response({ build: APP }) })
    assert.equal(result.status, 'partial')
    assert.equal(result.runtime.status, 'unproven')
    assert.equal(result.runtime.sourceCommit, null)
    assert.equal(result.runtime.workerSha, null)
    assert.equal(result.executionReady, false)
  }
})

test('a successful hash-unchanged workflow with skipped validate/publish cannot prove a worker release', async () => {
  const runtime = runtimePublicationProof(release('worker'), skippedJobs(), APP)
  assert.deepEqual(runtime, { runId: 11, sourceCommit: null, workerSha: null, status: 'not_published', code: 'publish_skipped' })
  const metadata = await fixture().run({ attestation: { ...attestation(), status: 'partial', runtime } })
  assert.equal(metadata.status, 'partial')
  assert.equal(metadata.metadataStatus, 'ready')
  assert.ok(metadata.cases.every(item => item.status === 'ready'))
  assert.equal(metadata.executionReady, false)
  assert.equal(metadata.runtime.sourceCommit, null)
  assert.equal(metadata.sessionClosed, true)
  assert.equal(Object.hasOwn(metadata, 'workerReleaseSha'), false)
})

test('publish proof requires both exact successful jobs and the actual publish step', () => {
  for (const jobs of [[], publishedJobs().map(job => ({ ...job, run_id: 99 })),
    publishedJobs().map(job => job.name === 'release / templates' ? { ...job, steps: [] } : job),
    publishedJobs().map(job => job.name === 'release / templates' ? { ...job, steps: job.steps.map(step => ({ ...step, conclusion: 'skipped' })) } : job),
    skippedJobs().map(job => job.name === 'check' ? { ...job, steps: job.steps.map(step => ({ ...step, conclusion: 'skipped' })) } : job)])
    assert.equal(runtimePublicationProof(release('worker'), jobs, APP).status, 'unproven')
  const proof = runtimePublicationProof(release('worker'), publishedJobs(), APP)
  assert.equal(proof.status, 'published')
  assert.equal(proof.sourceCommit, APP)
  assert.equal(proof.workerSha, null, 'application commit is not the worker content hash')
  // A manual workflow_dispatch cannot rely on run.head_sha alone; it requires a verified release report.
  assert.equal(runtimePublicationProof({ ...release('worker'), event: 'workflow_dispatch', run_attempt: 2 },
    publishedJobs({ runId: 11, runAttempt: 2 }), APP).status, 'unproven')
})

test('a manual workflow_dispatch proves readiness only when its verified release report matches applicationSha', async () => {
  const runDispatch = async sourceCommit => {
    const run = { ...release('worker'), id: 15, run_attempt: 2, event: 'workflow_dispatch',
      run_started_at: new Date(NOW - 60_000).toISOString(),
      repository: { id: 1427517699, full_name: 'aspectly-labs/Mikka' },
      head_repository: { id: 1427517699, full_name: 'aspectly-labs/Mikka' } }
    const zip = dispatchReleaseZip(sourceCommit, 15, 2)
    const api = 'https://api.github.com/repos/aspectly-labs/Mikka'
    const artifact = { id: 515, name: 'e2b-release-evidence-15-2', expired: false, size_in_bytes: zip.length,
      digest: 'sha256:' + createHash('sha256').update(zip).digest('hex'),
      created_at: new Date(NOW - 10_000).toISOString(), expires_at: new Date(NOW + 3_600_000).toISOString(),
      url: `${api}/actions/artifacts/515`, archive_download_url: `${api}/actions/artifacts/515/zip`,
      workflow_run: { id: 15, repository_id: 1427517699, head_repository_id: 1427517699, head_branch: 'main', head_sha: APP } }
    const blobUrl = 'https://pipelines.actions.githubusercontent.com/artifact-515.zip'
    return attestReadiness({ env: env(), event: event(), plan: plan(), now: () => NOW,
      fetchImpl: async url => {
        const parsed = new URL(url)
        if (parsed.origin === 'https://app.aspectlylabs.com') return response({ build: APP })
        if (parsed.href === blobUrl) return new Response(zip, { status: 200, headers: { 'content-length': String(zip.length) } })
        if (parsed.pathname === '/repositories/1427517699/actions/artifacts/515/zip') return new Response(null, { status: 302, headers: { location: blobUrl } })
        if (parsed.pathname.endsWith('/actions/runs')) return response({ workflow_runs: [run] })
        if (parsed.pathname.endsWith('/actions/runs/15/attempts/2/jobs')) return response({ jobs: publishedJobs({ runId: 15, runAttempt: 2 }) })
        if (parsed.pathname.endsWith('/actions/runs/15')) return response(run)
        if (parsed.pathname.endsWith('/actions/runs/15/artifacts')) return response({ total_count: 1, artifacts: [artifact] })
        if (parsed.pathname.endsWith('/actions/artifacts/515')) return response(artifact)
        assert.fail('Unexpected URL: ' + parsed.href)
      } })
  }
  const older = await runDispatch(DRIVER)
  assert.equal(older.status, 'partial')
  assert.deepEqual(older.runtime, { runId: 15, sourceCommit: null, workerSha: null, status: 'unproven', code: 'publish_unproven' })
  const exact = await runDispatch(APP)
  assert.equal(exact.status, 'ready')
  assert.equal(exact.runtime.status, 'published')
  assert.equal(exact.runtime.runId, 15)
  assert.equal(exact.runtime.sourceCommit, APP)
})

test('wrong or stale attestations reject before either account value is accessed', async () => {
  const noCredentials = new Proxy(env(), { get(target, key) { if (String(key).startsWith('SMOKE_')) assert.fail('credential access'); return target[key] } })
  for (const patch of [{ applicationSha: DRIVER }, { driverRevision: APP }, { purpose: 'other' },
    { mode: 'active' }, { checkedAt: new Date(NOW - 300001).toISOString() }, { checkedAt: new Date(NOW + 1).toISOString() }]) {
    await assert.rejects(runReadiness({ env: noCredentials, event: event(), plan: plan(), attestation: { ...attestation(), ...patch },
      now: () => NOW, fetchImpl: () => assert.fail('network before attestation') }), /attestation_required/)
  }
})

test('the HTTP boundary permits only the normal auth lifecycle and allowlisted reads', () => {
  const url = path => new URL(path, 'https://app.aspectlylabs.com')
  assert.equal(requestAllowed(url('/mikka/api/auth/sign-in/email'), 'POST'), true)
  assert.equal(requestAllowed(url('/mikka/api/auth/sign-out'), 'POST'), true)
  const read = { version: 1, action: 'model-order.getModelOrder', args: [WORKSPACE] }
  assert.equal(requestAllowed(url('/mikka/api/rpc'), 'POST', read), true)
  for (const patch of [{ action: 'model-order.changeModelOrder' }, { action: 'issues.saveIssue' }, { args: [] }, { args: [WORKSPACE, true] }])
    assert.equal(requestAllowed(url('/mikka/api/rpc'), 'POST', { ...read, ...patch }), false)
  for (const path of ['/mikka/api/mobile/chat', '/mikka/en', '/mikka/api/bots', '/mikka/api/factory/tasks/' + id(99), '/mikka/api/mobile/model'])
    assert.equal(requestAllowed(url(path), 'POST'), false)
  for (const method of ['PUT', 'PATCH', 'DELETE']) assert.equal(requestAllowed(url('/mikka/api/mobile/model'), method), false)
  for (const value of ['https://foreign.invalid/mikka/api/version', 'https://user@api.github.com/mikka/api/version',
    'https://app.aspectlylabs.com/mikka/assets/%2e%2e/secret.js',
    'https://app.aspectlylabs.com/mikka/api/subscriptions?workspace=' + WORKSPACE + '&extra=1'])
    assert.equal(requestAllowed(new URL(value), 'GET'), false)
})

function assertReadCalls(calls) {
  assert.deepEqual(calls.filter(call => call.method !== 'GET').map(call => call.path === '/mikka/api/rpc' ? JSON.parse(call.body).action : call.path),
    ['/mikka/api/auth/sign-in/email', 'model-order.getModelOrder', 'model-api-keys.getApiKeys', 'bots.listWorkspaceBots',
      'model-order.getModelOrder', '/mikka/api/auth/sign-out'])
}

test('normal-login metadata readiness has no task/model/settings mutation and exports no credential or content', async () => {
  const f = fixture(), report = await f.run()
  assert.equal(report.status, 'ready')
  assert.equal(report.sessionClosed, true)
  assert.deepEqual(report.cases.map(item => item.status), ['ready', 'ready', 'ready'])
  assert.equal(report.order.unchanged, true)
  assert.equal(report.order.beforeSha256, report.order.afterSha256)
  assert.equal(report.paidExecutionVerified, false)
  assert.equal(report.activity.allProjectIdleVerified, false)
  assert.equal(report.activity.runtimeLeasesVerified, false)
  assert.equal(report.taskState, 'not_requested')
  assert.equal(report.taskCreationRequests, 0); assert.equal(report.preferenceMutationRequests, 0); assert.equal(report.modelCalls, 0)
  assert.equal(report.backendMaintenanceWritesMeasured, false)
  assert.equal(report.normalSessionObserved, true)
  assertReadCalls(f.calls)
  assert.equal(f.calls.some(call => call.headers['next-action']), false)
  for (const secret of [PASSWORD, COOKIE, EMAIL, 'SYNTHETIC-GITHUB-TOKEN', 'PRIVATE BOT NAME', 'PRIVATE TASK TITLE'])
    assert.equal(JSON.stringify(report).includes(secret), false)
})

test('API metadata HTTP failure still checks each official subscription independently', async () => {
  const f = fixture({ apiHttpFailure: true }), report = await f.run()
  assert.equal(report.status, 'partial')
  assert.deepEqual(report.cases.map(item => item.status), ['blocked', 'ready', 'ready'])
  assert.equal(report.cases[0].httpStatus, 402)
  assert.equal(f.calls.filter(call => call.path.startsWith('/mikka/api/subscriptions?')).length, 2)
  assert.equal(JSON.stringify(report).includes(PASSWORD), false)
  assert.equal(report.sessionClosed, true)
})

test('reported API balance block does not substitute or skip either official model', async () => {
  const report = await fixture({ order: order => { order.entries[0].block = { reason: 'balance' } } }).run()
  assert.deepEqual(report.cases.map(item => [item.model, item.status]), [
    [undefined, 'blocked'], ['claude-haiku-5-5', 'ready'], ['gpt-6-luna', 'ready'],
  ])
  assert.equal(report.cases[0].code, 'source_blocked')
  assert.equal(report.cases[0].block, 'balance')
})

test('an unresolved source check is not advertised as ready', async () => {
  const report = await fixture({ order: order => { order.entries[1].block = { reason: 'checking' } } }).run()
  assert.equal(report.cases[1].status, 'blocked')
  assert.equal(report.cases[1].code, 'source_checking')
  assert.equal(report.cases[2].status, 'ready')
})

test('foreign credential ownership and ambiguous subscription sources fail without a fallback', async () => {
  const foreign = await fixture({ order: order => { order.candidates[1].credentialOwnerId = 'another-owner' } }).run()
  assert.equal(foreign.cases[1].code, 'source_missing')
  assert.equal(foreign.cases[2].status, 'ready')
  const ambiguous = await fixture({ order: order => { order.candidates.push({ ...order.candidates[1],
    id: id(17), source: { kind: 'subscription', connectionId: id(7) } }) },
    extraConnections: [{ id: id(7), provider: 'claude', state: 'connected', paused: false }] }).run()
  assert.equal(ambiguous.cases[1].code, 'source_ambiguous')
  const offline = await fixture({ order: order => { order.cloudReady = false } }).run()
  assert.ok(offline.cases.every(item => item.code === 'cloud_unavailable'))
})

test('a different session or Bot owner is rejected and the new auth session is signed out', async () => {
  for (const options of [{ foreignEmail: true }, { foreignBot: true }]) {
    const f = fixture(options), report = await f.run()
    assert.equal(report.status, 'blocked')
    assert.equal(report.scope, undefined)
    assert.equal(report.sessionClosed, true)
    assert.equal(f.calls.some(call => call.path === '/mikka/api/rpc'), false)
  }
})

test('existing work is reported as busy without stopping it or hiding available subscriptions', async () => {
  const f = fixture({ busy: true }), report = await f.run()
  assert.equal(report.status, 'partial')
  assert.equal(report.activity.code, 'workspace_busy')
  assert.equal(report.activity.unfinishedWorkspaceBotRuns, 1)
  assert.equal(report.activity.scope, 'current_workspace_bot_runs')
  assert.ok(report.cases.every(item => item.status === 'ready'))
  assert.equal(f.calls.some(call => call.path.endsWith('/stop')), false)
  assert.equal(JSON.stringify(report).includes('PRIVATE TASK TITLE'), false)
})

test('a concurrent preference change is detected and never restored or overwritten', async () => {
  const f = fixture({ orderChanged: true }), report = await f.run()
  assert.equal(report.status, 'blocked'); assert.equal(report.code, 'order_changed')
  assert.equal(report.order.unchanged, false)
  assert.notEqual(report.order.beforeSha256, report.order.afterSha256)
  assertReadCalls(f.calls)
  assert.equal(report.sessionClosed, true)
})

test('the Vite production document publishes the same three readiness actions without dispatching one', async () => {
  const f = fixture(), report = await f.run()
  assert.equal(report.status, 'ready')
  assert.equal(report.actionDiscovery.transport, 'rpc')
  assert.equal(report.actionDiscovery.manifestsRead, 1)
  assert.equal(report.actionDiscovery.rpcVersion, 1)
  assert.deepEqual(report.actionDiscovery.required, READINESS_ACTIONS)
  assert.deepEqual(report.actionDiscovery.found, READINESS_ACTIONS)
  assert.deepEqual(report.actionDiscovery.missing, [])
  assert.equal(report.executionReady, false)
  assert.equal(report.taskCreationRequests, 0)
  assert.equal(report.preferenceMutationRequests, 0)
  assert.equal(report.sessionClosed, true)
  assertReadCalls(f.calls)
  assert.equal(f.calls.some(call => call.path.includes('/assets/')), false)
  assert.equal(f.calls.some(call => call.path.includes('section=projects')), false)
})

test('closing reads after discovery are pinned to the release that published the action list', async () => {
  const f = fixture(), report = await f.run()
  assert.equal(report.status, 'ready')
  assert.equal(report.actionDiscovery.deploymentId, VITE_PIN)
  const listed = f.calls.findIndex(call => call.path.startsWith('/mikka/renderer-manifest.json'))
  const later = f.calls.slice(listed + 1), header = call => call.headers['x-deployment-id']
  const scoped = later.filter(call => call.path.startsWith('/mikka/api/') && !call.path.startsWith('/mikka/api/version') && !call.path.startsWith('/mikka/api/auth/'))
  assert.ok(scoped.some(call => call.path === '/mikka/api/rpc' && JSON.parse(call.body).action === 'model-order.getModelOrder') && scoped.some(call => call.path === '/mikka/api/bots'))
  assert.ok(scoped.every(call => header(call) === VITE_PIN))
  assert.ok(f.calls.filter(call => call.path.startsWith('/mikka/api/version') || call.path.startsWith('/mikka/api/auth/')).every(call => header(call) === undefined))
  assert.ok(f.calls.slice(0, listed).every(call => header(call) === undefined))
})

test('Vite readiness requires the actual web used-action inventory and matching module exports', async () => {
  for (const mutate of [
    manifest => { manifest.target = 'desktop' },
    manifest => { manifest.version = 2 },
    manifest => { manifest.rendererBuild = 'development' },
    manifest => { manifest.usedActions.push('issues.saveIssue') },
    manifest => { manifest.modules.agents = ['getCoordinatorChat'] },
  ]) {
    const report = await fixture({ manifest: mutate }).run()
    assert.equal(report.status, 'partial')
    assert.equal(report.actionDiscovery.manifestsFailed, 1)
    assert.deepEqual(report.actionDiscovery.found, [])
    assert.equal(report.sessionClosed, true)
  }
  const absent = await fixture({ manifest: manifest => {
    manifest.usedActions = manifest.usedActions.filter(action => action !== 'model-order.changeModelOrder')
  } }).run()
  assert.equal(absent.status, 'partial')
  assert.deepEqual(absent.actionDiscovery.missing, ['changeModelOrder'])
  assert.deepEqual(absent.actionDiscovery.found, ['saveIssue', 'getIssueThread'])
})

test('failed Vite manifest reads report every action missing', async () => {
  for (const options of [{ manifestStatus: 503 }, { manifestHeaders: { 'content-type': 'text/html' } }]) {
    const f = fixture(options), report = await f.run()
    assert.equal(report.status, 'partial')
    assert.equal(report.actionDiscovery.manifestsFailed, 1)
    assert.deepEqual(report.actionDiscovery.missing, READINESS_ACTIONS)
    assert.equal(report.sessionClosed, true)
  }
})

test('Vite readiness permits only the same-origin manifest and one valid public deployment pin', async () => {
  const url = path => new URL(path, 'https://app.aspectlylabs.com')
  for (const path of ['/mikka/renderer-manifest.json', '/mikka/renderer-manifest.json?dpl=' + VITE_PIN])
    assert.equal(requestAllowed(url(path), 'GET'), true)
  for (const path of ['/mikka/renderer-manifest.json?dpl=', '/mikka/renderer-manifest.json?dpl=a&dpl=b',
    '/mikka/renderer-manifest.json?dpl=' + VITE_PIN + '&extra=1', '/mikka/renderer-manifest.json?dpl=not.a.pin', '/mikka/renderer-manifest.json?dpl=' + 'a'.repeat(33),
    '/mikka/assets/arbitrary.js', '/mikka/api/rpc', '/mikka/api/desktop/rpc']) {
    assert.equal(requestAllowed(url(path), 'GET'), false)
    assert.equal(requestAllowed(url(path), 'POST'), false)
  }
  for (const asset of ['https://foreign.invalid/mikka/assets/index-aBc123.js',
    '/mikka/assets/index-aBc123.js?extra=1', '/mikka/assets/index-aBc123.js?dpl=a&dpl=b',
    '/mikka/assets/%2e%2e/index.js', '/mikka/assets/index-aBc123.js#other']) {
    const paths = []
    const result = await discoverReadinessActions(async path => {
      paths.push(path)
      return new Response('<script type="module" src="' + asset + '"></script>')
    })
    assert.deepEqual(result.found, [])
    assert.equal(paths.some(path => path.includes('renderer-manifest.json')), false)
  }
})

test('unpinned local Vite and deployment-changing documents keep their own discovery boundary', async () => {
  const paths = []
  const unpinned = await discoverReadinessActions(async path => {
    paths.push(path)
    return path === '/mikka/renderer-manifest.json' ? response(viteManifest()) : new Response(viteDocument(''))
  })
  assert.deepEqual(unpinned.found, READINESS_ACTIONS)
  assert.equal(unpinned.manifestsRead, 1)
  assert.equal(paths.at(-1), '/mikka/renderer-manifest.json')
  const changed = await discoverReadinessActions(async path => {
    assert.ok(!path.includes('renderer-manifest.json'), 'Mixed deployment documents must fail before a manifest request')
    return new Response(viteDocument(path === '/en' ? 'release-1' : 'release-2'))
  })
  assert.equal(changed.manifestsFailed, 1)
  assert.deepEqual(changed.found, [])
})

test('deployment movement and sign-out failure cannot produce ready', async () => {
  const api = await fixture({ apiChangeAt: 3 }).run()
  assert.equal(api.status, 'blocked'); assert.equal(api.code, 'build_mismatch', 'an API binding updated in place is a different deployment')
  assert.equal(api.sessionClosed, true)
  const changed = await fixture({ buildChangeAt: 3 }).run()
  assert.equal(changed.status, 'blocked'); assert.equal(changed.code, 'build_mismatch')
  assert.equal(changed.sessionClosed, true)
  const logout = await fixture({ logoutStatus: 503 }).run()
  assert.equal(logout.status, 'blocked'); assert.equal(logout.code, 'session_close_failed')
  assert.equal(logout.sessionClosed, false)
  assert.deepEqual(publicFailure(new Error(PASSWORD)), { status: 'failed', code: 'acceptance_failed' })
})

test('the candidate workflow keeps OIDC after attestation, two named secrets, and a shared non-cancelling lock', async () => {
  const root = new URL('../../', import.meta.url)
  const workflow = await readFile(new URL('.github/workflows/production-readiness.yml', root), 'utf8')
  assert.ok(workflow.indexOf('production-readiness.mjs --attest') < workflow.indexOf('uses: Infisical/'))
  assert.equal((workflow.match(/secret-name: SMOKE_OWNER_(?:EMAIL|PASSWORD)/g) ?? []).length, 2)
  assert.match(workflow, /group: .*production-smoke-owner-acceptance/)
  assert.match(workflow, /cancel-in-progress: false/)
  assert.doesNotMatch(workflow, /run-proactive-acceptance|group-policy-preflight\.mjs|VERCEL_DEPLOY_TOKEN|mode:\s*active/)
  assert.match(workflow, /production-readiness-report\/attestation\.json\s+production-readiness-report\/report\.json/)
  for (const path of ['project-decisions-acceptance.yml']) {
    const other = await readFile(new URL('.github/workflows/' + path, root), 'utf8')
    assert.match(other, /group: production-smoke-owner-acceptance\n  cancel-in-progress: false/)
  }
})

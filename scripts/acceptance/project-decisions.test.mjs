import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import {
  AcceptanceError, CASES as definitions, ORIGIN, REPOSITORY, actionResult, attestDeployment, buildTaskPrompt,
  decisionProof, discoverActions, publicFailure, readChatState, runProjectDecisionsAcceptance, smallArtifactBytes, successfulRelease, triggerGuard, workerReleaseProof,
} from './project-decisions.mjs'
import { decode, encode } from '../../lib/desktop-rpc/wire.ts'
import { releaseVersionGuard } from './rpc-actions.mjs'

const SHA = 'a'.repeat(40)
const OWNER = 'synthetic-owner'
const CASES = definitions.map(item => ({ ...item, model: 'remote-' + item.provider }))
const id = n => '10000000-0000-4000-8000-' + n.toString(16).padStart(12, '0')
const WS = id(1), PROJECT = id(2), ISSUE = id(3), BOT = id(4), RUN = id(5)
const CLAUDE = id(7), CODEX = id(8), DIRECTION = id(9)
const EPOCH = Date.parse('2026-11-04T12:00:00Z')
const env = (mode = 'preflight') => ({
  GITHUB_REPOSITORY: REPOSITORY, GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'workflow_dispatch',
  GITHUB_SHA: SHA, MIKKA_EXPECTED_DEPLOYMENT_SHA: SHA, MIKKA_PROJECT_DECISIONS_MODE: mode,
  SMOKE_OWNER_EMAIL: 'test+mikka-smoke-project@example.invalid', SMOKE_OWNER_PASSWORD: 'private-password-sentinel',
})
const event = mode => ({ inputs: { mode: mode ?? 'preflight' } })
const attestation = (mode = 'preflight') => ({
  status: 'ready', issue: 1245, repository: REPOSITORY, revision: SHA, mode, workerReleaseSha: SHA,
  workerReleaseRunId: 12, checkedAt: new Date(EPOCH).toISOString(),
})
const release = kind => ({
  id: kind === 'web' ? 11 : 12, name: kind === 'web' ? 'Web deploy' : 'E2B additive runtime release',
  path: kind === 'web' ? '.github/workflows/web-deploy.yml' : '.github/workflows/e2b-official-runtime.yml',
  head_sha: SHA, head_branch: 'main', head_repository: { full_name: REPOSITORY },
  event: kind === 'web' ? 'push' : 'workflow_run', status: 'completed', conclusion: 'success',
})
const workerJobs = ({ runId = 12, runAttempt = 1, headSha = SHA, published = true, inputsEvaluated = true } = {}) => [
  { id: 101, run_id: runId, run_attempt: runAttempt, head_sha: headSha, name: 'test', status: 'completed', conclusion: 'success', steps: [] },
  { id: 102, run_id: runId, run_attempt: runAttempt, head_sha: headSha, name: 'check', status: 'completed', conclusion: 'success', steps: [
    { number: 4, name: 'Use a Cloudflare gateway observation that serves current main', status: 'completed', conclusion: 'success' },
    { number: 5, name: 'Compare canonical worker inputs across this push and check failed attempts', status: 'completed', conclusion: inputsEvaluated ? 'success' : 'skipped' },
  ] },
  ...(published ? [
    { id: 103, run_id: runId, run_attempt: runAttempt, head_sha: headSha, name: 'web-ready', status: 'completed', conclusion: 'success', steps: [
      { number: 4, name: 'Verify the promoted Cloudflare Web before allocating template builders', status: 'completed', conclusion: 'success' },
    ] },
    { id: 104, run_id: runId, run_attempt: runAttempt, head_sha: headSha, name: 'release / validate / build', status: 'completed', conclusion: 'success', steps: [
      { number: 6, name: 'Build private versioned candidates and require official file conservation', status: 'completed', conclusion: 'success' },
    ] },
    { id: 105, run_id: runId, run_attempt: runAttempt, head_sha: headSha, name: 'release / templates', status: 'completed', conclusion: 'success', steps: [
      { number: 11, name: 'Make only fully accepted candidates public', status: 'completed', conclusion: 'success' },
      { number: 12, name: 'Preserve the complete public release report', status: 'completed', conclusion: 'success' },
    ] },
  ] : [
    { id: 103, run_id: runId, run_attempt: runAttempt, head_sha: headSha, name: 'web-ready', status: 'completed', conclusion: 'skipped', steps: [] },
    { id: 104, run_id: runId, run_attempt: runAttempt, head_sha: headSha, name: 'release', status: 'completed', conclusion: 'skipped', steps: [] },
  ]),
]
const releaseReport = ({ sourceCommit = SHA, workerSha = 'c'.repeat(40), runId = 12, runAttempt = 2, publicReady = true } = {}) => ({
  sourceCommit, workerSha,
  templates: Object.fromEntries(['desktop', 'claude', 'codex'].map(kind => [kind, {
    name: `mikka-${sourceCommit.slice(0, 12)}-${runId}-${runAttempt}-${kind}`, baseTemplate: kind,
    templateId: `tpl-${kind}`, buildId: `bld-${kind}`, preinstalled: true,
    ...(publicReady ? { public: true, buildStatus: 'ready' } : {}),
  }])),
})
const releaseZip = report => execFileSync('python3', ['-c',
  "import io, sys, zipfile\nbuf = io.BytesIO()\nwith zipfile.ZipFile(buf, 'w', zipfile.ZIP_DEFLATED) as z:\n    z.writestr('release.json', sys.stdin.buffer.read())\nsys.stdout.buffer.write(buf.getvalue())\n",
], { input: Buffer.from(JSON.stringify(report)) })
const dispatchRun = ({ id: runId = 12, runAttempt = 2, headSha = SHA } = {}) => ({
  ...release('worker'), id: runId, run_attempt: runAttempt, event: 'workflow_dispatch', head_sha: headSha,
  run_started_at: new Date(EPOCH - 60_000).toISOString(),
  repository: { id: 1427517699, full_name: REPOSITORY },
  head_repository: { id: 1427517699, full_name: REPOSITORY },
})

test('trigger gate binds the manual main SHA and refuses automatic model spend', () => {
  assert.deepEqual(triggerGuard(env(), event()), { revision: SHA, mode: 'preflight' })
  assert.throws(() => triggerGuard({ ...env('active'), GITHUB_EVENT_NAME: 'workflow_run' }, { workflow_run: release('web') }), /trigger_rejected/)
  for (const changed of [
    { GITHUB_REPOSITORY: 'other/repo' }, { GITHUB_REF: 'refs/pull/1/merge' }, { GITHUB_EVENT_NAME: 'pull_request' },
    { GITHUB_SHA: 'b'.repeat(40) }, { MIKKA_EXPECTED_DEPLOYMENT_SHA: 'main' }, { MIKKA_PROJECT_DECISIONS_MODE: 'all' },
  ]) assert.throws(() => triggerGuard({ ...env(), ...changed }, event()))
})

test('a canonical aspectly-labs/Mikka dispatch attests against its own receipts; the old repository name is refused', async () => {
  assert.equal(REPOSITORY, 'aspectly-labs/Mikka')
  const canonical = { ...env(), GITHUB_REPOSITORY: 'aspectly-labs/Mikka', GH_TOKEN: 'private-github-token' }
  const urls = []
  const fetchImpl = async (url, init) => {
    urls.push(String(url))
    assert.equal(init.redirect, 'error')
    const parsed = new URL(url)
    if (parsed.origin === ORIGIN) return Response.json({ build: SHA })
    if (parsed.pathname.endsWith('/actions/runs/12/jobs')) return Response.json({ jobs: workerJobs({ runId: 12, published: true }) })
    return Response.json({ workflow_runs: [{ ...release('worker'), head_repository: { full_name: 'aspectly-labs/Mikka' } }] })
  }
  const proof = await attestDeployment({ env: canonical, event: event(), fetchImpl, now: () => EPOCH })
  assert.equal(proof.status, 'ready')
  assert.equal(proof.repository, 'aspectly-labs/Mikka')
  const github = urls.filter(url => url.startsWith('https://api.github.com/'))
  assert.ok(github.length > 0 && github.every(url => url.startsWith('https://api.github.com/repos/aspectly-labs/Mikka/')))
  // The repository moved: the old name is no longer the canonical one.
  assert.throws(() => triggerGuard({ ...canonical, GITHUB_REPOSITORY: 'alexj11324/Mikka' }, event()), /trigger_rejected/)
  assert.equal(successfulRelease([{ ...release('worker'), head_repository: { full_name: 'alexj11324/Mikka' } }], SHA, 'worker'), null)
  await assert.rejects(runProjectDecisionsAcceptance({ env: env(), event: event(), attestation: { ...attestation(), repository: 'alexj11324/Mikka' },
    fetchImpl: () => assert.fail('network before attestation') }), /attestation_required/)
})

test('runtime release must be exact SHA/repository/workflow/main on workflow_run or workflow_dispatch; push and legacy names are rejected', () => {
  assert.equal(successfulRelease([release('worker')], SHA, 'worker').id, 12)
  assert.equal(successfulRelease([{ ...release('worker'), event: 'workflow_dispatch' }], SHA, 'worker').id, 12)
  for (const changed of [
    { head_sha: 'b'.repeat(40) }, { id: 0 }, { event: 'push' }, { event: 'pull_request' }, { head_branch: 'feature' },
    { path: '.github/workflows/e2b-byos.yml' }, { name: 'E2B official instance runtime' }, { name: 'Unrelated' }, { conclusion: 'failure' },
    { head_repository: { full_name: 'fork/Mikka' } }, { status: 'in_progress' },
  ]) assert.equal(successfulRelease([{ ...release('worker'), ...changed }], SHA, 'worker'), null)
  assert.equal(workerReleaseProof(release('worker'), workerJobs()).status, 'published')
  // Skipped release jobs cover both unchanged inputs and retry suppression of failed inputs;
  // never treat them as a verified release.
  assert.deepEqual(workerReleaseProof(release('worker'), workerJobs({ published: false })),
    { status: 'not_published', code: 'publish_skipped', runId: 12 })
  // A workflow_run triggered by a failed Cloudflare deploy skips the worker-inputs check step.
  assert.deepEqual(workerReleaseProof(release('worker'), workerJobs({ published: false, inputsEvaluated: false })),
    { status: 'unproven', code: 'publish_unproven', runId: 12 })
  // A workflow_dispatch may publish an earlier served commit; jobs alone cannot prove sourceCommit === head_sha.
  const dispatched = dispatchRun()
  assert.deepEqual(workerReleaseProof(dispatched, workerJobs({ runId: 12, runAttempt: 2 })),
    { status: 'unproven', code: 'publish_unproven', runId: 12 })
  assert.deepEqual(workerReleaseProof(dispatched, workerJobs({ runId: 12, runAttempt: 2 }),
    { report: releaseReport({ sourceCommit: 'b'.repeat(40), runId: 12, runAttempt: 2 }) }),
    { status: 'unproven', code: 'publish_unproven', runId: 12 })
  assert.deepEqual(workerReleaseProof(dispatched, workerJobs({ runId: 12, runAttempt: 2 }),
    { report: releaseReport({ sourceCommit: SHA, runId: 12, runAttempt: 2, publicReady: false }) }),
    { status: 'unproven', code: 'publish_unproven', runId: 12 })
  assert.equal(workerReleaseProof(dispatched, workerJobs({ runId: 12, runAttempt: 2 }),
    { report: releaseReport({ sourceCommit: SHA, runId: 12, runAttempt: 2 }) }).status, 'published')
  // A nested release whose validate/templates did not complete is unproven.
  const abortedNested = [...workerJobs({ published: false }).slice(0, 2),
    { id: 103, run_id: 12, name: 'web-ready', status: 'completed', conclusion: 'success', steps: [] },
    { id: 104, run_id: 12, name: 'release / recheck', status: 'completed', conclusion: 'success', steps: [] },
    { id: 105, run_id: 12, name: 'release / validate', status: 'completed', conclusion: 'skipped', steps: [] }]
  assert.equal(workerReleaseProof(release('worker'), abortedNested).status, 'unproven')
})

test('attestation never reads account credentials or forwards the GitHub token to production', async () => {
  const input = { ...env(), GH_TOKEN: 'private-github-token' }
  for (const key of ['SMOKE_OWNER_EMAIL', 'SMOKE_OWNER_PASSWORD']) Object.defineProperty(input, key, {
    get() { throw Error('credential was read before the workload gate') },
  })
  const calls = []
  const fetchImpl = async (url, init) => {
    const parsed = new URL(url)
    calls.push(parsed.href)
    assert.equal(init.method, 'GET')
    assert.equal(init.redirect, 'error')
    if (parsed.origin === ORIGIN) {
      assert.equal(init.headers.authorization, undefined)
      return Response.json({ build: SHA })
    }
    assert.equal(parsed.origin, 'https://api.github.com')
    assert.equal(init.headers.authorization, 'Bearer private-github-token')
    if (parsed.pathname.endsWith('/e2b-official-runtime.yml/runs')) {
      assert.equal(parsed.searchParams.get('head_sha'), SHA)
      // Include a non-promoted workflow_run first to verify attestation skips it and accepts the real promoted run.
      return Response.json({ workflow_runs: [{ ...release('worker'), id: 13 }, release('worker')] })
    }
    if (parsed.pathname.endsWith('/actions/runs/13/jobs')) return Response.json({ jobs: workerJobs({ runId: 13, published: false, inputsEvaluated: false }) })
    if (parsed.pathname.endsWith('/actions/runs/12/jobs')) return Response.json({ jobs: workerJobs({ runId: 12, published: true }) })
    assert.fail('unexpected attestation URL: ' + parsed.href)
  }
  const attested = await attestDeployment({ env: input, event: event(), fetchImpl, now: () => EPOCH })
  assert.equal(attested.status, 'ready')
  assert.equal(attested.workerReleaseRunId, 12)
  assert.equal(attested.workerReleaseStatus, 'published')
  assert.ok(calls.length >= 6)
  await assert.rejects(attestDeployment({ env: input, event: event(), now: () => EPOCH,
    fetchImpl: async () => Response.json({ build: 'b'.repeat(40) }) }), /build_mismatch/)
  await assert.rejects(attestDeployment({ env: input, event: event(), now: () => EPOCH,
    fetchImpl: async url => new URL(url).origin === ORIGIN ? Response.json({ build: SHA }) : Response.json({ workflow_runs: [] }) }), /worker_release/)
  // A failed-deploy workflow_run cannot satisfy worker_release (never consults reused publications).
  const skippedFetch = jobs => async url => {
    const parsed = new URL(url)
    if (parsed.origin === ORIGIN) return Response.json({ build: SHA })
    if (parsed.pathname.endsWith('/runs')) return Response.json({ workflow_runs: [{ ...release('worker'), id: 13 }] })
    return Response.json({ jobs })
  }
  await assert.rejects(attestDeployment({ env: input, event: event(), now: () => EPOCH,
    fetchImpl: skippedFetch(workerJobs({ runId: 13, published: false, inputsEvaluated: false })),
    workerHash: () => assert.fail('failed-deploy run must not reuse an earlier publication'),
    latestPublished: () => assert.fail('failed-deploy run must not query publication history') }), /worker_release/)
  // A skipped release caused by failed-input retry suppression (latest published workerSha != revision hash) is rejected.
  const WORKER_HASH = 'c'.repeat(40), OTHER_HASH = 'd'.repeat(40), PRIOR_COMMIT = 'b'.repeat(40)
  await assert.rejects(attestDeployment({ env: input, event: event(), now: () => EPOCH,
    fetchImpl: skippedFetch(workerJobs({ runId: 13, published: false, inputsEvaluated: true })),
    workerHash: ({ ref }) => { assert.equal(ref, SHA); return WORKER_HASH },
    latestPublished: async () => ({ runId: 9, runAttempt: 1, sourceCommit: PRIOR_COMMIT, workerSha: OTHER_HASH }) }), /worker_release/)
  await assert.rejects(attestDeployment({ env: input, event: event(), now: () => EPOCH,
    fetchImpl: skippedFetch(workerJobs({ runId: 13, published: false, inputsEvaluated: true })),
    workerHash: () => WORKER_HASH, latestPublished: async () => null }), /worker_release/)
  // A skipped release whose revision hash matches the latest verified published runtime reuses that publication.
  const reusedProof = await attestDeployment({ env: input, event: event(), now: () => EPOCH,
    fetchImpl: skippedFetch(workerJobs({ runId: 13, published: false, inputsEvaluated: true })),
    workerHash: ({ ref }) => { assert.equal(ref, SHA); return WORKER_HASH },
    latestPublished: async ({ token }) => {
      assert.equal(token, 'private-github-token')
      return { runId: 9, runAttempt: 1, sourceCommit: PRIOR_COMMIT, workerSha: WORKER_HASH }
    } })
  assert.equal(reusedProof.status, 'ready')
  assert.equal(reusedProof.workerReleaseRunId, 9)
  assert.equal(reusedProof.workerReleaseSha, SHA)
  assert.equal(reusedProof.workerReleaseStatus, 'reused')
  assert.equal(reusedProof.workerReleaseSourceCommit, PRIOR_COMMIT)
  // A manual workflow_dispatch must prove report.sourceCommit === revision through the attempt-bound release report artifact.
  const dispatchFixture = sourceCommit => {
    const run = dispatchRun({ id: 14, runAttempt: 2, headSha: SHA })
    const zip = releaseZip(releaseReport({ sourceCommit, runId: 14, runAttempt: 2 }))
    const api = 'https://api.github.com/repos/' + REPOSITORY
    const artifact = { id: 414, name: 'e2b-release-evidence-14-2', expired: false, size_in_bytes: zip.length,
      digest: 'sha256:' + createHash('sha256').update(zip).digest('hex'),
      created_at: new Date(EPOCH - 10_000).toISOString(), expires_at: new Date(EPOCH + 3_600_000).toISOString(),
      url: `${api}/actions/artifacts/414`, archive_download_url: `${api}/actions/artifacts/414/zip`,
      workflow_run: { id: 14, repository_id: 1427517699, head_repository_id: 1427517699, head_branch: 'main', head_sha: SHA } }
    const blobUrl = 'https://pipelines.actions.githubusercontent.com/artifact-414.zip'
    return async (url, init) => {
      const parsed = new URL(url)
      if (parsed.origin === ORIGIN) return Response.json({ build: SHA })
      if (parsed.href === blobUrl) {
        assert.equal(init.headers?.authorization, undefined)
        return new Response(zip, { status: 200, headers: { 'content-length': String(zip.length) } })
      }
      if (parsed.pathname === '/repositories/1427517699/actions/artifacts/414/zip') {
        assert.equal(init.redirect, 'manual')
        return new Response(null, { status: 302, headers: { location: blobUrl } })
      }
      if (parsed.pathname.endsWith('/e2b-official-runtime.yml/runs')) return Response.json({ workflow_runs: [run] })
      if (parsed.pathname.endsWith('/actions/runs/14/attempts/2/jobs')) return Response.json({ jobs: workerJobs({ runId: 14, runAttempt: 2, published: true }) })
      if (parsed.pathname.endsWith('/actions/runs/14')) return Response.json(run)
      if (parsed.pathname.endsWith('/actions/runs/14/artifacts')) return Response.json({ total_count: 1, artifacts: [artifact] })
      if (parsed.pathname.endsWith('/actions/artifacts/414')) return Response.json(artifact)
      assert.fail('unexpected dispatch attestation URL: ' + parsed.href)
    }
  }
  await assert.rejects(attestDeployment({ env: input, event: event(), now: () => EPOCH,
    fetchImpl: dispatchFixture('b'.repeat(40)) }), /worker_release/)
  const dispatchedProof = await attestDeployment({ env: input, event: event(), now: () => EPOCH,
    fetchImpl: dispatchFixture(SHA) })
  assert.equal(dispatchedProof.status, 'ready')
  assert.equal(dispatchedProof.workerReleaseRunId, 14)
  assert.equal(dispatchedProof.workerReleaseStatus, 'published')
})

test('decision proof rejects forged identity, substituted models, reconstructed records and ungrounded changes', () => {
  const scope = { projectId: PROJECT, workspaceId: WS, issueId: ISSUE, botId: BOT, ownerId: OWNER, runId: RUN,
    model: 'claude-haiku-5-5', harness: 'claude_code', kind: 'redirect', selectedOptionId: 'revised', predecessorId: id(10), directionToken: DIRECTION }
  const record = {
    id: id(11), projectId: PROJECT, workspaceId: WS, issueId: ISSUE, ownerId: OWNER, runId: RUN, kind: 'redirect',
    recordedBy: { kind: 'agent', id: RUN, userId: OWNER, botId: BOT, runId: RUN, modelId: scope.model,
      harness: scope.harness, identityAssurance: 'run_token' },
    captureMode: 'live', provenance: 'recorded', recordStatus: 'active', title: 'private-title',
    reason: 'private-reason ' + DIRECTION, summary: 'private-summary', selectedOptionId: 'revised',
    predecessorDecisionIds: [id(10)], options: [
      { id: 'baseline', disposition: 'abandoned', reason: 'private-option-reason' }, { id: 'revised', disposition: 'selected' },
    ], sources: [{ sourceRef: id(12), role: 'evidence', locator: { type: 'run', id: RUN } }],
  }
  const proof = decisionProof(record, scope)
  for (const privateText of ['private-title', 'private-reason', 'private-summary', 'private-option-reason', DIRECTION])
    assert.ok(!JSON.stringify(proof).includes(privateText))
  for (const changed of [
    { ownerId: 'another-owner' }, { projectId: id(100) }, { runId: id(101) },
    { recordedBy: { ...record.recordedBy, kind: 'human' } }, { recordedBy: { ...record.recordedBy, id: id(102) } },
    { recordedBy: { ...record.recordedBy, modelId: 'other-model' } },
    { recordedBy: { ...record.recordedBy, identityAssurance: 'authenticated_user' } },
    { captureMode: 'human_marked' }, { captureMode: 'reconstructed', provenance: 'inferred' },
    { recordStatus: 'retracted' }, { sources: [] },
    { sources: [{ sourceRef: id(12), role: 'evidence', locator: { type: 'run', id: id(99) } }] },
    { predecessorDecisionIds: [] }, { selectedOptionId: 'baseline' }, { reason: 'no token', summary: 'no token' },
  ]) assert.throws(() => decisionProof({ ...record, ...changed }, scope))
  const bot = { ...record, runId: null, kind: 'confirm', recordedBy: { ...record.recordedBy, kind: 'bot', id: BOT, runId: null, identityAssurance: 'host_context' },
    sources: [{ sourceRef: id(12), role: 'evidence', locator: { type: 'issue', id: ISSUE } }] }
  assert.equal(decisionProof(bot, { ...scope, actor: 'bot', kind: 'confirm' }).actor, 'bot')
})

test('errors project provider 402 without raw error details', () => {
  assert.deepEqual(publicFailure(new AcceptanceError('provider_refused', 'blocked', {
    providerStatus: 402, providerKind: 'balance', password: 'private-password', serverCode: 'secret-body', raw: 'private-text',
  })), { status: 'blocked', code: 'provider_refused', providerStatus: 402, providerKind: 'balance' })
  assert.deepEqual(publicFailure(new Error('private-password')), { status: 'failed', code: 'acceptance_failed' })
})

const refs = { saveEnvironment: 'project-resources.saveEnvironment', saveProject: 'projects.saveProject', listProjects: 'projects.listProjects', saveIssue: 'issues.saveIssue',
  moveIssueToProject: 'projects.moveIssueToProject', getIssueThread: 'agents.getIssueThread', changeModelOrder: 'model-order.changeModelOrder',
  getBotModelMenu: 'execution-settings.getBotModelMenu', chooseBotModel: 'execution-settings.chooseBotModel',
  syncCoordinatorChat: 'coordinator.syncCoordinatorChat', stopCoordinatorTurn: 'coordinator.stopCoordinatorTurn',
  pollThreads: 'task-runs.pollThreads', listConversations: 'task-runs.listConversations', replyToThread: 'agents.replyToThread', stopThread: 'agents.stopThread' }
const names = Object.keys(refs)
const reads = ['model-order.getModelOrder', 'model-api-keys.getApiKeys', 'bots.listWorkspaceBots']
const PIN = '370cc898-local-prebuilt-1'
const document = (pin = PIN) => '<script type="module" crossorigin src="/mikka/assets/index-aBc123.js?dpl=' + pin + '"></script>'
// The public action list of a Vite web release (apps/frontend/scripts/build.mjs, packages/protocol/src/renderer-actions.mjs).
const manifest = (used = names) => {
  const modules = {}
  for (const name of used) { const [module, exported] = refs[name].split('.'); (modules[module] ??= []).push(exported) }
  return { version: 1, target: 'web', rendererBuild: 'a'.repeat(64), usedActions: used.map(name => refs[name]), modules }
}
const actionList = (path, used) => path.startsWith('/mikka/renderer-manifest.json') ? new Response(null, { status: 404 })
  : path === '/mikka/renderer-actions.json?dpl=' + PIN ? Response.json(manifest(used)) : null
const rpc = result => Response.json({ version: 1, ok: true, result: encode(result) })

test('only published allowlisted UI actions are discovered; RPC results are decoded', async () => {
  const paths = []
  const result = await discoverActions(async path => {
    paths.push(path)
    return actionList(path) ?? new Response(document() + '<script src="https://evil.invalid/secret.js"></script>')
  })
  assert.deepEqual(result, refs)
  assert.ok(paths.every(path => !path.includes('evil.invalid')))
  assert.deepEqual(actionResult({ version: 1, ok: true, result: { project: { id: 'ok' } } }, 'saveProject'), { project: { id: 'ok' } })
  assert.throws(() => actionResult({ version: 1, ok: true, result: {} }, 'deleteWorkspace'), /action_not_allowed/)
  assert.throws(() => actionResult({ version: 1, ok: true, result: { error: 'secret-body' } }, 'saveProject'), /action_refused/)
  assert.throws(() => actionResult({ version: 1, ok: false, error: { code: 'authRequired' } }, 'saveProject'), /action_refused/)
  assert.throws(() => actionResult(null, 'saveProject'), /action_refused/)
})

test('discovery visits real UI routes and reads one release-pinned public action list', async () => {
  const paths = [], diagnostics = {}
  const result = await discoverActions(async path => { paths.push(path); return actionList(path) ?? new Response(document()) }, diagnostics)
  assert.deepEqual(result, refs)
  assert.deepEqual(paths, ['/en', '/en?section=projects', '/en/settings?section=models',
    '/mikka/renderer-manifest.json?dpl=' + PIN, '/mikka/renderer-actions.json?dpl=' + PIN])
  assert.equal(diagnostics.manifestSha256.length, 64)
  delete diagnostics.manifestSha256
  assert.deepEqual(diagnostics, { transport: 'rpc', rpcVersion: 1, required: names, found: names, missing: [],
    pagesRead: 3, pagesFailed: 0, manifestsRead: 1, manifestsFailed: 0, rendererBuild: 'a'.repeat(64), deploymentId: PIN })
})

test('mixed releases, foreign entries and a refused or foreign action list publish no action', async () => {
  for (const pages of [() => document(), path => document(path === '/en' ? 'release-1' : 'release-2'),
    () => '<script type="module" src="https://evil.invalid/mikka/assets/index-aBc123.js"></script>']) {
    const diagnostics = {}, paths = []
    const result = await discoverActions(async path => {
      paths.push(path)
      if (path.includes('renderer-')) return path.includes('manifest') ? new Response(null, { status: 404 })
        : Response.json({ ...manifest(), target: 'desktop' })
      return new Response(pages(path))
    }, diagnostics)
    assert.deepEqual(result, {})
    assert.deepEqual(diagnostics.missing, names)
    assert.ok(!paths.some(path => path.includes('evil.invalid')))
  }
})

test('missing actions are reported as fixed names and counts before any case mutation', async () => {
  const f = fixture()
  const fetchImpl = async (input, init) => {
    const path = new URL(input).pathname
    return path === '/mikka/renderer-actions.json' ? Response.json(manifest(names.filter(name => name !== 'getIssueThread')))
      : f.fetchImpl(input, init)
  }
  const report = await runProjectDecisionsAcceptance({ env: env(), event: event(), attestation: attestation(), fetchImpl, now: f.now, wait: f.wait })
  assert.equal(report.status, 'partial')
  assert.deepEqual(report.actionDiscovery.missing, ['getIssueThread'])
  assert.deepEqual(report.actionDiscovery.found, names.filter(name => name !== 'getIssueThread'))
  assert.equal(report.actionDiscovery.manifestsRead, 1)
  assert.ok(report.cases.every(item => item.status === 'blocked' && item.code === 'action_missing' && item.cleanup.state === 'not_created'))
  assert.ok(f.calls.filter(call => call.method !== 'GET').every(call => ['/api/auth/sign-in/email', '/api/auth/sign-out'].includes(call.path)))
  const serialized = JSON.stringify(report)
  for (const forbidden of ['private-password-sentinel', 'private-cookie-sentinel']) assert.ok(!serialized.includes(forbidden))
})

test('invalid attestation and foreign origins fail before reading or sending account values', async () => {
  const input = env()
  for (const name of ['SMOKE_OWNER_EMAIL', 'SMOKE_OWNER_PASSWORD']) Object.defineProperty(input, name, {
    get() { throw Error('private credential getter should not be reached') },
  })
  let calls = 0
  const fetchImpl = async () => { calls++; throw Error('unexpected') }
  await assert.rejects(runProjectDecisionsAcceptance({ env: input, event: event(), attestation: { ...attestation(), revision: 'b'.repeat(40) }, fetchImpl, now: () => EPOCH }), /attestation_required/)
  await assert.rejects(runProjectDecisionsAcceptance({ env: { ...env(), MIKKA_ACCEPTANCE_BASE_URL: 'https://evil.invalid/mikka' },
    event: event(), attestation: attestation(), fetchImpl, now: () => EPOCH }), /origin_rejected/)
  assert.equal(calls, 0)
})

test('task prompt uses the structured issue and leaves the future live direction unknown', () => {
  const prompt = buildTaskPrompt({ marker: 'fixture', projectId: PROJECT, workspaceId: WS, issueId: ISSUE, item: CASES[1], botRecord: true })
  assert.ok(prompt.includes('dispatch_bot_computer'))
  assert.ok(prompt.includes('existing issue ' + ISSUE))
  assert.ok(prompt.includes('Omit projectId, workspaceId and issueId'))
  assert.ok(!prompt.includes(DIRECTION))
  assert.ok(prompt.includes('Do not create a second issue or task'))
})

test('workflow attests before OIDC and uploads only two explicit sanitized reports', async () => {
  const workflow = await readFile(new URL('../../.github/workflows/project-decisions-acceptance.yml', import.meta.url), 'utf8')
  assert.ok(workflow.indexOf('project-decisions.mjs --attest') < workflow.indexOf('Infisical/secrets-action'))
  assert.ok(!workflow.includes('workflow_run'), 'per-service releases publish no Web deploy run to follow')
  assert.ok(workflow.includes('ref: ' + '$' + '{{ github.sha }}'))
  assert.ok(workflow.includes('secret-path: /'))
  assert.ok(workflow.includes('recursive: false'))
  assert.ok(workflow.includes('project-decisions-report/attestation.json'))
  assert.ok(workflow.includes('project-decisions-report/report.json'))
  assert.ok(!workflow.includes('path: .cache'))
})

function fixture({ active = false, noWorking = false, standalone = false, incompleteCleanup = false, lostModelReceipt = false, providerFailureAtChat = false, invalidRecovery = false, submitStatus = 202, invalidSubmitReceipt = false } = {}) {
  let tick = EPOCH, counter = 100, orderCounter = 500
  const ids = () => id(counter++)
  const sources = CASES.map((item, index) => ({
    id: id(20 + index), model: item.model, harness: item.harness, provider: item.provider, credentialOwnerId: OWNER,
    source: { kind: 'subscription', connectionId: item.provider === 'claude' ? CLAUDE : CODEX },
  }))
  let entries = sources.map(value => ({ ...value }))
  const projects = [], issues = [], bots = [], calls = [], sequence = []
  const order = () => ({ location: 'cloud', cloudReady: true, customized: true, entries, candidates: sources,
    cloudModels: Object.fromEntries(entries.map(entry => [entry.id, 'ready'])) })
  const groups = sources.map(({ provider, model, source }) => ({ kind: 'subscription', provider,
    options: [{ id: source.connectionId, provider, modelId: model, route: { source: 'subscription', connectionId: source.connectionId } }] }))
  const menu = bot => ({ groups, current: bot?.chosen ? { ...groups.find(group => group.provider === bot.item.provider).options[0],
    chosen: true, kind: 'subscription', available: true } : null })
  const botForRun = runId => bots.find(bot => [bot.runId, bot.reviewId].includes(runId))
  const task = bot => ({
    task: { id: bot.taskId, issueId: bot.issueId, userId: OWNER, botId: bot.id, revision: 1, sourceEventId: id(90),
      status: bot.cancelled ? 'cancelled' : bot.steered ? 'completed' : 'running', candidateId: bot.steered ? bot.candidateId : null },
    attempts: [
      { stage: 'execute', runId: bot.runId, status: bot.steered ? 'passed' : 'running' },
      ...(bot.steered ? ['review'].map(stage => ({ stage, runId: bot[stage + 'Id'], status: 'passed',
        candidateId: bot.candidateId, output: { requestEpoch: id(90) } })) : []),
    ], candidates: bot.steered ? [{ id: bot.candidateId, runId: bot.runId }] : [],
  })
  const evidence = (bot, runId) => {
    const resourceId = bot.item.provider === 'claude' ? CLAUDE : CODEX
    return { run: {
      id: runId, botId: bot.id, issueId: bot.issueId, status: bot.steered ? 'succeeded' : bot.stopped ? 'stopped' : 'running',
      model: bot.item.model, harness: bot.item.harness, credentialType: 'subscription',
      subscriptionRoute: bot.item.harness === 'codex' ? 'codex_cli' : 'claude_code_cli',
      executionIdentity: { version: 1, requester: OWNER, executionPrincipal: OWNER, outputOwner: OWNER, botId: bot.id,
        botOwner: OWNER, workspaceId: WS, personalResourcePolicy: 'requester_only',
        billingAccount: { model: { kind: 'subscription', ownerId: OWNER, resourceId }, runtime: { kind: 'e2b', ownerId: OWNER } },
        resourceBindings: [{ kind: 'subscription', id: resourceId, ownerId: OWNER, access: 'owner' }] },
    }, artifacts: bot.steered ? [{ id: bot.artifactId, title: bot.name + '.md', latestVersion: 1,
      url: '/mikka/api/artifacts/' + bot.artifactId + '/versions/1/download' }] : [] }
  }
  const records = bot => {
    if (!bot?.sent || (providerFailureAtChat && bot.item.provider === 'claude')) return []
    const base = { projectId: bot.projectId, workspaceId: WS, issueId: bot.issueId, ownerId: OWNER,
      captureMode: 'live', provenance: 'recorded', recordStatus: 'active', reason: 'private-reason', summary: 'private-summary',
      runId: bot.runId, recordedBy: { kind: 'agent', id: bot.runId, userId: OWNER, botId: bot.id, runId: bot.runId,
        modelId: bot.item.model, harness: bot.item.harness, identityAssurance: 'run_token' },
      sources: [{ sourceRef: bot.sourceRef, role: 'evidence', locator: { type: 'run', id: bot.runId } }] }
    return [
      { ...base, id: bot.chooseId, kind: 'choose', title: bot.name + ' choose', selectedOptionId: 'baseline',
        options: [{ id: 'baseline', disposition: 'selected' }, { id: 'alternative', disposition: 'rejected', reason: 'private-option' }] },
      ...(bot.botRecord ? [{ ...base, id: bot.botDecisionId, kind: 'confirm', title: bot.name + ' bot', runId: null,
        recordedBy: { ...base.recordedBy, kind: 'bot', id: bot.id, runId: null, identityAssurance: 'host_context' },
        sources: [{ sourceRef: bot.sourceRef, role: 'evidence', locator: { type: 'issue', id: bot.issueId } }] }] : []),
      ...(bot.steered ? [{ ...base, id: bot.redirectId, kind: 'redirect', title: bot.name + ' redirect',
        selectedOptionId: 'revised', reason: 'private-direction ' + bot.token, predecessorDecisionIds: [bot.chooseId],
        options: [{ id: 'baseline', disposition: 'abandoned', reason: 'private-option' }, { id: 'revised', disposition: 'selected' }] }] : []),
    ]
  }
  async function fetchImpl(input, init) {
    const url = new URL(input), path = url.pathname.replace(/^\/mikka/, ''), method = init.method ?? 'GET'
    const body = init.body ? JSON.parse(init.body) : undefined
    calls.push({ path, method, action: body?.action })
    assert.equal(url.origin, ORIGIN)
    assert.equal(init.redirect, 'error')
    assert.equal(init.headers.authorization, undefined)
    if (path === '/api/version') return Response.json({ build: SHA })
    if (path === '/api/auth/sign-in/email') return Response.json({}, { headers: { 'set-cookie': 'session=private-cookie-sentinel; HttpOnly' } })
    assert.equal(init.headers.cookie, 'session=private-cookie-sentinel')
    if (path === '/api/auth/get-session') return Response.json({ user: { id: OWNER, email: env().SMOKE_OWNER_EMAIL } })
    if (path === '/api/auth/sign-out') return Response.json({ success: true })
    if (path === '/renderer-manifest.json') return new Response(null, { status: 404 })
    if (path === '/renderer-actions.json') return Response.json(manifest())
    if ((path === '/en' || path === '/en/settings') && method === 'GET') return new Response(document())
    if (path === '/api/rpc' && method === 'POST') {
      assert.equal(init.headers['x-mikka-rpc'], '1')
      assert.equal(body.version, 1)
      const name = names.find(name => refs[name] === body.action), args = decode(body.args)
      if (reads.includes(body.action)) {
        assert.deepEqual(args, [WS])
        if (body.action === 'model-order.getModelOrder') return rpc(order())
        if (body.action === 'model-api-keys.getApiKeys') return rpc({ quotaRecovery: invalidRecovery ? 'unknown' : 'owner_choice' })
        return rpc({ bots: [{ status: 'idle', runningThreads: 0 }] })
      }
      assert.ok(active || ['getBotModelMenu', 'pollThreads'].includes(name), 'preflight must not mutate')
      const value = args[0]
      if (name === 'pollThreads') {
        assert.deepEqual(args, [])
        const version = 'a'.repeat(32)
        const items = standalone === true || (standalone === 'restore' && bots.some(bot => bot.sent)) ? [{ id: id(999), botId: null, status: 'paused' }] : []
        return rpc({ items, positions: items.map(({ id }) => ({ id, version })), version,
          live: { ownerId: OWNER, workspaceId: WS } })
      }
      if (name === 'listProjects') return rpc(projects)
      if (name === 'saveEnvironment') return rpc({ id: id(910) })
      if (name === 'saveProject') {
        const project = { ...value, id: ids(), userId: OWNER, issueIds: [], revision: 1 }; projects.push(project); return rpc({ project })
      }
      if (name === 'saveIssue') {
        const issue = { ...value, id: ids(), userId: OWNER, scope: 'personal', linearTargetVerified: false, revision: 1 }
        issues.push(issue); return rpc({ issue })
      }
      if (name === 'moveIssueToProject') {
        const project = projects.find(project => project.id === value.projectId)
        const issue = issues.find(issue => issue.id === value.issueId)
        assert.ok(project && issue)
        assert.equal(value.workspaceId, WS)
        assert.equal(value.revision, issue.revision)
        Object.assign(project, { issueIds: [issue.id], revision: project.revision + 1 })
        Object.assign(issue, { projectId: project.id, revision: issue.revision + 1 })
        return rpc({ issue })
      }
      if (name === 'getBotModelMenu' || name === 'chooseBotModel') {
        const bot = bots.find(bot => bot.id === value)
        if (name === 'chooseBotModel') bot.chosen = true
        else assert.equal(args[1], WS)
        return rpc(menu(bot))
      }
      if (name === 'stopCoordinatorTurn') return rpc({ stopped: true })
      if (name === 'syncCoordinatorChat') {
        const bot = bots.find(bot => bot.id === value)
        const failed = providerFailureAtChat && bot?.sent && bot.item.provider === 'claude'
        return rpc({ chat: { botId: value, working: false, error: failed ? 'private-provider-error-sentinel' : null,
          items: failed ? [{ from: 'person', text: 'private-user-message-sentinel' }] : [] } })
      }
      if (name === 'listConversations') {
        if (incompleteCleanup === 'directory') return rpc({ items: [], cursor: 'more' })
        const bot = bots.find(bot => bot.id === value.botId)
        assert.equal(value.archived, 'any')
        const visible = bot.sent && !(providerFailureAtChat && bot.item.provider === 'claude')
        return rpc({ items: visible ? [{ kind: 'run', botId: bot.id, id: bot.runId, threadId: bot.threadId, issueId: bot.issueId }] : [], cursor: null })
      }
      if (name === 'getIssueThread') {
        const bot = botForRun(args[1])
        sequence.push('working:' + bot.item.id)
        const working = !(noWorking && bot.item.id === 'official_claude') && !bot.steered && !bot.stopped
        assert.equal(args[0], bot.issueId)
        return rpc({ thread: { issueId: bot.issueId, threadId: bot.threadId, ownedByCurrentUser: true,
          rootRunId: bot.runId, latestRunId: args[1], status: working ? 'running' : 'succeeded' }, chunks: [] })
      }
      if (name === 'replyToThread') {
        const bot = bots.find(row => row.threadId === value.threadId)
        assert.ok(bot, 'steer a persisted thread, never a run ID')
        assert.ok(sequence.includes('working:' + bot.item.id), 'steering requires a prior working observation')
        assert.equal(value.expectedOwnerId, OWNER)
        assert.equal(value.expectedWorkspaceId, WS)
        bot.token = /Direction token ([a-f0-9-]{36})/.exec(value.text)?.[1]
        assert.ok(bot.token)
        assert.equal(value.requestId, bot.token)
        bot.steered = true; sequence.push('steered:' + bot.item.id)
        return rpc({ sent: true, continued: false, runId: bot.runId })
      }
      if (name === 'stopThread') {
        const bot = botForRun(value.expectedLatestRunId)
        assert.equal(value.threadId, bot.threadId)
        assert.notEqual(value.threadId, value.expectedLatestRunId)
        bot.stopped = true
        return rpc({ stoppedRunIds: [value.expectedLatestRunId] })
      }
      if (name === 'changeModelOrder') {
        if (value.kind === 'remove') entries = entries.filter(entry => entry.id !== value.id)
        if (value.kind === 'add') entries.push(...value.entries.map(entry => ({ ...entry, id: id(orderCounter++), credentialOwnerId: OWNER })))
        if (value.kind === 'reorder') entries = value.ids.map(key => entries.find(entry => entry.id === key))
        if (lostModelReceipt) throw new Error('response lost after commit')
        return rpc(order())
      }
    }
    if (path === '/api/subscriptions') return Response.json({ connections: [
      { id: CLAUDE, provider: 'claude', state: 'connected', paused: false },
      { id: CODEX, provider: 'codex', state: 'connected', paused: false },
    ] })
    if (path === '/api/bots' && method === 'GET') return Response.json([{ id: BOT, name: 'Smoke Bot', ownerId: OWNER, workspaceId: WS }, ...bots])
    if (path === '/api/bots' && method === 'POST') {
      assert.equal(body.environmentId, id(910))
      const item = CASES.find(item => body.name.endsWith(item.id)), issue = issues.at(-1), project = projects.at(-1)
      const bot = { ...body, id: ids(), ownerId: OWNER, workspaceId: WS, item, issueId: issue.id, projectId: project.id,
        taskId: ids(), runId: ids(), threadId: ids(), reviewId: ids(), candidateId: ids(), artifactId: ids(),
        chooseId: ids(), redirectId: ids(), sourceRef: ids(), botDecisionId: ids() }
      bots.push(bot); return Response.json(bot)
    }
    if (path === '/api/agents/eve/v1/session' && method === 'POST') {
      const bot = bots.find(bot => bot.id === url.searchParams.get('botId'))
      assert.deepEqual(body.clientContext, { expectedOwnerId: OWNER, expectedWorkspaceId: WS })
      assert.match(new Headers(init.headers).get('x-mikka-submission-id'), /^[a-f0-9-]{36}$/)
      bot.sent = true; bot.botRecord = body.message.includes('"title":"' + bot.name + ' bot"')
      sequence.push('sent:' + bot.item.id)
      return Response.json(invalidSubmitReceipt ? { queued: true } : { ok: true, sessionId: 'wrun_project', deliveryId: 'delivery_fixture' }, { status: submitStatus })
    }
    if (path === '/api/factory/tasks') {
      const bot = bots.find(bot => bot.issueId === url.searchParams.get('issueId'))
      return Response.json({ issueId: url.searchParams.get('issueId'), tasks: bot?.sent && !(providerFailureAtChat && bot.item.provider === 'claude') ? [{ id: bot.taskId }] : [] })
    }
    if (/^\/api\/factory\/tasks\/[^/]+$/.test(path)) {
      const bot = bots.find(bot => bot.taskId === path.split('/').at(-1))
      if (method === 'POST' && incompleteCleanup !== 'task') bot.cancelled = true
      return Response.json(task(bot))
    }
    if (path.startsWith('/api/projects/')) {
      const projectId = path.split('/')[3], bot = bots.find(bot => bot.projectId === projectId)
      return Response.json({ projectId, workspaceId: WS, decisions: records(bot) })
    }
    if (/^\/api\/runs\/[^/]+\/evidence$/.test(path)) {
      const runId = path.split('/')[3], bot = botForRun(runId)
      return Response.json(evidence(bot, runId))
    }
    if (path.startsWith('/api/artifacts/')) {
      const bot = bots.find(bot => bot.artifactId === path.split('/')[3])
      return new Response('project-decisions:' + bot.name + '\nroute=revised\n' + bot.token + '\n')
    }
    throw Error('unexpected synthetic request')
  }
  return { calls, sequence, projects, bots, fetchImpl, now: () => tick, wait: async ms => { tick += ms } }
}

test('preflight checks both subscriptions and signs out without paid cases', async () => {
  const f = fixture()
  const report = await runProjectDecisionsAcceptance({ env: env(), event: event(), attestation: attestation(), ...f })
  assert.deepEqual(report.cases.map(item => [item.case, item.status]), [['official_claude', 'ready'], ['official_codex', 'ready']])
  assert.equal(report.status, 'ready')
  assert.equal(report.sessionClosed, true)
  assert.equal(f.projects.length, 0)
  assert.ok(f.calls.every(call => call.method === 'GET' || (call.path === '/api/rpc' && [...reads, refs.getBotModelMenu, refs.pollThreads].includes(call.action)) || ['/api/auth/sign-in/email', '/api/auth/sign-out'].includes(call.path)))
  for (const secret of ['private-password-sentinel', 'private-cookie-sentinel', env().SMOKE_OWNER_EMAIL])
    assert.ok(!JSON.stringify(report).includes(secret))
})

test('a paused standalone owner run blocks fixture creation and model changes even with idle Bots', async () => {
  const f = fixture({ active: true, standalone: true })
  const report = await runProjectDecisionsAcceptance({ env: env('active'), event: event('active'), attestation: attestation('active'), ...f })
  assert.equal(report.cases[0].code, 'workspace_busy')
  assert.equal(f.projects.length, 0)
  assert.equal(f.calls.some(call => call.action === refs.changeModelOrder), false)
})

test('an incomplete directory or a Factory task between attempts blocks restoration and later cases', async () => {
  for (const incompleteCleanup of ['directory', 'task']) {
    const f = fixture({ active: true, noWorking: true, incompleteCleanup })
    const report = await runProjectDecisionsAcceptance({ env: env('active'), event: event('active'), attestation: attestation('active'),
      ...f, newId: () => DIRECTION })
    const failed = report.cases[0]
    assert.equal(failed.code, 'cleanup_incomplete')
    assert.equal(failed.cleanup.state, 'incomplete')
    assert.equal(failed.cleanup.orderRestored, false)
    assert.equal(f.bots.length, 1)
    const afterSend = f.calls.slice(f.calls.findIndex(call => call.path === '/api/agents/eve/v1/session'))
    assert.equal(afterSend.some(call => call.action === refs.changeModelOrder), false)
  }
})

test('a lost first model-order receipt cannot claim restoration or authorize a second change', async () => {
  const f = fixture({ active: true, lostModelReceipt: true })
  const report = await runProjectDecisionsAcceptance({ env: env('active'), event: event('active'), attestation: attestation('active'),
    ...f, newId: () => DIRECTION })
  const failed = report.cases[0]
  assert.equal(failed.code, 'order_restore_conflict')
  assert.equal(failed.cleanup.orderRestored, false)
  assert.equal(f.calls.filter(call => call.action === refs.changeModelOrder).length, 1)
  assert.equal(f.bots.length, 1)
})

test('independent work arriving during a case also blocks model restoration', async () => {
  const f = fixture({ active: true, standalone: 'restore' })
  const report = await runProjectDecisionsAcceptance({ env: env('active'), event: event('active'), attestation: attestation('active'),
    ...f, newId: () => DIRECTION })
  const failed = report.cases[0]
  assert.equal(failed.cleanup.state, 'stopped_evidence_retained')
  assert.equal(failed.cleanup.failure.code, 'workspace_busy')
  assert.equal(failed.cleanup.orderRestored, false)
  assert.equal(f.bots.length, 1)
})

test('active subscriptions need working-time steering, same-run decisions, one Bot record and verified artifacts', async () => {
  const f = fixture({ active: true })
  const report = await runProjectDecisionsAcceptance({ env: env('active'), event: event('active'), attestation: attestation('active'),
    ...f, newId: () => DIRECTION })
  assert.deepEqual(report.cases.map(item => [item.status, item.code]), [['pass', undefined], ['pass', undefined]])
  assert.equal(report.status, 'pass')
  assert.equal(report.botRecord.actor, 'bot')
  assert.equal(f.bots.filter(bot => bot.botRecord).length, 1)
  for (const result of report.cases) {
    assert.equal(result.midRun.observedWorking, true)
    assert.deepEqual(result.decisions.map(decision => decision.kind), ['choose', 'redirect'])
    assert.equal(result.decisions[1].source.id, result.runId)
    assert.equal(result.checks.length, 1)
    assert.equal(result.cleanup.state, 'stopped_evidence_retained')
    assert.equal(result.cleanup.orderRestored, true)
  }
  for (const text of ['private-reason', 'private-summary', 'private-option', 'private-direction', DIRECTION, env().SMOKE_OWNER_PASSWORD])
    assert.ok(!JSON.stringify(report).includes(text))
  assert.equal(report.sessionClosed, true)
})



for (const [missing, status, code] of [
  ['redirect', 'blocked', 'task_timeout'], ['choose', 'failed', 'decision_direction'], ['confirm', 'blocked', 'bot_decision_missing'],
]) test(`losing the ${missing} record before verification finishes cannot pass or leave a partial decision receipt`, async () => {
  const f = fixture({ active: true })
  let redirectReads = 0
  const fetchImpl = async (url, init) => {
    const response = await f.fetchImpl(url, init), bot = f.bots[0]
    if (!bot?.steered) return response
    if (!redirectReads && url.pathname.endsWith('/tasks/' + bot.taskId)) {
      const state = await response.json()
      state.attempts.find(attempt => attempt.stage === 'review').status = 'running'
      return Response.json(state)
    }
    if (!url.pathname.endsWith('/' + bot.projectId + '/decisions')) return response
    const snapshot = await response.json()
    if (snapshot.decisions.some(row => row.kind === 'redirect') && ++redirectReads > 1) {
      snapshot.decisions = snapshot.decisions.filter(row => row.kind !== missing)
      await f.wait(600000)
    }
    return Response.json(snapshot)
  }
  const report = await runProjectDecisionsAcceptance({ env: env('active'), event: event('active'), attestation: attestation('active'),
    ...f, fetchImpl, newId: () => DIRECTION })
  assert.equal(redirectReads, 2)
  assert.equal(report.cases[0].status, status)
  assert.equal(report.cases[0].code, code)
  assert.equal(report.cases[0].decisions, undefined)
  assert.equal(report.cases[1].status, 'pass')
})

test('a promotion after the version check cannot move fixture reads or writes to another release', async () => {
  // Two releases of the same commit publish the same action names (a rerun gets
  // a new deployment id). The public gateway (cloudflare/web/gateway.mjs) sends
  // an API call to its x-deployment-id, else to the current release; the
  // version check always reads the current release.
  const OLD = PIN, NEW = 'b0b0b0b0-2-1', f = fixture({ active: true })
  let current = OLD, listed = false, promotedAt = -1
  const traffic = []
  const fetchImpl = async (input, init) => {
    const url = new URL(input), path = url.pathname, method = init.method ?? 'GET'
    const header = init.headers['x-deployment-id'], version = path === '/mikka/api/version'
    const routed = path.startsWith('/mikka/api/') || /\.[^/]+$/.test(path)
    const release = version || !routed ? current : header ?? url.searchParams.get('dpl') ?? current
    traffic.push({ path, method, header, release })
    if (path === '/mikka/renderer-actions.json') listed = true
    const response = await f.fetchImpl(input, init)
    // The promotion lands right after a version check that the old release passed.
    if (version && listed && current === OLD) { current = NEW; promotedAt = traffic.length }
    return response
  }
  const report = await runProjectDecisionsAcceptance({ env: env('active'), event: event('active'), attestation: attestation('active'),
    ...f, fetchImpl, newId: () => DIRECTION })
  assert.deepEqual(report.cases.map(item => [item.status, item.code]), [['pass', undefined], ['pass', undefined]])
  assert.equal(report.actionDiscovery.deploymentId, OLD)
  assert.ok(promotedAt > 0, 'the current release changed during the run')
  const scoped = call => call.path.startsWith('/mikka/api/') && call.path !== '/mikka/api/version' && !call.path.startsWith('/mikka/api/auth/')
  const after = traffic.slice(promotedAt).filter(scoped), writes = after.filter(call => call.method !== 'GET')
  assert.ok(writes.some(call => call.path === '/mikka/api/rpc') && writes.some(call => call.path === '/mikka/api/bots'))
  assert.deepEqual([...new Set(after.map(call => call.release))], [OLD], 'every later read and write stays on the discovered release')
  assert.deepEqual([...new Set(after.map(call => call.header))], [OLD])
  // The version check stays unpinned, so a later build change is still seen.
  assert.ok(traffic.filter(call => call.path === '/mikka/api/version').every(call => call.header === undefined))
  assert.ok(traffic.filter(call => call.path.startsWith('/mikka/api/auth/')).every(call => call.header === undefined))
})

test('an API binding updated in place after the first version check stops the run before any fixture write', async () => {
  // The Web release and its build stay the same; only the bound API's source
  // (apiBuild in cloudflare/web/version.mjs) changes once discovery is done.
  const f = fixture({ active: true }), traffic = []
  let listed = false, changedAt = -1
  const fetchImpl = async (input, init) => {
    const url = new URL(input), path = url.pathname
    traffic.push({ path, method: init.method ?? 'GET' })
    if (path === '/mikka/renderer-actions.json') listed = true
    if (path === '/mikka/api/version') {
      if (listed && changedAt < 0) changedAt = traffic.length - 1
      return Response.json({ build: SHA, apiBuild: changedAt >= 0 ? 'd'.repeat(40) : 'c'.repeat(40) })
    }
    return f.fetchImpl(input, init)
  }
  const report = await runProjectDecisionsAcceptance({ env: env('active'), event: event('active'), attestation: attestation('active'),
    ...f, fetchImpl, newId: () => DIRECTION })
  assert.ok(changedAt > 0)
  assert.ok(report.cases.every(item => item.status === 'blocked' && item.code === 'build_mismatch'), JSON.stringify(report.cases))
  assert.deepEqual(traffic.slice(changedAt).filter(call => call.method !== 'GET' && !call.path.startsWith('/mikka/api/auth/')), [])
  assert.equal(report.sessionClosed, true)
})

test('the release guard fixes build and apiBuild at the first check', () => {
  const same = releaseVersionGuard(SHA)
  assert.equal(same({ build: SHA, apiBuild: 'c'.repeat(40) }), true)
  assert.equal(same({ build: SHA, apiBuild: 'c'.repeat(40) }), true)
  assert.equal(same({ build: SHA, apiBuild: 'd'.repeat(40) }), false, 'only the API source changed')
  assert.equal(same({ build: SHA }), false, 'the API source disappeared')
  assert.equal(same({ build: 'b'.repeat(40), apiBuild: 'c'.repeat(40) }), false)
  const local = releaseVersionGuard(SHA)
  assert.equal(local({ build: SHA }), true, 'a runtime without a separate API binding reports no apiBuild')
  assert.equal(local({ build: SHA, apiBuild: 'c'.repeat(40) }), false)
})

test('chat reader accepts only its normal route and shape while preserving live control state', async () => {
  const view = { botId: BOT, items: [{ from: 'coordinator', text: 'private-chat-body' }], working: false, error: 'private-chat-error',
    streamRunId: 'wrun_live_workflow' }
  const action = async (name, args) => {
    assert.equal(name, 'syncCoordinatorChat')
    assert.deepEqual(args, [BOT])
    return { chat: view }
  }
  assert.deepEqual(await readChatState(action, BOT), { working: false, streamRunId: 'wrun_live_workflow', failed: true })
  assert.deepEqual(await readChatState(async () => ({ chat: { ...view, working: true } }), BOT),
    { working: true, streamRunId: 'wrun_live_workflow', failed: false })
  await assert.rejects(readChatState(async () => { throw Error('must not request another path') }, '../other'), /bot_scope/)
  for (const status of [401, 403, 500])
    await assert.rejects(readChatState(async () => { throw new AcceptanceError('action_refused', 'blocked', { httpStatus: status }) }, BOT),
      error => error.message === 'action_refused' && publicFailure(error).httpStatus === status)
  for (const value of [{ error: 'private-envelope' }, { ...view, botId: id(120) }, { ...view, items: null }, { ...view, working: 'false' },
    { ...view, error: {} }, { ...view, streamRunId: 123 }, { ...view, items: [{ from: 'unknown' }] }])
    await assert.rejects(readChatState(async () => ({ chat: value }), BOT), /response_invalid/)
  for (const [items, failed] of [
    [[], false], [[{ from: 'person' }], true], [[{ from: 'person' }, { from: 'event' }], true],
    [[{ from: 'person', native: true }], false], [[{ from: 'person', pending: true }], false],
    [[{ from: 'person' }, { from: 'coordinator' }], false],
  ]) assert.equal((await readChatState(async () => ({ chat: { ...view, items, error: null } }), BOT)).failed, failed)
})


test('the driver requires the owner-choice capability before model selection or dispatch', async () => {
  const f = fixture({ active: true, invalidRecovery: true })
  const report = await runProjectDecisionsAcceptance({ env: env('active'), event: event('active'), attestation: attestation('active'), ...f })
  assert.deepEqual(report.cases.map(item => item.code), ['quota_recovery_unverified'])
  assert.equal(f.calls.filter(call => call.action === 'model-api-keys.getApiKeys').length, 1)
  assert.equal(report.sessionClosed, true)
  assert.equal(f.bots.length, 0)
  assert.equal(f.calls.some(call => call.action === refs.changeModelOrder || call.action === refs.chooseBotModel), false)
})

test('a provider error in the first subscription cannot block cleanup or the second subscription', async () => {
  const f = fixture({ active: true, providerFailureAtChat: true })
  const report = await runProjectDecisionsAcceptance({ env: env('active'), event: event('active'), attestation: attestation('active'),
    ...f, newId: () => DIRECTION })
  assert.deepEqual(report.cases.map(item => [item.status, item.code]), [['blocked', 'provider_refused'], ['pass', undefined]])
  assert.equal(report.cases[0].providerStatus, undefined, 'a chat failure cannot prove an upstream HTTP status')
  assert.equal(report.cases[0].cleanup.state, 'stopped_evidence_retained')
  assert.equal(report.cases[0].cleanup.orderRestored, true)
  assert.equal(report.cases[0].cleanup.failure, undefined)
  assert.deepEqual(f.sequence.filter(item => item.startsWith('sent:')), ['sent:official_claude', 'sent:official_codex'])
  assert.equal(report.sessionClosed, true)
  for (const forbidden of ['private-provider-error-sentinel', 'private-user-message-sentinel'])
    assert.ok(!JSON.stringify(report).includes(forbidden))
})

test('an ended thread cannot pass as mid-run steering and does not stop the other subscription', async () => {
  const f = fixture({ active: true, noWorking: true })
  const report = await runProjectDecisionsAcceptance({ env: env('active'), event: event('active'), attestation: attestation('active'),
    ...f, newId: () => DIRECTION })
  assert.equal(report.cases[0].code, 'mid_run_window_missed')
  assert.equal(report.cases[0].status, 'blocked')
  assert.equal(f.bots.find(bot => bot.item.id === 'official_claude').stopped, true)
  assert.equal(report.cases[0].cleanup.orderRestored, true)
  assert.ok(!f.sequence.includes('steered:official_claude'))
  assert.equal(report.cases[1].status, 'pass')
})

test('artifact download enforces a small byte bound before retaining arbitrary model output', async () => {
  assert.equal((await smallArtifactBytes(new Response('ok'))).toString(), 'ok')
  await assert.rejects(smallArtifactBytes(new Response('x'.repeat(4097))), /artifact_content/)
})

test('native message admission requires HTTP 202 and its actual receipt', async () => {
  for (const options of [{ submitStatus: 200 }, { invalidSubmitReceipt: true }]) {
    const f = fixture({ active: true, ...options })
    const report = await runProjectDecisionsAcceptance({ env: env('active'), event: event('active'), attestation: attestation('active'), ...f })
    assert.equal(report.cases.every(row => row.status === 'blocked'), true)
    assert.equal(report.cases.every(row => row.code === (options.submitStatus ? 'http_refused' : 'response_invalid')), true)
    assert.equal(report.sessionClosed, true)
  }
})

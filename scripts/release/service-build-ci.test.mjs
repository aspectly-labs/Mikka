import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { cachedService, checkedServiceCache, selectServicePublications, stageContext, trustedBuildSource, writeServiceReceipt } from './service-build-ci.mjs'
import { registryImage, serviceDigest, serviceNames } from './service-builds.mjs'
import { OVERLAY_APPLICATION, uiOverlay } from '../../lib/ui-overlay.mjs'

const revision = 'a'.repeat(40), merge = 'b'.repeat(40)

function workerRuntime(receipt) {
  return { version: 1, service: 'litellm', sourceCommit: receipt.sourceCommit,
    workerArtifact: { name: 'worker', ...receipt.artifacts.worker },
    compatibilityDate: '2026-11-01', compatibilityFlags: ['nodejs_compat'] }
}

async function builtReceiptFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'mikka-built-receipt-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = 'workers/litellm.mjs'
  const bytes = Buffer.from('export default { fetch() { return new Response("fixture"); } }\n')
  await mkdir(join(directory, 'workers'))
  await writeFile(join(directory, path), bytes)
  const digest = 'sha256:' + createHash('sha256').update(bytes).digest('hex')
  const receipt = { service: 'litellm', kind: 'container', contextDigest: 'sha256:' + 'c'.repeat(64),
    sourceCommit: revision, overlayCommit: null, release: revision.slice(0, 12) + '-101-1',
    artifacts: { worker: { path, digest } }, reused: false,
    build: { runId: '101', runAttempt: '1', workflow: 'cloudflare-api-image.yml' },
    localTag: 'mikka-litellm:fixture', repository: 'mikka-litellm', localImageId: 'sha256:' + 'd'.repeat(64) }
  return { directory, receipt, config: { compatibility_date: '2026-11-01',
    compatibility_flags: ['nodejs_compat', 'enable_request_signal'] } }
}

test('the actual new-build receipt writer binds its bundle config and Worker bytes before publication', async t => {
  const f = await builtReceiptFixture(t), original = structuredClone({ receipt: f.receipt, config: f.config })
  await writeServiceReceipt(f.directory, f.receipt, f.config)
  const written = JSON.parse(await readFile(join(f.directory, 'service-receipt.json'), 'utf8'))
  assert.deepEqual(written, { ...f.receipt, workerRuntime: {
    version: 1, service: 'litellm', sourceCommit: revision,
    workerArtifact: { name: 'worker', path: 'workers/litellm.mjs', digest: f.receipt.artifacts.worker.digest },
    compatibilityDate: '2026-11-01', compatibilityFlags: ['enable_request_signal', 'nodejs_compat'],
  } })
  assert.deepEqual({ receipt: f.receipt, config: f.config }, original)
  assert.equal(Object.hasOwn(written, 'digest'), false, 'the final image digest is recorded only after publication')

  // Feed the real written bytes to the original collector; only remote publication provenance is a fixture.
  const imageDigest = 'sha256:' + 'e'.repeat(64)
  const published = { ...written, imageDigest, image: 'registry.cloudflare.com/' + 'f'.repeat(32) + '/mikka-litellm@' + imageDigest }
  delete published.localTag; delete published.repository
  const job = { name: 'service-build (litellm)', run_id: 101, run_attempt: 1, head_sha: revision,
    status: 'completed', conclusion: 'success', steps: ['Build and verify service', 'Publish immutable service image',
      'Upload service artifact', 'Upload service cache receipt'].map(name => ({ name, conclusion: 'success' })) }
  const artifact = { id: 201, name: 'service-litellm-101-1', expired: false,
    workflow_run: { id: 101, head_sha: revision, head_branch: 'main', repository_id: 1427517699, head_repository_id: 1427517699 } }
  const cached = Object.fromEntries(serviceNames.filter(name => name !== 'litellm').map(name => [name, { retained: true }]))
  const [selected] = selectServicePublications({ sourceCommit: revision,
    services: { litellm: { contextDigest: written.contextDigest } } }, cached, [published], [artifact], [job],
  { runId: '101', runAttempt: '1' })
  assert.deepEqual(selected.receipt.workerRuntime, written.workerRuntime)
  assert.equal(selected.receipt.sourceCommit, revision)
  assert.equal(selected.receipt.build.artifactId, '201')
  const legacy = { ...selected.receipt }; delete legacy.workerRuntime
  assert.notEqual(selected.receipt.digest, serviceDigest(legacy))
})

test('a new receipt records an explicit empty flags array when its bundle config omits flags', async t => {
  const f = await builtReceiptFixture(t)
  await writeServiceReceipt(f.directory, f.receipt, { compatibility_date: '2028-02-29' })
  const written = JSON.parse(await readFile(join(f.directory, 'service-receipt.json'), 'utf8'))
  assert.equal(written.workerRuntime.compatibilityDate, '2028-02-29')
  assert.deepEqual(written.workerRuntime.compatibilityFlags, [])
})

test('invalid or reused LiteLLM inputs refuse before a new receipt is written', async t => {
  const f = await builtReceiptFixture(t)
  const cases = [
    ['missing bundle config', value => { value.config = undefined }],
    ['duplicate flags are not silently removed', value => { value.config.compatibility_flags = ['nodejs_compat', 'nodejs_compat'] }],
    ['non-array flags', value => { value.config.compatibility_flags = 'nodejs_compat' }],
    ['invalid date', value => { value.config.compatibility_date = '2026-02-30' }],
    ['wrong Worker path', value => { value.receipt.artifacts.worker.path = 'workers/other.mjs' }],
    ['changed Worker bytes', value => { value.receipt.artifacts.worker.digest = 'sha256:' + '0'.repeat(64) }],
    ['reused receipt is not upgraded', value => { value.receipt.reused = true }],
  ]
  for (const [name, change] of cases) await t.test(name, async () => {
    const value = structuredClone({ receipt: f.receipt, config: f.config }); change(value)
    await assert.rejects(writeServiceReceipt(f.directory, value.receipt, value.config))
    await assert.rejects(readFile(join(f.directory, 'service-receipt.json')), { code: 'ENOENT' })
  })
})

test('other service builds keep the original receipt bytes without runtime declarations', async t => {
  const f = await builtReceiptFixture(t)
  for (const service of serviceNames.filter(name => name !== 'litellm')) {
    const receipt = { ...f.receipt, service }
    await writeServiceReceipt(f.directory, receipt)
    assert.equal(await readFile(join(f.directory, 'service-receipt.json'), 'utf8'), JSON.stringify(receipt) + '\n')
  }
})

async function selectionFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'mikka-build-selection-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const operations = join(directory, '.operations-input')
  const releases = join(operations, 'docs/operations/releases')
  await mkdir(releases, { recursive: true })
  const staging = join(releases, 'hosted-api-staging.json')
  const input = join(releases, 'deploy-build-inputs.json')
  const stagingBytes = JSON.stringify({ source: revision, overlaySource: revision }) + '\n'
  await writeFile(staging, stagingBytes)
  await writeFile(input, JSON.stringify({ version: 1, overlaySource: merge }) + '\n')
  const git = args => execFileSync('git', args, { cwd: operations, encoding: 'utf8', stdio: 'pipe' })
  git(['init', '--quiet']); git(['add', '.'])
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'approved build input'])
  // Execute the production step itself; this source-only workflow has no package install.
  const workflow = await readFile(new URL('../../.github/workflows/cloudflare-api-image.yml', import.meta.url), 'utf8')
  const selections = workflow.split('\n        id: selection\n')
  assert.equal(selections.length, 2)
  const step = selections[1].split('\n      - ')[0]
  const run = step.split('        run: |\n')[1]?.replace(/^ {10}/gm, '')
  assert.ok(run)
  const output = join(directory, 'output')
  const select = async () => {
    await writeFile(output, '')
    const result = spawnSync('bash', ['-e', '-c', run], {
      cwd: directory, encoding: 'utf8', env: { PATH: process.env.PATH, GITHUB_OUTPUT: output },
    })
    assert.ifError(result.error)
    return { ...result, output: await readFile(output, 'utf8') }
  }
  return { directory, input, staging, stagingBytes, select }
}

test('automatic builds select an independent compatible UI pin while preserving the serving staging request', async t => {
  const { directory, staging, stagingBytes, select } = await selectionFixture(t)
  // The older pin predates the client application in core/renderer/ (lib/ui-overlay.mjs OVERLAY_APPLICATION).
  const requiredAdditions = new Set([OVERLAY_APPLICATION.entry])
  for (const pin of [revision, merge]) {
    for (const path of Object.values(OVERLAY_APPLICATION)) {
      if (pin === revision && requiredAdditions.has(path)) continue
      await mkdir(dirname(join(directory, pin, path)), { recursive: true })
      await writeFile(join(directory, pin, path), '')
    }
  }
  // A pinned official build must still reject the old application inventory.
  assert.throws(() => uiOverlay(directory, { MIKKA_UI_OVERLAY_DIR: revision, MIKKA_UI_OVERLAY_SHA: revision }),
    { message: `UI_OVERLAY_APPLICATION_REQUIRED: ${OVERLAY_APPLICATION.entry}` })
  const result = await select()
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, '')
  const selected = /^overlay=([a-f0-9]{40})\n$/.exec(result.output)?.[1]
  assert.ok(selected)
  assert.doesNotThrow(() => uiOverlay(directory, { MIKKA_UI_OVERLAY_DIR: selected, MIKKA_UI_OVERLAY_SHA: selected }))
  assert.equal(selected, merge)
  assert.equal(await readFile(staging, 'utf8'), stagingBytes)
})

test('an unavailable or invalid independent build input fails closed without falling back to staging or disclosing input', async t => {
  const { input, staging, stagingBytes, select } = await selectionFixture(t)
  const invalid = [null, [], {}, { version: 1 }, { overlaySource: merge },
    { version: '1', overlaySource: merge }, { version: 2, overlaySource: merge },
    { version: 1, overlaySource: merge.toUpperCase() }, { version: 1, overlaySource: merge.slice(1) },
    { version: 1, overlaySource: merge + '\n' }, { version: 1, overlaySource: 17 },
    { version: 1, overlaySource: merge, source: revision }]
  for (const bytes of [...invalid.map(value => JSON.stringify(value)), 'invalid-json', null]) {
    if (bytes === null) await rm(input)
    else await writeFile(input, bytes)
    const result = await select()
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.equal(result.stderr, 'APPROVED_BUILD_SELECTION_UNAVAILABLE\n')
    assert.equal(result.output, '')
    assert.equal(await readFile(staging, 'utf8'), stagingBytes)
  }
})


function workflowJobSection(workflow, name) {
  const start = workflow.indexOf(`  ${name}:
`)
  assert.notEqual(start, -1, `${name} job missing`)
  const rest = workflow.slice(start + name.length + 4)
  const next = rest.search(/^  [a-z][a-z0-9-]*:$/m)
  return next === -1 ? rest : rest.slice(0, next)
}

test('every zero-install service-build runner links protocol before loading the release CLI', async () => {
  const workflow = await readFile(new URL('../../.github/workflows/cloudflare-api-image.yml', import.meta.url), 'utf8')
  for (const name of ['service-plan', 'service-build', 'litellm-qualification', 'release-manifest']) {
    const section = workflowJobSection(workflow, name)
    const link = section.indexOf('run: node scripts/release/zero-install-protocol.mjs')
    const consumer = section.indexOf('scripts/release/service-build-ci.mjs')
    assert.notEqual(consumer, -1, `${name} must use the release CLI`)
    assert.ok(link !== -1 && link < consumer, `${name} must link zero-install protocol runfiles first`)
  }
})

function event(kind) {
  const ref = kind === 'push' ? 'refs/heads/main' : 'refs/pull/23/merge'
  const sha = kind === 'push' ? revision : merge
  return {
    env: { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'alexj11324/Mikka', GITHUB_REPOSITORY_ID: '1427517699', GITHUB_REPOSITORY_OWNER_ID: '183887963',
      GITHUB_ACTOR_ID: '183887963', GITHUB_ACTOR: 'alexj11324', GITHUB_TRIGGERING_ACTOR: 'alexj11324',
      GITHUB_REF: ref, GITHUB_SHA: sha, GITHUB_WORKFLOW_SHA: sha, GITHUB_EVENT_NAME: kind,
      GITHUB_WORKFLOW_REF: 'alexj11324/Mikka/.github/workflows/cloudflare-api-image.yml@' + ref,
      GITHUB_RUN_ID: '101', GITHUB_RUN_ATTEMPT: '1' },
    payload: kind === 'push' ? { ref, after: sha } : { number: 23, pull_request: {
      head: { repo: { full_name: 'alexj11324/Mikka', id: 1427517699, fork: false }, sha: revision },
      base: { ref: 'main', repo: { full_name: 'alexj11324/Mikka' } }, user: { id: 183887963 } } },
  }
}

test('automatic publication uses the real main push allowed by the existing protected environment', () => {
  const { env, payload } = event('push')
  assert.equal(trustedBuildSource(env, payload), revision)
})

for (const [id, login] of [['118344674', 'github-merge-queue[bot]'], ['37929162', 'mergify[bot]']])
test(`${login} publication requires the paired bot identity and a real main push`, () => {
  const { env, payload } = event('push')
  Object.assign(env, { GITHUB_ACTOR_ID: id, GITHUB_ACTOR: login, GITHUB_TRIGGERING_ACTOR: login })
  assert.equal(trustedBuildSource(env, payload), revision)
  for (const patch of [
    { GITHUB_TRIGGERING_ACTOR: 'alexj11324', GITHUB_EVENT_NAME: 'workflow_dispatch' },
    { GITHUB_ACTOR_ID: '7' }, { GITHUB_ACTOR: 'outsider' }, { GITHUB_ACTOR_ID: undefined },
    { GITHUB_EVENT_NAME: 'workflow_dispatch' }, { GITHUB_EVENT_NAME: 'pull_request_target' }, { GITHUB_EVENT_NAME: 'merge_group' },
    { GITHUB_REF: 'refs/heads/feature' }, { GITHUB_WORKFLOW_SHA: merge },
    { GITHUB_TRIGGERING_ACTOR: 'outsider' }, { GITHUB_REPOSITORY_ID: '7' }, { GITHUB_REPOSITORY_OWNER_ID: '7' },
    { GITHUB_ACTOR_ID: id === '37929162' ? '118344674' : '37929162' },
    { GITHUB_TRIGGERING_ACTOR: login === 'mergify[bot]' ? 'github-merge-queue[bot]' : 'mergify[bot]' },
  ]) assert.throws(() => trustedBuildSource({ ...env, ...patch }, payload))
  for (const change of [{ ref: 'refs/heads/feature' }, { after: merge }])
    assert.throws(() => trustedBuildSource(env, { ...payload, ...change }))
  assert.equal(trustedBuildSource({ ...env, GITHUB_TRIGGERING_ACTOR: 'alexj11324' }, payload), revision)
})

test('PRs including the owner\'s, foreign actors, mismatched runs and simulated dispatches cannot obtain publication authority', () => {
  const pr = event('pull_request')
  assert.throws(() => trustedBuildSource(pr.env, pr.payload))
  pr.payload.pull_request.head.repo.fork = true
  assert.throws(() => trustedBuildSource(pr.env, pr.payload))
  for (const mutate of [
    value => { value.env.GITHUB_REPOSITORY = 'outsider/Mikka' },
    value => { value.env.GITHUB_REPOSITORY_ID = '7' },
    value => { value.env.GITHUB_ACTOR_ID = '7' },
    value => { value.env.GITHUB_REF = 'refs/heads/feature' },
    value => { value.env.GITHUB_TRIGGERING_ACTOR = 'outsider' },
    value => { value.env.GITHUB_WORKFLOW_SHA = merge },
    value => { value.env.GITHUB_WORKFLOW_REF = 'alexj11324/Mikka/.github/workflows/other.yml@refs/heads/main' },
    value => { value.env.GITHUB_EVENT_NAME = 'pull_request_target' },
  ]) {
    const value = event('push'); mutate(value)
    assert.throws(() => trustedBuildSource(value.env, value.payload))
  }
  const value = event('push'); value.payload.after = merge
  assert.throws(() => trustedBuildSource(value.env, value.payload))
})

test('a rebuild dispatch of main by a promoter or the release bot builds; every other dispatch shape is refused', () => {
  const dispatch = (patch = {}, payload = { ref: 'refs/heads/main', inputs: { overlay_sha: '' } }) => {
    const value = event('push')
    Object.assign(value.env, { GITHUB_EVENT_NAME: 'workflow_dispatch' }, patch)
    return [value.env, payload]
  }
  for (const [id, login] of [['183887963', 'alexj11324'], ['158243242', 'devin-ai-integration[bot]'], ['359292689', 'mikka-aspectly-labs[bot]']])
    assert.equal(trustedBuildSource(...dispatch({ GITHUB_ACTOR_ID: id, GITHUB_ACTOR: login, GITHUB_TRIGGERING_ACTOR: login })), revision, login)
  assert.equal(trustedBuildSource(...dispatch({}, { ref: 'refs/heads/main' })), revision)
  for (const [patch, payload] of [
    // A re-run would delete the earlier attempt's artifacts; a rebuild is never re-run.
    [{ GITHUB_RUN_ATTEMPT: '2' }],
    // Merge automation, other bots, renamed accounts and outsiders do not dispatch rebuilds.
    [{ GITHUB_ACTOR_ID: '37929162', GITHUB_ACTOR: 'mergify[bot]', GITHUB_TRIGGERING_ACTOR: 'mergify[bot]' }],
    [{ GITHUB_ACTOR_ID: '118344674', GITHUB_ACTOR: 'github-merge-queue[bot]', GITHUB_TRIGGERING_ACTOR: 'github-merge-queue[bot]' }],
    [{ GITHUB_ACTOR_ID: '41898282', GITHUB_ACTOR: 'github-actions[bot]', GITHUB_TRIGGERING_ACTOR: 'github-actions[bot]' }],
    [{ GITHUB_ACTOR_ID: '183887963', GITHUB_ACTOR: 'renamed', GITHUB_TRIGGERING_ACTOR: 'renamed' }],
    [{ GITHUB_ACTOR_ID: '7', GITHUB_ACTOR: 'outsider', GITHUB_TRIGGERING_ACTOR: 'outsider' }],
    [{ GITHUB_TRIGGERING_ACTOR: 'outsider' }],
    // Other refs, workflows and an explicit overlay (the legacy owner publication) are not rebuilds.
    [{ GITHUB_REF: 'refs/heads/feature' }],
    [{ GITHUB_WORKFLOW_REF: 'alexj11324/Mikka/.github/workflows/cloudflare-api-image.yml@refs/heads/feature' }],
    [{ GITHUB_WORKFLOW_SHA: merge }],
    [{}, { ref: 'refs/heads/feature', inputs: { overlay_sha: '' } }],
    [{}, { ref: 'refs/heads/main', inputs: { overlay_sha: 'e'.repeat(40) } }],
  ]) assert.throws(() => trustedBuildSource(...dispatch(patch, payload)), undefined, JSON.stringify([patch, payload]))
})

test('the Docker context contains exactly the selected files and preserves executable permissions', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'mikka-minimal-context-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const source = join(directory, 'source'), target = join(directory, 'docker')
  await mkdir(join(source, 'runtime'), { recursive: true })
  await writeFile(join(source, 'runtime/start.sh'), '#!/bin/sh\nexit 0\n')
  await chmod(join(source, 'runtime/start.sh'), 0o755)
  await writeFile(join(source, 'unrelated.txt'), 'not a build input\n')
  await stageContext(target, ['runtime/start.sh'], source)
  assert.deepEqual(await readdir(target), ['runtime'])
  assert.equal(await readFile(join(target, 'runtime/start.sh'), 'utf8'), '#!/bin/sh\nexit 0\n')
  assert.equal((await lstat(join(target, 'runtime/start.sh'))).mode & 0o777, 0o755)
  await assert.rejects(stageContext(target, ['../outside'], source))
})

test('registry reuse verifies raw manifest bytes and only treats HTTP 404 as a cache miss', async t => {
  const input = { account: 'c'.repeat(32), repository: 'mikka-litellm', contextDigest: 'sha256:' + 'd'.repeat(64),
    username: 'ephemeral-user', password: 'ephemeral-value' }
  const bytes = JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json' })
  const digest = 'sha256:' + createHash('sha256').update(bytes).digest('hex')
  let response = new Response(bytes, { headers: { 'docker-content-digest': digest } })
  let reference = 'd'.repeat(64)
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://registry.cloudflare.com/v2/' + input.account + '/mikka-litellm/manifests/' + reference)
    assert.equal(options.redirect, 'error')
    assert.equal(options.headers.authorization, 'Basic ' + Buffer.from(input.username + ':' + input.password).toString('base64'))
    return response
  })
  assert.deepEqual(await registryImage(input), { image: 'registry.cloudflare.com/' + input.account + '/mikka-litellm@' + digest,
    imageDigest: digest, tag: 'd'.repeat(64) })
  response = new Response(null, { status: 404 })
  assert.equal(await registryImage(input), null)
  response = new Response(null, { status: 403 })
  await assert.rejects(registryImage(input), error => error.message === 'REGISTRY_LOOKUP_FAILED' && error.cause?.message === 'HTTP_403')
  response = new Response(bytes, { headers: { 'docker-content-digest': 'sha256:' + 'e'.repeat(64) } })
  await assert.rejects(registryImage(input), /Registry manifest digest differs/)
  reference = 'sha256:' + 'e'.repeat(64)
  response = new Response(bytes, { headers: { 'docker-content-digest': digest } })
  await assert.rejects(registryImage({ ...input, imageDigest: reference }), /Registry response differs from the requested image digest/)
})

test('the Eve build planner reuses the original verified digest even when its mutable tag has advanced', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'mikka-cache-immutable-eve-'))
  const prior = { GH_TOKEN: process.env.GH_TOKEN, RUNNER_TEMP: process.env.RUNNER_TEMP }
  t.after(async () => {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(directory, { recursive: true, force: true })
  })
  process.env.GH_TOKEN = 'fixture-actions-token'
  process.env.RUNNER_TEMP = directory
  const sourceCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: new URL('../..', import.meta.url), encoding: 'utf8' }).trim()
  const sha256 = data => 'sha256:' + createHash('sha256').update(data).digest('hex')
  const bytes = '{"schemaVersion":2}'
  const context = { kind: 'container', contextDigest: 'sha256:' + 'd'.repeat(64) }
  const registry = { account: 'c'.repeat(32), repository: 'mikka-eve', contextDigest: context.contextDigest,
    username: 'fixture-registry-user', password: 'fixture-registry-password' }
  const imageDigest = sha256(bytes)
  const receipt = { ...context, sourceCommit, overlayCommit: null, reused: false,
    image: 'registry.cloudflare.com/' + registry.account + '/' + registry.repository + '@' + imageDigest,
    imageDigest, localImageId: imageDigest, artifacts: { worker: { path: 'workers/eve-runtime.mjs', digest: imageDigest } },
    build: { runId: '101', runAttempt: '1', artifactId: '201', workflow: 'cloudflare-api-image.yml' } }
  receipt.digest = serviceDigest(receipt)
  await writeFile(join(directory, 'service-receipt.json'), JSON.stringify(receipt))
  execFileSync('zip', ['-q', 'receipt.zip', 'service-receipt.json'], { cwd: directory })
  const archive = await readFile(join(directory, 'receipt.zip'))
  const repo = { id: 1427517699, full_name: 'alexj11324/Mikka', private: false, fork: false }
  const origin = { id: 101, run_attempt: 1, head_sha: sourceCommit, repository: repo, head_repository: repo,
    event: 'push', head_branch: 'main', path: '.github/workflows/cloudflare-api-image.yml', status: 'completed',
    conclusion: 'success', actor: { id: 183887963, login: 'alexj11324' }, triggering_actor: { id: 183887963, login: 'alexj11324' } }
  const workflowRun = { id: origin.id, head_sha: sourceCommit, repository_id: repo.id, head_repository_id: repo.id }
  const original = { id: 201, name: 'service-eve-101-1', expired: false, workflow_run: workflowRun }
  const cache = { id: 202, name: 'service-cache-eve-' + context.contextDigest.slice(7), expired: false,
    workflow_run: workflowRun, digest: sha256(archive), size_in_bytes: archive.length }
  const job = { name: 'service-build (eve)', run_id: origin.id, run_attempt: 1, status: 'completed', conclusion: 'success',
    head_sha: sourceCommit, steps: ['Build and verify service', 'Publish immutable service image', 'Upload service artifact',
      'Upload service cache receipt'].map(name => ({ name, conclusion: 'success' })) }
  const downloads = 'https://fixture.actions.githubusercontent.com/cache.zip'
  const api = 'https://api.github.com/repositories/1427517699'
  const requested = []
  t.mock.method(globalThis, 'fetch', async input => {
    const url = String(input)
    if (url.startsWith('https://registry.cloudflare.com/')) {
      requested.push(url.split('/').at(-1))
      const manifest = url.endsWith(imageDigest) ? bytes : '{"unqualified":true}'
      return new Response(manifest, { headers: { 'docker-content-digest': sha256(manifest) } })
    }
    if (url.startsWith(api + '/actions/artifacts?')) return Response.json({ total_count: 1, artifacts: [cache] })
    if (url === api + '/actions/runs/101' || url === api + '/actions/runs/101/attempts/1') return Response.json(origin)
    if (url === api + '/actions/artifacts/202/zip') return Response.redirect(downloads)
    if (url === downloads) return new Response(archive)
    if (url.startsWith(api + '/actions/runs/101/attempts/1/jobs?')) return Response.json({ jobs: [job] })
    if (url === api + '/actions/artifacts/201') return Response.json(original)
    assert.fail('Unexpected cache request')
  })
  assert.deepEqual(await cachedService('eve', context, registry), { ...receipt, reused: true })
  assert.deepEqual(requested, [imageDigest])
  original.expired = true
  assert.equal(await cachedService('eve', context, registry), null)
  assert.deepEqual(requested, [imageDigest])
})

test('a successful service survives a sibling failure, but missing provenance or a skipped gate cannot become a cache hit', () => {
  const digest = 'sha256:' + 'c'.repeat(64)
  const receipt = { kind: 'container', contextDigest: digest, sourceCommit: revision, overlayCommit: null,
    build: { runId: '101', runAttempt: '1', artifactId: '201', workflow: 'cloudflare-api-image.yml' }, reused: false,
    image: 'registry.cloudflare.com/' + 'd'.repeat(32) + '/mikka-litellm@' + digest, imageDigest: digest, localImageId: digest,
    artifacts: { worker: { path: 'workers/litellm.mjs', digest } } }
  receipt.digest = serviceDigest(receipt)
  const repo = { id: 1427517699, full_name: 'alexj11324/Mikka', private: false, fork: false }
  const run = { id: 101, run_attempt: 1, head_sha: revision, repository: repo, head_repository: repo,
    event: 'push', head_branch: 'main', path: '.github/workflows/cloudflare-api-image.yml',
    status: 'completed', conclusion: 'failure', actor: { id: 183887963 }, triggering_actor: { id: 183887963 } }
  const job = { name: 'service-build (litellm)', run_id: 101, run_attempt: 1, head_sha: revision, status: 'completed', conclusion: 'success',
    steps: ['Build and verify service', 'Publish immutable service image', 'Upload service artifact', 'Upload service cache receipt']
      .map(name => ({ name, conclusion: 'success' })) }
  const artifact = { id: 201, name: 'service-litellm-101-1', expired: false, workflow_run: {
    id: 101, head_sha: revision, repository_id: 1427517699, head_repository_id: 1427517699 } }
  assert.equal(checkedServiceCache('litellm', receipt, run, [job], artifact), receipt)
  const bots = [{ id: 118344674, login: 'github-merge-queue[bot]' }, { id: 37929162, login: 'mergify[bot]' }]
  for (const bot of bots) {
    const original = { ...run, actor: bot, triggering_actor: bot }
    assert.equal(checkedServiceCache('litellm', receipt, original, [job], artifact), receipt)
    assert.equal(checkedServiceCache('litellm', receipt, { ...original, triggering_actor: { id: 183887963, login: 'alexj11324' } }, [job], artifact), receipt)
    for (const actor of [{ ...bot, id: 7 }, { ...bot, login: 'outsider' }, { login: bot.login }]) {
      for (const field of ['actor', 'triggering_actor'])
        assert.throws(() => checkedServiceCache('litellm', receipt, { ...original, [field]: actor }, [job], artifact))
    }
    assert.throws(() => checkedServiceCache('litellm', receipt, original, [], artifact))
    assert.throws(() => checkedServiceCache('litellm', receipt, original, [{ ...job, conclusion: 'skipped' }], artifact))
  }
  for (const [actor, triggering_actor] of [[bots[0], bots[1]], [bots[1], bots[0]], [run.actor, bots[1]],
    [bots[1], { id: 183887963, login: 'outsider' }], [bots[1], { id: 183887963 }]]) {
    assert.throws(() => checkedServiceCache('litellm', receipt, { ...run, actor, triggering_actor }, [job], artifact))
  }
  // A trusted rebuild of main (first attempt, promoter or release bot) supplies service artifacts too.
  const releaseBot = { id: 359292689, login: 'mikka-aspectly-labs[bot]' }
  const rebuild = { ...run, event: 'workflow_dispatch', actor: releaseBot, triggering_actor: releaseBot }
  assert.equal(checkedServiceCache('litellm', receipt, rebuild, [job], artifact), receipt)
  assert.equal(checkedServiceCache('litellm', receipt, { ...rebuild, actor: { id: 183887963, login: 'alexj11324' },
    triggering_actor: { id: 183887963, login: 'alexj11324' } }, [job], artifact), receipt)
  for (const patch of [{ run_attempt: 2 }, { actor: bots[1], triggering_actor: bots[1] }, { triggering_actor: { id: 7, login: 'outsider' } },
    { actor: { id: 359292689, login: 'renamed' } }, { head_branch: 'feature' }, { path: '.github/workflows/other.yml' }, { event: 'workflow_run' }])
    assert.throws(() => checkedServiceCache('litellm', receipt, { ...rebuild, ...patch }, [job], artifact), undefined, JSON.stringify(patch))
  for (const change of [
    value => { value.job.conclusion = 'failure' },
    value => { value.job.steps[0].conclusion = 'skipped' },
    value => { value.job.steps.pop() },
    value => { value.run.head_repository.fork = true },
    value => { value.run.conclusion = 'cancelled' },
    value => { value.run.status = 'in_progress' },
    value => { value.run.triggering_actor.id = 7 },
    value => { value.artifact.expired = true },
    value => { value.artifact.workflow_run.head_sha = merge },
  ]) {
    const value = structuredClone({ receipt, run, job, artifact }); change(value)
    assert.throws(() => checkedServiceCache('litellm', value.receipt, value.run, [value.job], value.artifact))
  }
  const declared = { ...receipt, workerRuntime: workerRuntime(receipt) }
  declared.digest = serviceDigest(declared)
  assert.notEqual(declared.digest, receipt.digest)
  const before = JSON.stringify(declared)
  assert.equal(checkedServiceCache('litellm', declared, run, [job], artifact), declared)
  assert.equal(JSON.stringify(declared), before)
  for (const change of [
    value => { value.workerRuntime = null },
    value => { value.workerRuntime.version = 2 },
    value => { value.workerRuntime.sourceCommit = merge },
    value => { value.workerRuntime.workerArtifact.digest = 'sha256:' + 'e'.repeat(64) },
  ]) {
    const altered = structuredClone(declared); change(altered)
    assert.throws(() => checkedServiceCache('litellm', altered, run, [job], artifact), /Worker runtime/)
  }
  assert.throws(() => checkedServiceCache('litellm', declared, { ...run, head_sha: merge }, [job], artifact))
  assert.throws(() => checkedServiceCache('litellm', declared, run, [{ ...job, conclusion: 'failure' }], artifact))
})


test('a failed-job rerun assembles successful original attempts without relabeling or adopting a failed partial upload', () => {
  const digest = 'sha256:' + 'c'.repeat(64)
  const plan = { sourceCommit: revision, services: Object.fromEntries(serviceNames.map(name => [name, { contextDigest: digest }])) }
  const cached = Object.fromEntries(serviceNames.filter(name => !['eve', 'litellm'].includes(name)).map(name => [name, { retained: true }]))
  function publication(name, attempt, conclusion = 'success') {
    const artifactId = 200 + attempt * 10 + (name === 'eve' ? 1 : 2)
    const receipt = { service: name, kind: 'container', contextDigest: digest, sourceCommit: revision, overlayCommit: null,
      release: revision.slice(0, 12) + '-101-' + attempt, reused: false,
      build: { runId: '101', runAttempt: String(attempt), workflow: 'cloudflare-api-image.yml' },
      image: 'registry.cloudflare.com/' + 'd'.repeat(32) + '/mikka-' + name + '@' + digest,
      imageDigest: digest, localImageId: digest, artifacts: { worker: { path: 'workers/' + name + '.mjs', digest } } }
    const job = { id: artifactId + 1000, name: 'service-build (' + name + ')', run_id: 101, run_attempt: attempt,
      head_sha: revision, status: 'completed', conclusion,
      steps: ['Build and verify service', 'Publish immutable service image', 'Upload service artifact', 'Upload service cache receipt']
        .map(name => ({ name, conclusion: 'success' })) }
    const artifact = { id: artifactId, name: 'service-' + name + '-101-' + attempt, expired: false,
      workflow_run: { id: 101, head_sha: revision, head_branch: 'main', repository_id: 1427517699, head_repository_id: 1427517699 } }
    return { receipt, job, artifact }
  }
  const packets = [publication('eve', 1, 'failure'), publication('litellm', 1), publication('eve', 2), publication('eve', 3, 'failure')]
  const select = selected => selectServicePublications(plan, cached, selected.map(p => p.receipt), selected.map(p => p.artifact),
    selected.map(p => p.job), { runId: '101', runAttempt: '3' })
  const selected = Object.fromEntries(select(packets).map(item => [item.name, item]))
  assert.equal(selected.litellm.receipt.build.runAttempt, '1')
  assert.equal(selected.litellm.receipt.build.artifactId, '212')
  assert.equal(selected.eve.receipt.build.runAttempt, '2')
  assert.equal(selected.eve.receipt.build.artifactId, '221')
  assert.equal(selected.eve.receipt.release, revision.slice(0, 12) + '-101-2')
  assert.equal(selected.eve.artifactName, 'service-eve-101-2')
  assert.throws(() => select(packets.filter(p => p.receipt.service !== 'litellm')), /No successful original service publication/)
  for (const change of [
    p => { p[1].job.steps[2].conclusion = 'skipped' },
    p => { p[1].job.head_sha = merge },
    p => { p[1].artifact.workflow_run.repository_id = 1 },
    p => { p[1].artifact.expired = true },
    p => { p[1].receipt.build.runId = '102' },
    p => { p[1].receipt.build.runAttempt = '4' },
  ]) {
    const altered = structuredClone(packets); change(altered)
    assert.throws(() => select(altered))
  }
  packets[1].receipt.workerRuntime = workerRuntime(packets[1].receipt)
  const before = JSON.stringify(packets)
  const declared = Object.fromEntries(select(packets).map(item => [item.name, item]))
  assert.deepEqual(declared.litellm.receipt.workerRuntime, packets[1].receipt.workerRuntime)
  assert.equal(declared.litellm.receipt.sourceCommit, revision)
  assert.equal(declared.litellm.receipt.build.runAttempt, '1')
  assert.equal(declared.litellm.receipt.build.artifactId, '212')
  assert.notEqual(declared.litellm.receipt.digest, selected.litellm.receipt.digest)
  assert.equal(JSON.stringify(packets), before)
  for (const change of [
    value => { value.workerRuntime = undefined },
    value => { value.workerRuntime.version = 2 },
    value => { value.workerRuntime.sourceCommit = merge },
    value => { value.workerRuntime.workerArtifact.path = 'workers/eve-runtime.mjs' },
  ]) {
    const altered = structuredClone(packets); change(altered[1].receipt)
    assert.throws(() => select(altered), /Worker runtime/)
  }
})

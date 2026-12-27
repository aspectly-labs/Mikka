import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { compareBundles } from './prepare.mjs'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { CRON_SOURCE_INPUTS, MIKKA_URL, WORKER, deployCron, gitRepository, validateConfig } from './deploy.mjs'

const SOURCE = 'a'.repeat(40), OLD = 'b'.repeat(40), NEW = 'c'.repeat(40), ACCOUNT = 'e'.repeat(32)
const PREVIOUS = '00000000-0000-4000-8000-000000000000'
const VERSION = '11111111-1111-4111-8111-111111111111'
const deployment = '33333333-3333-4333-8333-333333333333'
const gatewayVersionSha256 = 'e'.repeat(64), bundleSha256 = 'f'.repeat(64)
const configText = readFileSync(new URL('../../cloudflare/suggestions-cron/wrangler.jsonc', import.meta.url), 'utf8')

function fixture() {
  const state = { main: SOURCE, live: OLD, same: true, writes: 0, calls: [], log: [], before: PREVIOUS, percent: 100,
    secret: true, origin: MIKKA_URL, extraBinding: false, observability: true, publicUrl: false, previews: false,
    schedules: ['* * * * *'], activeVersion: VERSION, cfStatus: 200 }
  const repository = {
    async assertCheckout() {},
    async refreshMain() { return state.main },
    async contains(before, after) { return before === after || before === OLD || before === SOURCE && after === NEW },
    async sameInputs() { return state.same },
  }
  const fetchImpl = async (input, init) => {
    const url = new URL(input)
    state.calls.push(url.href)
    assert.equal(init.method ?? 'GET', 'GET', 'preflight and readback never mutate providers or application')
    assert.equal(init.redirect, 'error')
    let data
    if (url.origin === 'https://api.cloudflare.com') {
      assert.equal(init.headers.authorization, 'Bearer fixture-cf')
      assert.ok(url.pathname.startsWith('/client/v4/accounts/' + ACCOUNT + '/workers/scripts/' + WORKER + '/'))
      if (state.cfStatus !== 200) return new Response('do not log fixture-upstream-secret', { status: state.cfStatus })
      if (url.pathname.endsWith('/settings')) data = { bindings: [
        { type: 'plain_text', name: 'MIKKA_URL', text: state.origin },
        ...(state.secret ? [{ type: 'secret_text', name: 'CRON_SECRET' }] : []),
        ...(state.extraBinding ? [{ type: 'kv_namespace', name: 'UNMANAGED', namespace_id: 'x' }] : []),
      ], observability: { enabled: state.observability } }
      else if (url.pathname.endsWith('/subdomain')) data = { enabled: state.publicUrl, previews_enabled: state.previews }
      else if (url.pathname.endsWith('/schedules')) data = { schedules: state.schedules.map(cron => ({ cron })) }
      else if (url.pathname.endsWith('/deployments')) data = { deployments: [{ id: state.writes ? VERSION : deployment, versions: [{ version_id: state.writes ? state.activeVersion : state.before, percentage: state.percent }] }] }
      else throw new Error('unexpected fixture endpoint ' + url.pathname)
      data = { success: true, result: data }
    } else throw new Error('unexpected fixture endpoint ' + url.href)

    return Response.json(data)
  }
  const candidate = { sha: OLD, id: 'release-1', gatewayVersionSha256, bundleSha256, configSha256: createHash('sha256').update(configText).digest('hex') }
  const options = { sourceCommit: SOURCE, candidate, expectedVersion: PREVIOUS, accountId: ACCOUNT, cloudflareToken: 'fixture-cf',
    readPromotedWeb: async () => ({ id: 'release-1', sha: state.live, gatewayVersionSha256 }),
    repository, configText, fetchImpl, log: message => state.log.push(message),
    async deployWorker(sha, authority) {
      assert.equal(sha, OLD)
      assert.deepEqual(authority, { accountId: ACCOUNT, cloudflareToken: 'fixture-cf', bundleSha256 })
      state.writes++
      state.schedules = ['0,15,30,45 * * * *']
      return VERSION
    },
  }
  return { state, options }
}

test('deploys once only after Cloudflare release proof is stable', async () => {
  const { state, options } = fixture()
  let reads = 0
  const read = options.readPromotedWeb
  options.readPromotedWeb = async () => { reads++; return read() }
  const report = await deployCron(options)
  assert.equal(reads, 2)
  assert.equal(state.writes, 1)
  assert.deepEqual(report.production, options.candidate)
  assert.deepEqual(report.previous, { deploymentId: deployment, versionId: PREVIOUS, cron: '* * * * *' })
  assert.equal(report.versionId, VERSION)
  assert.equal(report.cron, '0,15,30,45 * * * *')
  assert.ok(state.calls.every(url => new URL(url).origin === 'https://api.cloudflare.com'))
})

test('a missing or changed promotion, gateway, active version or schedule prevents upload', async () => {
  for (const patch of [null, { id: 'release-2' }, { sha: NEW }, { gatewayVersionSha256: '1'.repeat(64) }]) {
    const { state, options } = fixture()
    const read = options.readPromotedWeb
    let reads = 0
    options.readPromotedWeb = async () => ++reads === 1 ? read() : patch && { ...await read(), ...patch }
    await assert.rejects(deployCron(options), /production_release_mismatch/)
    assert.equal(state.writes, 0)
  }
  for (const change of [{ before: VERSION }, { schedules: ['0,15,30,45 * * * *'] }]) {
    const { state, options } = fixture()
    const read = options.readPromotedWeb
    let reads = 0
    options.readPromotedWeb = async () => { if (++reads === 2) Object.assign(state, change); return read() }
    await assert.rejects(deployCron(options), /cron_active_version_changed/)
    assert.equal(state.writes, 0)
  }
})

test('only byte-identical executable modules and fixed configurations qualify', () => {
  const current = { config: configText, bytes: Buffer.from('export default {}') }
  assert.equal(compareBundles(current, { ...current }), createHash('sha256').update(current.bytes).digest('hex'))
  for (const change of [{ bytes: Buffer.from('export default { changed: true }') }, { config: configText + '\n' }]) {
    assert.throws(() => compareBundles(current, { ...current, ...change }), /cron_served_inputs_differ/)
  }
})

test('unchanged inputs on later main are allowed; changed inputs supersede', async () => {
  const later = fixture()
  later.state.main = NEW
  assert.equal((await deployCron(later.options)).skipped, false)
  const changed = fixture()
  changed.state.same = false
  assert.deepEqual(await deployCron(changed.options), { skipped: true, reason: 'newer_cron_source' })
  assert.equal(changed.state.writes, 0)
})

test('mismatched release and main movement cannot authorize a write', async () => {
  const mismatch = fixture()
  mismatch.options.repository.contains = async (before, after) => before === after
  await assert.rejects(deployCron(mismatch.options), /production_release_mismatch/)
  assert.equal(mismatch.state.writes, 0)
  const moved = fixture()
  let reads = 0
  moved.options.repository.refreshMain = async () => { if (++reads === 2) moved.state.same = false; return SOURCE }
  assert.equal((await deployCron(moved.options)).skipped, true)
  assert.equal(moved.state.writes, 0)
})

test('missing Worker or mismatched existing configuration refuses all writes', async () => {
  for (const patch of [{ percent: 50 }, { before: VERSION }, { cfStatus: 404 }, { secret: false }, { origin: 'https://other.example/mikka' }, { extraBinding: true },
    { observability: false }, { publicUrl: true }, { previews: true }, { schedules: [] }, { schedules: ['* * * * *', '0 * * * *'] }]) {
    const { state, options } = fixture()
    Object.assign(state, patch)
    await assert.rejects(() => deployCron(options), /cron_active_version_changed|cron_deployment_not_active|provider_read_http_404|cron_bindings_mismatch|cron_observability_mismatch|cron_public_url_enabled|cron_schedule_mismatch/)
    assert.equal(state.writes, 0)
  }
})

test('a changed binding before upload and lost post-upload settings fail instead of reporting success', async () => {
  for (const afterWrite of [false, true]) {
    const { state, options } = fixture()
    let reads = 0
    const fetchImpl = options.fetchImpl
    options.fetchImpl = async (url, init) => {
      if (new URL(url).pathname.endsWith('/settings') && ++reads === (afterWrite ? 3 : 2)) state.secret = false
      return fetchImpl(url, init)
    }
    await assert.rejects(() => deployCron(options), /cron_bindings_mismatch/)
    assert.equal(state.writes, afterWrite ? 1 : 0)
  }
})

test('unknown write result, missing receipt and inactive version are never retried', async () => {
  const unknown = fixture()
  unknown.options.deployWorker = async () => { unknown.state.writes++; throw Error('cron_deploy_failed_or_uncertain') }
  await assert.rejects(() => deployCron(unknown.options), /^Error: cron_deploy_failed_or_uncertain$/)
  assert.equal(unknown.state.writes, 1)
  assert.equal(JSON.parse(unknown.state.log.at(-1)).afterFailure.versionId, VERSION)
  assert.equal(JSON.parse(unknown.state.log.at(-1)).afterFailure.cron, '* * * * *')
  const noReceipt = fixture()
  noReceipt.options.deployWorker = async () => { noReceipt.state.writes++; return undefined }
  await assert.rejects(() => deployCron(noReceipt.options), /cron_deploy_receipt_missing/)
  assert.equal(noReceipt.state.writes, 1)
  const otherVersion = fixture()
  otherVersion.state.activeVersion = '22222222-2222-4222-8222-222222222222'
  await assert.rejects(() => deployCron(otherVersion.options), /cron_deployment_not_active/)
  assert.equal(otherVersion.state.writes, 1)
})

test('provider response/transport errors remain bounded and never expose arbitrary body or bearer', async () => {
  const denied = fixture()
  denied.state.cfStatus = 403
  await assert.rejects(() => deployCron(denied.options), /^Error: provider_read_http_403$/)
  assert.equal(denied.state.writes, 0)
  const lost = fixture()
  lost.options.readPromotedWeb = async () => { throw Error('promotion_unavailable') }
  await assert.rejects(() => deployCron(lost.options), /promotion_unavailable/)
  assert.equal(lost.state.writes, 0)
})

test('configuration cannot create resources, change cadence or publish a public URL', () => {
  const config = validateConfig(configText)
  for (const patch of [{ name: 'another-worker' }, { main: '../other.mjs' }, { workers_dev: true }, { preview_urls: true },
    { vars: { MIKKA_URL: 'https://foreign.example' } }, { triggers: { crons: ['* * * * *', '0 * * * *'] } },
    { durable_objects: { bindings: [{ name: 'NEW', class_name: 'NewClass' }] } }, { env: { production: {} } }]) {
    assert.throws(() => validateConfig(JSON.stringify({ ...config, ...patch })), /cron_resource_change_refused/)
  }
})

test('release evidence covers every minute Worker runtime input', () => {
  for (const path of ['cloudflare/suggestions-cron/package.json', 'cloudflare/suggestions-cron/src/index.mjs',
    'cloudflare/suggestions-cron/wrangler.jsonc', 'packages/protocol/package.json', 'packages/protocol/src/cron-schedule.mjs']) {
    assert.ok(CRON_SOURCE_INPUTS.includes(path), `${path} must be part of the canonical cron source closure`)
  }
})

test('CLI refuses PR and non-main invocation before inspecting credentials', () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./deploy.mjs', import.meta.url))], { encoding: 'utf8', env: {
    PATH: process.env.PATH, GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'alexj11324/Mikka',
    GITHUB_REF: 'refs/pull/1/merge', GITHUB_EVENT_NAME: 'pull_request',
  } })
  assert.equal(result.status, 1)
  assert.equal(result.stdout, '')
  assert.equal(result.stderr.trim(), 'reviewed_main_workflow_required')
})

test('real Git checks reject dirty checkouts and supersede only changed minute Worker inputs', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'mikka-minute-release-'))
  const git = args => execFileSync('git', args, { cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  try {
    git(['init', '--quiet'])
    git(['config', 'user.name', 'Isolated release fixture'])
    git(['config', 'user.email', 'fixture@example.invalid'])
    mkdirSync(join(directory, 'cloudflare/suggestions-cron/src'), { recursive: true })
    mkdirSync(join(directory, 'scripts/device-gateway'), { recursive: true })
    mkdirSync(join(directory, 'packages/protocol/src'), { recursive: true })
    writeFileSync(join(directory, 'cloudflare/suggestions-cron/package.json'), '{}\n')
    writeFileSync(join(directory, 'cloudflare/suggestions-cron/src/index.mjs'), 'export default {}\n')
    writeFileSync(join(directory, 'cloudflare/suggestions-cron/wrangler.jsonc'), '{"initial":true}\n')
    writeFileSync(join(directory, 'scripts/device-gateway/deploy.mjs'), 'export const version = 1\n')
    writeFileSync(join(directory, 'packages/protocol/package.json'), '{}\n')
    writeFileSync(join(directory, 'packages/protocol/src/cron-schedule.mjs'), 'export const schedule = 1\n')
    git(['add', '.']); git(['commit', '--quiet', '-m', 'initial Worker'])
    const source = git(['rev-parse', 'HEAD'])
    writeFileSync(join(directory, 'business.ts'), 'export const unrelated = true\n')
    git(['add', '.']); git(['commit', '--quiet', '-m', 'business only'])
    const business = git(['rev-parse', 'HEAD'])
    const repository = gitRepository(directory)
    assert.equal(await repository.contains(source, business), true)
    assert.equal(await repository.contains(business, source), false)
    assert.equal(await repository.sameInputs(source, business), true)
    await repository.assertCheckout(business)
    writeFileSync(join(directory, 'scripts/device-gateway/deploy.mjs'), 'export const version = 2\n')
    await assert.rejects(() => repository.assertCheckout(business), /release_checkout_changed/)
    writeFileSync(join(directory, 'cloudflare/suggestions-cron/src/index.test.mjs'), '// offline coverage\n')
    git(['add', '.']); git(['commit', '--quiet', '-m', 'release tooling and tests changed'])
    const tooling = git(['rev-parse', 'HEAD'])
    assert.equal(await repository.sameInputs(source, tooling), true)
    writeFileSync(join(directory, 'packages/protocol/src/cron-schedule.mjs'), 'export const schedule = 2\n')
    git(['add', '.']); git(['commit', '--quiet', '-m', 'cron protocol input changed'])
    const protocol = git(['rev-parse', 'HEAD'])
    assert.equal(await repository.sameInputs(tooling, protocol), false)
    writeFileSync(join(directory, 'cloudflare/suggestions-cron/package.json'), '{"dependencies":{}}\n')
    git(['add', '.']); git(['commit', '--quiet', '-m', 'Worker dependency manifest changed'])
    const manifest = git(['rev-parse', 'HEAD'])
    assert.equal(await repository.sameInputs(protocol, manifest), false)
    writeFileSync(join(directory, 'cloudflare/suggestions-cron/wrangler.jsonc'), '{}\n')
    git(['add', '.']); git(['commit', '--quiet', '-m', 'Worker configuration changed'])
    const configured = git(['rev-parse', 'HEAD'])
    assert.equal(await repository.sameInputs(manifest, configured), false)
    git(['mv', 'cloudflare/suggestions-cron/src/index.mjs', 'retired-entry.mjs'])
    git(['commit', '--quiet', '-m', 'Worker entry moved outside the package'])
    assert.equal(await repository.sameInputs(configured, git(['rev-parse', 'HEAD'])), false)
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

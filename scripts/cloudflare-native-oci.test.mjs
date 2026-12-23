import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import test from 'node:test'
import { sourceContext } from './cloudflare-ci.mjs'
import { privateMikkaRepository } from './cloudflare-source.mjs'
import { buildEnvironment, digestFromRepoDigests, releaseDockerfile, releaseId, releaseSelection, validatePrepared, publicReceipt, verifyOverlayMain } from './cloudflare-native-oci.mjs'
import { LEGACY_PUBLIC_ENV } from '../lib/public-env.mjs'

const publicSha = 'a'.repeat(40)
const privateSha = 'b'.repeat(40)
const env = { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'alexj11324/Mikka', GITHUB_REPOSITORY_ID: '1427517699', GITHUB_REPOSITORY_OWNER_ID: '183887963',
  GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main', GITHUB_SHA: publicSha,
  GITHUB_WORKFLOW_SHA: publicSha, GITHUB_WORKFLOW_REF: 'alexj11324/Mikka/.github/workflows/cloudflare-api-image.yml@refs/heads/main',
  GITHUB_RUN_ID: '90001', GITHUB_RUN_ATTEMPT: '2', GITHUB_ACTOR: 'alexj11324', GITHUB_ACTOR_ID: '183887963',
  GITHUB_TRIGGERING_ACTOR: 'alexj11324', OVERLAY_SHA: privateSha }
const context = sourceContext(env, publicSha, privateSha)
const receipt = { version: 1, context, provider: context.provider, publicSha, privateSha, target: 'native-api', publication: 'none',
  overlayCheckout: { repository: 'alexj11324/mikka-hosted-ui', requestedSha: privateSha, actualSha: privateSha },
  stages: ['public-install', 'private-install', 'script-tests'].map(name => ({ name, exit: 0 })) }
const selected = releaseSelection(env, receipt)
const digest = 'sha256:' + 'c'.repeat(64)
const settings = { MIKKA_PUBLIC_POSTHOG_KEY: 'public-analytics', MIKKA_PUBLIC_STRIPE_PUBLISHABLE_KEY: 'pk_test_public',
  MIKKA_PUBLIC_TURNSTILE_SITE_KEY: 'public-turnstile', MIKKA_PUBLIC_COMPUTER_ENABLED: '1' }
const snapshot = { publicSha, privateSha, publication: 'registry-only', ...settings }
const snapshotHash = createHash('sha256').update(JSON.stringify(snapshot)).digest('hex')
const workerBundles = {
  apiIngress: { path: 'ingress.mjs', sha256: 'c'.repeat(64), bytes: 120 },
  eveRuntime: { path: 'workers/eve-runtime.mjs', sha256: 'd'.repeat(64), bytes: 220 },
  taskSandbox: { path: 'workers/task-sandbox.mjs', sha256: 'e'.repeat(64), bytes: 320 },
  liteLlm: { path: 'workers/litellm.mjs', sha256: 'e'.repeat(64), bytes: 320 },
  web: { path: 'workers/web.mjs', sha256: 'f'.repeat(64), bytes: 420 },
  credentialIdentity: { path: 'workers/credential-identity.mjs', sha256: '1'.repeat(64), bytes: 520 },
  credentialBroker: { path: 'workers/credential-broker.mjs', sha256: '2'.repeat(64), bytes: 620 },
  appGateway: { path: 'workers/app-gateway.mjs', sha256: '3'.repeat(64), bytes: 720 },
}

test('publication requires the public main build and exact selected overlay', () => {
  assert.equal(selected.publicSha, publicSha)
  assert.equal(selected.privateSha, privateSha)
  assert.ok(releaseId(publicSha, env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT).length <= 32)
  assert.equal(releaseSelection(env, receipt).context.publicSha, publicSha)
  assert.throws(() => releaseSelection({ ...env, GITHUB_REF: 'refs/heads/feature' }, receipt), /CI_MANUAL_MAIN_REQUIRED/)
  assert.throws(() => releaseSelection(env, { ...receipt, publicSha: privateSha }), /CI_RECEIPT_INVALID/)
  assert.throws(() => releaseSelection({ ...env, GITHUB_RUN_ATTEMPT: '3' }, receipt), /CI_RECEIPT_SOURCE_MISMATCH/)
  assert.throws(() => releaseSelection(env, { ...receipt, target: 'renderers' }), /CI_BUILD_TARGET_INVALID/)
})

test('fresh API publication keeps the independent UI namespace bound to its receipt', () => {
  const moved = { ...env, MIKKA_PRIVATE_GITHUB_OWNER: 'alexj11324', MIKKA_HOSTED_UI_GITHUB_OWNER: 'aspectly-labs' }
  const movedReceipt = { ...receipt, overlayCheckout: { ...receipt.overlayCheckout, repository: 'aspectly-labs/mikka-hosted-ui' } }
  assert.equal(releaseSelection(moved, movedReceipt).privateSha, privateSha)
  assert.throws(() => releaseSelection(moved, receipt), /CI_OVERLAY_RECEIPT_MISMATCH/)
  assert.throws(() => releaseSelection(env, movedReceipt), /CI_OVERLAY_RECEIPT_MISMATCH/)
  assert.equal(receipt.overlayCheckout.repository, 'alexj11324/mikka-hosted-ui')
})

test('a selected main overlay survives later merges while an unmerged overlay is rejected without changing the checkout', async () => {
  const fixtureEnv = { ...process.env, MIKKA_HOSTED_UI_GITHUB_OWNER: 'alexj11324' }
  const directory = await mkdtemp(join(tmpdir(),'mikka-overlay-main-'))
  const upstream = join(directory,'upstream'), checkout = join(directory,'checkout')
  const git = (cwd,...args) => execFileSync('git',args,{cwd,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim()
  try {
    git(directory,'init','--initial-branch=main',upstream)
    git(upstream,'config','user.name','Fixture')
    git(upstream,'config','user.email','fixture@example.invalid')
    await writeFile(join(upstream,'source.txt'),'reviewed overlay\n')
    git(upstream,'add','source.txt');git(upstream,'commit','-m','Reviewed main')
    const pinned = git(upstream,'rev-parse','HEAD')
    git(directory,'clone','--depth=1',pathToFileURL(upstream).href,checkout)
    const remote = 'git@github.com:' + privateMikkaRepository('mikka-hosted-ui', fixtureEnv) + '.git'
    git(checkout,'config','url.'+pathToFileURL(upstream).href+'.insteadOf',remote)
    await writeFile(join(upstream,'source.txt'),'newer main\n')
    git(upstream,'commit','-am','Later main merge')
    verifyOverlayMain(checkout,pinned,fixtureEnv)
    assert.equal(git(checkout,'rev-parse','HEAD'),pinned)
    assert.equal(await readFile(join(checkout,'source.txt'),'utf8'),'reviewed overlay\n')
    git(checkout,'config','user.name','Fixture')
    git(checkout,'config','user.email','fixture@example.invalid')
    git(checkout,'checkout','-b','unmerged')
    await writeFile(join(checkout,'source.txt'),'unmerged overlay\n')
    git(checkout,'commit','-am','Unmerged source')
    const unmerged = git(checkout,'rev-parse','HEAD')
    assert.throws(()=>verifyOverlayMain(checkout,unmerged,fixtureEnv),/CF_OCI_STAGE_OVERLAY_MAIN_ANCESTRY_FAILED/)
    assert.equal(git(checkout,'rev-parse','HEAD'),unmerged)
  } finally { await rm(directory,{recursive:true,force:true}) }
})

test('production compilation receives public settings and no read key', () => {
  const built = buildEnvironment({ ...env, HOSTED_UI_READ_KEY: 'private', API_PUBLIC_BUILD_SETTINGS: JSON.stringify(settings) }, publicSha, privateSha, selected.id)
  assert.equal(built.MIKKA_UI_OVERLAY_DIR, '.hosted-ui')
  assert.equal(built.MIKKA_BUILD_REVISION, publicSha)
  assert.equal(built.MIKKA_DEPLOYMENT_ID, selected.id)
  assert.equal(built.HOSTED_UI_READ_KEY, undefined)
  assert.throws(() => buildEnvironment({}, publicSha, privateSha, selected.id), /CF_OCI_PUBLIC_BUILD_SETTINGS_REQUIRED/)
  for (const name of Object.keys(settings)) assert.equal(built[name], settings[name])
})

test('the build settings secret may still use the legacy NEXT_PUBLIC_* keys until phase 2', () => {
  const legacy = Object.fromEntries(Object.entries(settings).map(([name, value]) => [LEGACY_PUBLIC_ENV[name], value]))
  const mixed = { ...settings, MIKKA_PUBLIC_POSTHOG_KEY: undefined, [LEGACY_PUBLIC_ENV.MIKKA_PUBLIC_POSTHOG_KEY]: settings.MIKKA_PUBLIC_POSTHOG_KEY }
  for (const value of [legacy, mixed]) {
    const built = buildEnvironment({ ...env, API_PUBLIC_BUILD_SETTINGS: JSON.stringify(value) }, publicSha, privateSha, selected.id)
    for (const name of Object.keys(settings)) assert.equal(built[name], settings[name])
    for (const name of Object.values(legacy)) assert.equal(built[name], undefined)
  }
  // One setting under both names is ambiguous, not a fallback.
  const both = { ...settings, [LEGACY_PUBLIC_ENV.MIKKA_PUBLIC_POSTHOG_KEY]: 'other' }
  delete both.MIKKA_PUBLIC_TURNSTILE_SITE_KEY
  assert.throws(() => buildEnvironment({ API_PUBLIC_BUILD_SETTINGS: JSON.stringify(both) }, publicSha, privateSha, selected.id), /CF_OCI_PUBLIC_BUILD_SETTINGS_REQUIRED/)
})

test('prepared image evidence and registry digest remain bound to this build', () => {
  const prepared = { version: 1, context, publicSha, privateSha, id: selected.id, localImageId: digest, webRenderer: 'd'.repeat(64),
    workerDigest: digest, workerBundles, webArchiveSha256: 'e'.repeat(64), webArchiveBytes: 10,
    brokerLocalImageId: digest, brokerOfflineVerification: 'docker-network-none',
    offlineVerification: 'buildkit-network-none', publicBuildSettings: snapshot, publicBuildSettingsSha256: snapshotHash, publication: 'none' }
  assert.equal(validatePrepared(prepared, selected), prepared)
  assert.throws(() => validatePrepared({ ...prepared, privateSha: publicSha }, selected), /CF_OCI_PREPARED_MISMATCH/)
  for (const broker of [{ brokerLocalImageId: 'tag-only' }, { brokerOfflineVerification: 'skipped' }]) {
    assert.throws(() => validatePrepared({ ...prepared, ...broker }, selected), /CF_OCI_PREPARED_MISMATCH/)
  }
  for (const bundles of [undefined, { ...workerBundles, extra: workerBundles.web },
    { ...workerBundles, web: undefined }, { ...workerBundles, web: { ...workerBundles.web, path: '../web.mjs' } },
    { ...workerBundles, web: { ...workerBundles.web, bytes: 0 } },
    { ...workerBundles, apiIngress: { ...workerBundles.apiIngress, sha256: '0'.repeat(64) } }]) {
    assert.throws(() => validatePrepared({ ...prepared, workerBundles: bundles }, selected), /CF_OCI_WORKER_BUNDLES_INVALID/)
  }
  const account = 'f'.repeat(32)
  const printed = 'registry.cloudflare.com/' + account + '/mikka-api@' + digest + '\n'
  assert.equal(digestFromRepoDigests(printed + printed, account, selected.id).digest, digest)
  const brokerRef = 'registry.cloudflare.com/' + account + '/mikka-credential-broker@' + digest
  assert.equal(digestFromRepoDigests(printed + brokerRef, account, selected.id, 'mikka-credential-broker').image, brokerRef)
  assert.throws(() => digestFromRepoDigests(printed, account, selected.id, 'mikka-credential-broker'), /CF_OCI_REGISTRY_DIGEST_UNVERIFIED/)
  assert.throws(() => digestFromRepoDigests('', account, selected.id), /CF_OCI_REGISTRY_DIGEST_UNVERIFIED/)
  assert.ok(releaseDockerfile('FROM node:24').includes('RUN --network=none'))
})

test('private child output never reaches public logs while stage and failure metadata remain', () => {
  const privateCode = 'export const PrivateFixtureWidget = "fixture-sensitive-value"'
  const module = new URL('./cloudflare-native-oci.mjs', import.meta.url).href
  const child = `process.stdout.write(${JSON.stringify(privateCode)}); process.stderr.write(${JSON.stringify(privateCode)}); process.exit(23)`
  const harness = `import { command } from ${JSON.stringify(module)};
    try { command(process.execPath, ['-e', ${JSON.stringify(child)}], { stage: 'PRIVATE_FIXTURE', stdio: 'inherit' }) } catch {}
    try { command('/nonexistent/mikka-fixture-command', [], { stage: 'MISSING_FIXTURE' }) } catch {}`
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', harness], { encoding: 'utf8' })
  assert.equal(result.status, 0)
  const output = result.stdout + result.stderr
  assert.ok(!output.includes(privateCode))
  assert.ok(!output.includes('fixture-sensitive-value'))
  const events = output.trim().split(/\r?\n/).map(line => JSON.parse(line.slice('MIKKA_CF_OCI_STAGE='.length)))
  const failures = events.filter(event => event.status === 'failed')
  assert.equal(failures.length, 2)
  assert.equal(failures[0].stage, 'PRIVATE_FIXTURE')
  assert.equal(failures[0].exit, 23)
  assert.equal(failures[1].code, 'ENOENT')
  for (const failure of failures) {
    assert.deepEqual(Object.keys(failure).sort(), ['code', 'elapsedMs', 'exit', 'stage', 'status'])
    assert.ok(Number.isSafeInteger(failure.elapsedMs) && failure.elapsedMs >= 0)
  }
})

test('API publication compiles in the public root once without runtime image coupling', async () => {
  const source = await readFile(new URL('./cloudflare-native-oci.mjs', import.meta.url), 'utf8')
  assert.equal(source.match(/buildProduct\(work, env\)/g).length, 2)
  assert.ok(source.includes('const work = root'))
  assert.ok(!source.includes('productionWorkspace'))
  assert.ok(!source.includes('prepareRuntime'))
  assert.ok(!source.includes('publishRuntime'))
})


test('build settings are captured in the artifact and authenticated through a value-free log projection', () => {
  const artifact = { version: 1, publicSha, publicBuildSettings: snapshot, publicBuildSettingsSha256: snapshotHash }
  const logged = publicReceipt(artifact)
  assert.equal(logged.publicBuildSettings, undefined)
  assert.equal(logged.publicBuildSettingsSha256, snapshotHash)
  assert.ok(!JSON.stringify(logged).includes(settings.MIKKA_PUBLIC_POSTHOG_KEY))
  assert.equal(artifact.publicBuildSettings, snapshot)
  for (const value of ['not-json', '{}', JSON.stringify({ ...settings, EXTRA: 'unexpected' }), JSON.stringify({ ...settings, MIKKA_PUBLIC_COMPUTER_ENABLED: 1 })]) {
    assert.throws(() => buildEnvironment({ API_PUBLIC_BUILD_SETTINGS: value }, publicSha, privateSha, selected.id), /CF_OCI_PUBLIC_BUILD_SETTINGS_REQUIRED/)
  }
})

test('failed FRONTEND discloses only a closed first compiler diagnostic', () => {
  const privatePath = '.hosted-ui/not-for-public-source/PrivateBilling.tsx'
  const secret = 'fixture-sk_test_never_echo_this_value'
  const frame = '  ╭─[ ' + privatePath + ':42:7 ]\n  │ ' + secret
  const inputs = [
    ['FRONTEND', 'warning: [MISSING_EXPORT] noisy\nBuild failed with 2 errors:\n\n\u001b[31m[PARSE_ERROR]\u001b[0m ' + secret + '\n' + frame + '\n\n[MISSING_EXPORT] late', { kind: 'syntax', area: 'overlay', line: 42, column: 7 }],
    ['FRONTEND', 'Build failed with 1 error:\n\nError: [vite]: Rolldown failed to resolve import "' + secret + '" from "' + privatePath + '".', { kind: 'unresolved_import' }],
    ['FRONTEND', 'Build failed with 1 error:\n\n[MISSING_EXPORT] ' + secret + '\n' + frame, { kind: 'missing_export', area: 'overlay', line: 42, column: 7 }],
    ['FRONTEND', 'Build failed with 2 errors:\n\n[PRIVATE_UNKNOWN] ' + secret + '\n\n[PARSE_ERROR] late recognized text\n' + frame, { kind: 'unclassified' }],
    ['FRONTEND', 'Error: FRONTEND_SERVER_IMPORT: ' + privatePath + '\n' + frame, { kind: 'frontend_boundary' }],
    ['FRONTEND', 'x'.repeat(70_000) + '\nBuild failed with 1 error:\n\n[PARSE_ERROR] ' + secret + '\n' + frame, { kind: 'unclassified' }],
    ['API', 'Build failed with 1 error:\n\n[PARSE_ERROR] ' + secret + '\n' + frame, undefined],
  ]
  const module = new URL('./cloudflare-native-oci.mjs', import.meta.url).href
  for (const [stage, stderr, diagnostic] of inputs) {
    const child = 'process.stdout.write(' + JSON.stringify(secret) + '); process.stderr.write(' + JSON.stringify(stderr) + '); process.exit(19)'
    const harness = 'import { command } from ' + JSON.stringify(module) + '; command(process.execPath, ["-e", ' +
      JSON.stringify(child) + '], { stage: ' + JSON.stringify(stage) + ' })'
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', harness], { encoding: 'utf8' })
    assert.equal(result.status, 1, 'the original failed build remains a failure')
    const output = result.stdout + result.stderr
    assert.ok(!output.includes(secret) && !output.includes(privatePath) && !output.includes('late recognized text'))
    const failure = result.stderr.split('\n').filter(line => line.startsWith('MIKKA_CF_OCI_STAGE='))
      .map(line => JSON.parse(line.slice('MIKKA_CF_OCI_STAGE='.length))).find(event => event.status === 'failed')
    assert.equal(failure.exit, 19)
    assert.deepEqual(failure.diagnostic, diagnostic)
  }
})

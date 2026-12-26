import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { packageEve } from './package-eve.mjs'
import { checkedResource, packagePrebuiltEve, registryGraph, releaseIdentity, runtimeImageIdentity, verifyApiPayload, verifyResources } from './cloudflare-runtime-release.mjs'

const publicSha = 'a'.repeat(40), overlaySha = 'b'.repeat(40)
const runId = '80001', runAttempt = '1', buildId = runId + '-' + runAttempt
const release = 'aaaaaaaaaaaa-80001-1'
const ownerRelease = '8a1234567890-70001-1'
const imageDigest = 'sha256:' + 'c'.repeat(64)
const api = { version: 1, provider: 'github-actions', repository: 'alexj11324/Mikka', repositoryId: '1427517699', ref: 'refs/heads/main',
  workflowRef: 'alexj11324/Mikka/.github/workflows/cloudflare-api-image.yml@refs/heads/main', workflowSha: publicSha,
  actor: 'alexj11324', actorId: '183887963', triggeringActor: 'alexj11324', runId, runAttempt, publicSha, privateSha: overlaySha,
  buildId, release, digest: imageDigest, localImageId: 'sha256:' + 'd'.repeat(64),
  image: 'registry.cloudflare.com/' + 'e'.repeat(32) + '/mikka-api@' + imageDigest,
  overlayCheckout: { repository: 'aspectly-labs/Mikka-frontend', requestedSha: overlaySha, actualSha: overlaySha },
  webRenderer: 'f'.repeat(64), workerDigest: 'sha256:' + '1'.repeat(64), webArchiveSha256: '2'.repeat(64), webArchiveBytes: 123,
  workerBundles: {
    apiIngress: { path: 'ingress.mjs', sha256: '1'.repeat(64), bytes: 120 },
    eveRuntime: { path: 'workers/eve-runtime.mjs', sha256: '3'.repeat(64), bytes: 220 },
    taskSandbox: { path: 'workers/task-sandbox.mjs', sha256: '4'.repeat(64), bytes: 320 },
    liteLlm: { path: 'workers/litellm.mjs', sha256: '4'.repeat(64), bytes: 320 },
    web: { path: 'workers/web.mjs', sha256: '5'.repeat(64), bytes: 420 },
    credentialIdentity: { path: 'workers/credential-identity.mjs', sha256: '6'.repeat(64), bytes: 520 },
    credentialBroker: { path: 'workers/credential-broker.mjs', sha256: '7'.repeat(64), bytes: 620 },
    appGateway: { path: 'workers/app-gateway.mjs', sha256: '8'.repeat(64), bytes: 720 },
  },
  offlineVerification: 'buildkit-network-none', publication: 'registry-only', production: false }
api.publicBuildSettings = { publicSha, privateSha: overlaySha, publication: 'registry-only', MIKKA_PUBLIC_POSTHOG_KEY: 'public-analytics',
  MIKKA_PUBLIC_STRIPE_PUBLISHABLE_KEY: 'pk_test_public', MIKKA_PUBLIC_TURNSTILE_SITE_KEY: 'public-turnstile', MIKKA_PUBLIC_COMPUTER_ENABLED: '1' }
api.publicBuildSettingsSha256 = createHash('sha256').update(JSON.stringify(api.publicBuildSettings)).digest('hex')
const env = { GITHUB_REPOSITORY: 'alexj11324/Mikka', GITHUB_REPOSITORY_ID: '1427517699', GITHUB_REPOSITORY_OWNER_ID: '183887963',
  GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main', GITHUB_SHA: publicSha,
  GITHUB_WORKFLOW_SHA: publicSha, GITHUB_WORKFLOW_REF: 'alexj11324/Mikka/.github/workflows/cloudflare-eve-image.yml@refs/heads/main',
  GITHUB_ACTOR: 'alexj11324', GITHUB_ACTOR_ID: '183887963', GITHUB_TRIGGERING_ACTOR: 'alexj11324',
  GITHUB_RUN_ID: '90001', GITHUB_RUN_ATTEMPT: '2', API_RUN_ID: runId, API_RUN_ATTEMPT: runAttempt, API_IMAGE_DIGEST: imageDigest, OVERLAY_SHA: overlaySha }
const bytes = Buffer.from('accepted resource bytes\n')
const digestOf = value => 'sha256:' + createHash('sha256').update(value).digest('hex')
const resource = { path: 'lib/resource.txt', bytes: bytes.length, sha256: digestOf(bytes).slice(7) }

test('manual publication binds the genuine public workflow run to the accepted API source pair', () => {
  const result = releaseIdentity(env, 'eve', api)
  assert.throws(() => releaseIdentity(env, 'eve', { ...api, overlayCheckout: { ...api.overlayCheckout, repository: 'aspectly-labs/mikka-hosted-ui' } }))
  assert.equal(result.runId, '90001')
  assert.equal(result.runAttempt, '2')
  assert.equal(result.apiBuildId, buildId)
  assert.equal(result.apiProvider, 'github-actions')
  assert.equal(result.apiRunId, runId)
  assert.equal(result.apiRunAttempt, runAttempt)
  assert.equal(result.release, release)
  assert.deepEqual(result, { version: 1, provider: 'github-actions', repository: 'alexj11324/Mikka', workload: 'eve',
    driverSource: publicSha, publicSha, overlaySha, apiProvider: 'github-actions', apiRunId: runId, apiRunAttempt: runAttempt,
    apiBuildId: buildId, apiImage: api.image, release, runId: '90001', runAttempt: '2' })
  assert.deepEqual(releaseIdentity({ ...env, MAINTENANCE_OWNER_RELEASE: '' }, 'eve', api), result)
  for (const patch of [{ GITHUB_REPOSITORY: 'alexj11324/mikka-hosted-ui' }, { GITHUB_EVENT_NAME: 'pull_request' },
    { GITHUB_REF: 'refs/heads/feature' }, { GITHUB_WORKFLOW_SHA: overlaySha }, { GITHUB_SHA: overlaySha },
    { GITHUB_WORKFLOW_REF: 'alexj11324/Mikka/.github/workflows/another.yml@refs/heads/main' },
    { API_IMAGE_DIGEST: 'sha256:' + '3'.repeat(64) }, { API_RUN_ID: 'another' }, { API_RUN_ATTEMPT: '2' }, { OVERLAY_SHA: publicSha },
    { GITHUB_RUN_ID: 'not-a-run' }]) assert.throws(() => releaseIdentity({ ...env, ...patch }, 'eve', api))
  for (const patch of [{ publication: 'none' }, { production: true }, { provider: 'cloudflare-workers-builds' }, { runAttempt: '2' }, { actorId: '1' }, { workflowSha: overlaySha },
    { publicBuildSettingsSha256: '0'.repeat(64) },
    { publicBuildSettings: { ...api.publicBuildSettings, MIKKA_PUBLIC_COMPUTER_ENABLED: '0' } },
    { overlayCheckout: { ...api.overlayCheckout, actualSha: publicSha } }, { image: api.image.replace('/mikka-api@', '/another@') }]) {
    assert.throws(() => releaseIdentity(env, 'eve', { ...api, ...patch }))
  }
})

test('explicit Eve maintenance preserves API provenance and gives the owner a distinct image identity', () => {
  const ordinary = releaseIdentity(env, 'eve', api)
  const maintenanceEnv = { ...env, MAINTENANCE_OWNER_RELEASE: ownerRelease }
  const maintained = releaseIdentity(maintenanceEnv, 'eve', api)
  assert.deepEqual(maintained, { ...ordinary, runtimeRelease: ownerRelease })
  assert.deepEqual(runtimeImageIdentity(ordinary), { tag: release, labels: {
    'org.opencontainers.image.revision': publicSha, 'com.mikka.overlay': overlaySha, 'com.mikka.release': release,
  } })
  assert.deepEqual(runtimeImageIdentity(maintained), { tag: 'aaaaaaaaaaaa-80001-1-maintenance-8a1234567890-70001-1', labels: {
    'org.opencontainers.image.revision': publicSha, 'com.mikka.overlay': overlaySha, 'com.mikka.release': release,
    'com.mikka.runtime-release': ownerRelease,
  } })
  assert.throws(() => releaseIdentity({ ...maintenanceEnv,
    GITHUB_WORKFLOW_REF: 'alexj11324/Mikka/.github/workflows/cloudflare-task-sandbox.yml@refs/heads/main' }, 'task', api))
  for (const value of [release, 'dpl_legacy', 'release', '8A1234567890-70001-1', 'aaaaaa-7-1', 'a'.repeat(13) + '-7-1',
    'abcdef0-0-1', 'abcdef0-1-0', 'abcdef0-01-1', 'abcdef0-1-01', 'abcdef0-12345678901234567890123-1', ownerRelease + '\n']) {
    assert.throws(() => releaseIdentity({ ...env, MAINTENANCE_OWNER_RELEASE: value }, 'eve', api))
  }
  for (const patch of [{ GITHUB_EVENT_NAME: 'pull_request' }, { GITHUB_ACTOR_ID: '1' }, { RUNTIME_SOURCE_SHA: overlaySha },
    { API_IMAGE_DIGEST: 'sha256:' + '0'.repeat(64) }, { API_RUN_ID: '70001' }, { API_RUN_ATTEMPT: '2' }, { OVERLAY_SHA: publicSha }]) {
    assert.throws(() => releaseIdentity({ ...maintenanceEnv, ...patch }, 'eve', api))
  }
})

test('the staging Postgres World build gets its own receipt field, tag and label and never maintains an owner release', async () => {
  const ordinary = releaseIdentity(env, 'eve', api)
  assert.deepEqual(releaseIdentity({ ...env, WORKFLOW_TARGET_WORLD: '@mikka/eve-cloudflare-world' }, 'eve', api), ordinary)
  const postgres = releaseIdentity({ ...env, WORKFLOW_TARGET_WORLD: '@workflow/world-postgres' }, 'eve', api)
  assert.deepEqual(postgres, { ...ordinary, world: '@workflow/world-postgres' })
  assert.deepEqual(runtimeImageIdentity(postgres), { tag: release + '-postgres-world', labels: {
    'org.opencontainers.image.revision': publicSha, 'com.mikka.overlay': overlaySha, 'com.mikka.release': release,
    'com.mikka.workflow-world': '@workflow/world-postgres',
  } })
  assert.throws(() => releaseIdentity({ ...env, WORKFLOW_TARGET_WORLD: '@workflow/world-postgres',
    MAINTENANCE_OWNER_RELEASE: ownerRelease }, 'eve', api), /queue World/)
  for (const world of ['local', '@workflow/world-vercel', '@workflow/world-postgres ', '/app/world-business.mjs']) {
    assert.throws(() => releaseIdentity({ ...env, WORKFLOW_TARGET_WORLD: world }, 'eve', api), /Unsupported Eve Workflow World/)
  }
  const workflow = await readFile(new URL('../.github/workflows/cloudflare-eve-image.yml', import.meta.url), 'utf8')
  assert.ok(workflow.includes(`      workflow_world:
        description: Workflow World the Eve image is compiled against (the Postgres World is for the staging engine trial only)
        type: choice
        required: true
        default: '@mikka/eve-cloudflare-world'
        options:
          - '@mikka/eve-cloudflare-world'
          - '@workflow/world-postgres'
`))
  assert.ok(workflow.includes("      WORKFLOW_TARGET_WORLD: ${{ inputs.workflow_world || '@mikka/eve-cloudflare-world' }}\n"))
})

test('prebuilt API resources require matching supplemental metadata and portable unique paths', () => {
  const app = { version: 1, revision: publicSha, overlaySha, deploymentId: release, preset: 'node-server', resources: [resource] }
  assert.deepEqual(verifyApiPayload(api, api, app), [resource])
  assert.throws(() => verifyApiPayload(api, { ...api, buildId: 'another' }, app))
  assert.throws(() => verifyApiPayload(api, { ...api, workerBundles: { ...api.workerBundles,
    web: { ...api.workerBundles.web, sha256: '0'.repeat(64) } } }, app))
  assert.throws(() => verifyApiPayload(api, api, { ...app, revision: overlaySha }))
  assert.throws(() => verifyApiPayload(api, api, { ...app, resources: [resource, resource] }))
  for (const path of ['../escape', '/etc/passwd', 'lib/../../escape', 'lib//resource', '.env', 'lib/.env.local', '.git/config', 'lib\\escape', 'lib/\0bad']) {
    assert.throws(() => checkedResource({ ...resource, path }))
  }
})

test('restored resources reject altered bytes, file links and escaping parent links', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mikka-runtime-resource-'))
  try {
    const output = join(directory, 'output')
    await mkdir(join(output, 'lib'), { recursive: true })
    await writeFile(join(output, resource.path), bytes)
    await verifyResources(output, [resource])
    await writeFile(join(output, resource.path), 'changed')
    await assert.rejects(verifyResources(output, [resource]))
    await rm(join(output, resource.path))
    await writeFile(join(directory, 'outside'), bytes)
    await symlink(join(directory, 'outside'), join(output, resource.path))
    await assert.rejects(verifyResources(output, [resource]))
    await rm(join(output, 'lib'), { recursive: true })
    await symlink(directory, join(output, 'lib'))
    await assert.rejects(verifyResources(output, [{ ...resource, path: 'lib/outside' }]))
    assert.deepEqual(await readFile(join(directory, 'outside')), bytes)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

function imageGraph() {
  const config = Buffer.from(JSON.stringify({ os: 'linux', architecture: 'amd64', config: { Labels: {
    'org.opencontainers.image.revision': publicSha, 'com.mikka.overlay': overlaySha, 'com.mikka.release': release,
  } } }))
  const manifest = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json',
    config: { digest: digestOf(config), size: config.length, mediaType: 'application/vnd.oci.image.config.v1+json' }, layers: [] }))
  const index = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.index.v1+json',
    manifests: [{ digest: digestOf(manifest), size: manifest.length, mediaType: 'application/vnd.oci.image.manifest.v1+json', platform: { os: 'linux', architecture: 'amd64' } }] }))
  const records = new Map([[digestOf(index), index], [digestOf(manifest), manifest], [digestOf(config), config]])
  const reference = 'registry.cloudflare.com/' + 'e'.repeat(32) + '/mikka-eve@' + digestOf(index)
  return { config, manifest, index, reference, records }
}

test('Registry proof checks exact root, selected amd64 manifest and configuration bytes across Docker ID classes', async () => {
  const graph = imageGraph()
  const read = async reference => graph.records.get(reference.split('@')[1])
  for (const id of [digestOf(graph.config), digestOf(graph.manifest), digestOf(graph.index)]) {
    const result = await registryGraph(graph.reference, id, read)
    assert.equal(result.imageConfig, digestOf(graph.config))
    assert.equal(result.imageManifest, digestOf(graph.manifest))
  }
  await assert.rejects(registryGraph(graph.reference, imageDigest, read))
  await assert.rejects(registryGraph(graph.reference, digestOf(graph.config), async reference => {
    const value = await read(reference)
    return value === graph.config ? Buffer.from('altered config') : value
  }))
})

test('prebuilt packaging carries accepted API resource bytes into the official Eve host without an overlay checkout', async () => {
  const work = await mkdtemp(join(tmpdir(), 'mikka-prebuilt-eve-'))
  try {
    await mkdir(join(work, '.output/lib'), { recursive: true })
    await writeFile(join(work, '.output', resource.path), bytes)
    await writeFile(join(work, '.output/mikka-build.json'), JSON.stringify({ version: 1, revision: publicSha, overlaySha,
      deploymentId: release, preset: 'node-server', resources: [resource] }))
    await mkdir(join(work, 'apps/eve/.output/server'), { recursive: true })
    await writeFile(join(work, 'apps/eve/.output/server/index.mjs'), 'export default {}\n')
    await writeFile(join(work, 'apps/eve/.output/mikka-eve-build.json'), JSON.stringify({ version: 1, eve: '1.9.0',
      revision: publicSha, preset: 'node-server', world: '@mikka/eve-cloudflare-world', worldVersion: '5.1.0' }))
    await cp(new URL('../cloudflare/eve-runtime/runtime', import.meta.url), join(work, 'cloudflare/eve-runtime/runtime'), { recursive: true })
    await packageEve({ root: work, preset: 'node-server' })
    await packagePrebuiltEve({ MIKKA_BUILD_REVISION: publicSha, MIKKA_UI_OVERLAY_SHA: overlaySha, MIKKA_DEPLOYMENT_ID: release }, work)
    assert.deepEqual(await readFile(join(work, '.output/cf-eve/eve', resource.path)), bytes)
    assert.deepEqual(JSON.parse(await readFile(join(work, '.output/cf-eve/eve-host.json'), 'utf8')), { version: 1,
      sourceSha: publicSha, uiSha: overlaySha, releaseId: release, uiSource: 'official' })
    await assert.rejects(readFile(join(work, '.hosted-ui/package.json')), { code: 'ENOENT' })
    await rm(join(work, '.output/cf-eve'), { recursive: true })
    const maintenanceEnv = { MIKKA_BUILD_REVISION: publicSha, MIKKA_UI_OVERLAY_SHA: overlaySha,
      MIKKA_DEPLOYMENT_ID: release, MIKKA_RUNTIME_RELEASE: ownerRelease }
    for (const patch of [{ MIKKA_DEPLOYMENT_ID: ownerRelease }, { MIKKA_BUILD_REVISION: overlaySha },
      { MIKKA_UI_OVERLAY_SHA: publicSha }, { MIKKA_RUNTIME_RELEASE: release }, { MIKKA_RUNTIME_RELEASE: 'dpl_legacy' }]) {
      await assert.rejects(packagePrebuiltEve({ ...maintenanceEnv, ...patch }, work))
    }
    await packagePrebuiltEve(maintenanceEnv, work)
    assert.deepEqual(JSON.parse(await readFile(join(work, '.output/cf-eve/eve-host.json'), 'utf8')), { version: 1,
      sourceSha: publicSha, uiSha: overlaySha, releaseId: ownerRelease, uiSource: 'official' })
    assert.deepEqual(await readFile(join(work, '.output/cf-eve/eve', resource.path)), bytes)
    const apiBuild = JSON.parse(await readFile(join(work, '.output/mikka-build.json'), 'utf8'))
    assert.equal(apiBuild.deploymentId, release)
    assert.equal(apiBuild.revision, publicSha)
  } finally { await rm(work, { recursive: true, force: true }) }
})


test('runtime workflow callers pass genuine API run identity and keep the Registry username unmasked', async () => {
  for (const name of ['cloudflare-eve-image.yml', 'cloudflare-task-sandbox.yml', 'cloudflare-litellm-image.yml']) {
    const workflow = await readFile(new URL('../.github/workflows/' + name, import.meta.url), 'utf8')
    assert.ok(workflow.includes('api_run_id:'))
    assert.ok(workflow.includes('api_run_attempt:'))
    assert.ok(workflow.includes('API_RUN_ID: ${{ inputs.api_run_id }}'))
    assert.ok(workflow.includes('API_RUN_ATTEMPT: ${{ inputs.api_run_attempt }}'))
    assert.ok(workflow.includes('node scripts/load-cloudflare-api-receipt.mjs'))
    assert.ok(!workflow.includes('secrets.MIKKA_API_RECEIPT'))
    assert.ok(workflow.includes('CF_RUNTIME_REGISTRY_USERNAME: ${{ steps.registry-read.outputs.username }}'))
    assert.ok(workflow.includes('CF_RUNTIME_REGISTRY_USERNAME: ${{ steps.registry.outputs.username }}'))
    assert.ok(!workflow.includes('secrets.CF_RUNTIME_REGISTRY_PASSWORD'))
    assert.ok(workflow.includes("github.actor_id == '183887963' && github.triggering_actor == 'alexj11324'"))
    assert.ok(!workflow.includes('api_build_uuid'))
    assert.ok(!workflow.includes('secrets.CF_RUNTIME_REGISTRY_USERNAME'))
  }
})


test('the genuine main driver can compile the original accepted API source after main advances', () => {
  const driverSource = 'd'.repeat(40)
  const result = releaseIdentity({...env,GITHUB_SHA:driverSource,GITHUB_WORKFLOW_SHA:driverSource,RUNTIME_SOURCE_SHA:publicSha},'eve',api)
  assert.equal(result.publicSha,publicSha)
  assert.equal(result.driverSource,driverSource)
  assert.equal(result.apiRunId,runId)
  assert.throws(()=>releaseIdentity({...env,RUNTIME_SOURCE_SHA:overlaySha},'eve',api))
  assert.throws(()=>releaseIdentity({...env,GITHUB_REF:'refs/tags/mikka-release-'+publicSha},'eve',api))
})

test('the Eve image build passes truthful API and optional owner labels with distinct tags to Docker', async () => {
  const work = await mkdtemp(join(tmpdir(), 'mikka-eve-image-labels-'))
  try {
    const bin = join(work, 'bin')
    await mkdir(bin)
    await writeFile(join(bin, 'docker'), `#!/bin/bash
set -euo pipefail
printf '%s\\0' "$@" >> "$DOCKER_ARGS"
if [[ "$1" == image ]]; then printf '%s' "$TEST_IMAGE_ID"; fi
`, { mode: 0o700 })
    const workflow = await readFile(new URL('../.github/workflows/cloudflare-eve-image.yml', import.meta.url), 'utf8')
    const step = workflow.split('\n  publish:\n')[1].split('      - name: Build the portable Node 24 image\n')[1].split('\n      - ')[0]
    const script = step.split('        run: |\n')[1].replace(/^ {10}/gm, '')
    for (const [runtimeRelease, world] of [[undefined], [''], [ownerRelease], [undefined, '@mikka/eve-cloudflare-world'],
      [undefined, '@workflow/world-postgres']]) {
      const argsFile = join(work, 'args')
      await writeFile(argsFile, '')
      const postgres = world === '@workflow/world-postgres'
      const imageTag = runtimeRelease ? 'aaaaaaaaaaaa-80001-1-maintenance-8a1234567890-70001-1' : postgres ? release + '-postgres-world' : release
      const child = spawnSync('bash', ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', script], {
        env: { PATH: bin + ':' + process.env.PATH, DOCKER_ARGS: argsFile, TEST_IMAGE_ID: imageDigest,
          GITHUB_ENV: join(work, 'env'), MIKKA_BUILD_REVISION: publicSha, MIKKA_UI_OVERLAY_SHA: overlaySha,
          MIKKA_DEPLOYMENT_ID: release, ...(world ? { WORKFLOW_TARGET_WORLD: world } : {}),
          ...(postgres ? { RUNTIME_IMAGE_TAG: imageTag } : {}),
          ...(runtimeRelease === undefined ? {} : { MIKKA_RUNTIME_RELEASE: runtimeRelease, RUNTIME_IMAGE_TAG: imageTag }) }, encoding: 'utf8',
      })
      assert.equal(child.status, 0, child.stderr)
      const args = (await readFile(argsFile, 'utf8')).split('\0').slice(0, -1)
      assert.deepEqual(args, ['build', '-f', 'cloudflare/eve-runtime/Dockerfile',
        '--label', 'org.opencontainers.image.revision=' + publicSha,
        '--label', 'com.mikka.overlay=' + overlaySha, '--label', 'com.mikka.release=' + release,
        ...(runtimeRelease ? ['--label', 'com.mikka.runtime-release=' + ownerRelease] : []),
        ...(postgres ? ['--label', 'com.mikka.workflow-world=@workflow/world-postgres'] : []),
        '-t', 'mikka-eve:' + imageTag, '.', 'image', 'inspect', '--format', '{{.Id}}', 'mikka-eve:' + imageTag])
    }
  } finally { await rm(work, { recursive: true, force: true }) }
})

test('explicit maintenance stops after historical prepare omits the owner routing identity', async () => {
  const workflow = await readFile(new URL('../.github/workflows/cloudflare-eve-image.yml', import.meta.url), 'utf8')
  const step = workflow.split('      - name: Verify the explicit maintenance owner selection\n')[1].split('\n      - ')[0]
  const script = step.split('        run: |\n')[1].replace(/^ {10}/gm, '')
  const env = { MAINTENANCE_OWNER_RELEASE: ownerRelease, MIKKA_DEPLOYMENT_ID: release }
  for (const patch of [{}, { MIKKA_RUNTIME_RELEASE: release, RUNTIME_IMAGE_TAG: release },
    { MIKKA_RUNTIME_RELEASE: ownerRelease, RUNTIME_IMAGE_TAG: release }]) {
    const child = spawnSync('bash', ['--noprofile', '--norc', '-e', '-c', script], { env: { ...env, ...patch } })
    assert.notEqual(child.status, 0)
  }
  const child = spawnSync('bash', ['--noprofile', '--norc', '-e', '-c', script], { env: { ...env,
    MIKKA_RUNTIME_RELEASE: ownerRelease, RUNTIME_IMAGE_TAG: 'aaaaaaaaaaaa-80001-1-maintenance-8a1234567890-70001-1' } })
  assert.equal(child.status, 0)
})


test('runtime publication replaces the pull-only Docker login before invoking the publisher', async () => {
  const work = await mkdtemp(join(tmpdir(), 'mikka-registry-publication-'))
  try {
    const bin = join(work, 'bin')
    await mkdir(bin)
    await writeFile(join(bin, 'docker'), `#!/bin/bash
set -euo pipefail
[[ "$*" == 'login registry.cloudflare.com --username v1 --password-stdin' ]]
credential="$(cat)"
[[ "$credential" == "$CF_RUNTIME_REGISTRY_PASSWORD" ]]
printf '%s' "$credential" > "$DOCKER_CONFIG/auth"
`, { mode: 0o700 })
    await writeFile(join(bin, 'node'), `#!/bin/bash
set -euo pipefail
[[ "$1" == 'scripts/cloudflare-runtime-release.mjs' && "$2" == 'publish' ]]
[[ "$(cat "$DOCKER_CONFIG/auth")" == "$CF_RUNTIME_REGISTRY_PASSWORD" ]]
`, { mode: 0o700 })
    for (const name of ['cloudflare-eve-image.yml', 'cloudflare-task-sandbox.yml', 'cloudflare-litellm-image.yml']) {
      const workflow = await readFile(new URL('../.github/workflows/' + name, import.meta.url), 'utf8')
      const step = workflow.split('      - name: Publish the verified runtime image\n')[1]?.split('\n      - ')[0]
      assert.ok(step)
      const run = /\n {8}run: (.*)(?:\n|$)/.exec(step)
      assert.ok(run)
      const script = run[1] === '|' ? step.slice(run.index + run[0].length).replace(/^ {10}/gm, '') : run[1]
      await writeFile(join(work, 'auth'), 'expired-pull-only-fixture')
      const child = spawnSync('bash', ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', script], {
        env: { PATH: bin + ':' + process.env.PATH, DOCKER_CONFIG: work,
          CF_RUNTIME_REGISTRY_USERNAME: 'v1', CF_RUNTIME_REGISTRY_PASSWORD: 'fresh-push-pull-fixture' },
        encoding: 'utf8',
      })
      assert.equal(child.status, 0, name + ': publication retained its read-only login\n' + child.stderr)
      assert.equal(child.stdout, '')
    }
  } finally { await rm(work, { recursive: true, force: true }) }
})

test('maintenance patch is captured from the genuine driver and changes only installed Eve World Postgres 5.2.0', async () => {
  const workflow = await readFile(new URL('../.github/workflows/cloudflare-eve-image.yml', import.meta.url), 'utf8')
  const steps = workflow.split('\n  publish:\n')[1]
  const step = name => steps.split('      - name: ' + name + '\n')[1].split('\n      - ')[0]
  const script = name => step(name).split('        run: |\n')[1].replace(/^ {10}/gm, '')
  const captureName = 'Preserve the verified Workflow Postgres patch from the main driver'
  const applyName = 'Apply the verified Workflow Postgres patch'
  for (const name of [captureName, applyName]) assert.ok(step(name).includes("if: inputs.maintenance_workflow_postgres_patch != ''"))
  assert.ok(steps.indexOf(captureName) < steps.indexOf('Check out the original API product source'))
  assert.ok(steps.indexOf(applyName) > steps.indexOf('uses: ./.github/actions/pnpm-install'))
  assert.ok(steps.indexOf(applyName) < steps.indexOf('Compile the official Eve runtime'))
  const work = await mkdtemp(join(tmpdir(), 'mikka-eve-postgres-backport-'))
  try {
    const run = (command, args, env = {}) => spawnSync(command, args, { cwd: work, env: { ...process.env, ...env }, encoding: 'utf8' })
    const git = (...args) => {
      const child = run('git', args)
      assert.equal(child.status, 0, child.stderr)
      return child.stdout.trim()
    }
    const commit = message => git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', message)
    git('init', '-q')
    await mkdir(join(work, 'apps/eve'), { recursive: true })
    await writeFile(join(work, 'apps/eve/package.json'), '{}\n')
    await writeFile(join(work, '.gitignore'), 'node_modules/\n')
    git('add', '.')
    commit('accepted API source')
    const original = git('rev-parse', 'HEAD')
    const patch = 'diff --git a/dist/storage.js b/dist/storage.js\n--- a/dist/storage.js\n+++ b/dist/storage.js\n@@ -1,3 +1,3 @@\n before\n-old\n+patched\n after\n'
    const sha = createHash('sha256').update(patch).digest('hex')
    await mkdir(join(work, 'cloudflare/eve-runtime/backports'), { recursive: true })
    await writeFile(join(work, 'cloudflare/eve-runtime/backports/@workflow__world-postgres@5.2.0.patch'), patch)
    git('add', 'cloudflare')
    commit('reviewed startup patch on current main')
    const driver = git('rev-parse', 'HEAD')
    const runnerTemp = join(work, 'node_modules/runner-temp')
    await mkdir(runnerTemp, { recursive: true })
    const environment = { GITHUB_SHA: driver, RUNNER_TEMP: runnerTemp, WORKFLOW_POSTGRES_PATCH_SHA256: sha, MAINTENANCE_OWNER_RELEASE: ownerRelease }
    const invoke = (name, extra = {}) => run('bash', ['--noprofile', '--norc', '-c', script(name)], { ...environment, ...extra })
    for (const invalid of [{ MAINTENANCE_OWNER_RELEASE: '' }, { WORKFLOW_POSTGRES_PATCH_SHA256: sha.toUpperCase() },
      { WORKFLOW_POSTGRES_PATCH_SHA256: 'a'.repeat(64) }, { WORKFLOW_POSTGRES_PATCH_SHA256: sha.slice(1) }, { GITHUB_SHA: original }]) {
      const child = invoke(captureName, invalid)
      assert.notEqual(child.status, 0, 'invalid maintenance request must stop before checkout')
      assert.ok(!child.stdout.includes('MIKKA_EVE_WORKFLOW_POSTGRES_PATCH='))
    }
    const capturedResult = invoke(captureName)
    assert.equal(capturedResult.status, 0, capturedResult.stderr)
    git('checkout', '--detach', '-q', original)
    const world = join(work, 'node_modules/.pnpm/fixture/node_modules/@workflow/world-postgres')
    await mkdir(join(world, 'dist'), { recursive: true })
    const packageJson = version => JSON.stringify({ name: '@workflow/world-postgres', version, main: 'dist/index.js' })
    await writeFile(join(world, 'package.json'), packageJson('5.2.0'))
    await writeFile(join(world, 'dist/index.js'), '')
    const storage = join(world, 'dist/storage.js')
    await writeFile(storage, 'before\nold\nafter\n')
    await mkdir(join(work, 'apps/eve/node_modules/@workflow'), { recursive: true })
    await symlink(world, join(work, 'apps/eve/node_modules/@workflow/world-postgres'))
    const captured = join(runnerTemp, 'eve-workflow-postgres.patch')
    assert.equal(await readFile(captured, 'utf8'), patch, 'the old API checkout cannot replace the reviewed driver patch')
    await writeFile(captured, patch + '\n')
    assert.notEqual(invoke(applyName).status, 0, 'installer-time changes to the captured patch are rejected')
    await writeFile(captured, patch)
    await writeFile(join(world, 'package.json'), packageJson('5.1.0'))
    assert.notEqual(invoke(applyName).status, 0, 'the patch is only valid for the pinned package version')
    await writeFile(join(world, 'package.json'), packageJson('5.2.0'))
    await writeFile(storage, 'changed-context\nold\nafter\n')
    const fuzz = invoke(applyName)
    assert.notEqual(fuzz.status, 0, 'context mismatch must not be accepted with patch fuzz')
    assert.ok(!fuzz.stdout.includes('MIKKA_EVE_WORKFLOW_POSTGRES_PATCH='))
    await writeFile(storage, 'before\nold\nafter\n')
    const child = invoke(applyName)
    assert.equal(child.status, 0, child.stderr)
    assert.equal(child.stdout.split('\n').filter(line => line.startsWith('MIKKA_EVE_WORKFLOW_POSTGRES_PATCH=')).join('\n'), 'MIKKA_EVE_WORKFLOW_POSTGRES_PATCH=' + sha)
    assert.equal(await readFile(storage, 'utf8'), 'before\npatched\nafter\n')
    assert.equal(git('rev-parse', 'HEAD'), original)
    assert.equal(git('status', '--porcelain', '--untracked-files=no'), '')
    const repeated = invoke(applyName)
    assert.notEqual(repeated.status, 0, 'already applied patches stop instead of reporting a fresh success')
    assert.ok(!repeated.stdout.includes('MIKKA_EVE_WORKFLOW_POSTGRES_PATCH='))
  } finally { await rm(work, { recursive: true, force: true }) }
})

test('hosted model budget backport admits only the reviewed constant and restores frozen source on compiler failure', async () => {
  const workflow = await readFile(new URL('../.github/workflows/cloudflare-eve-image.yml', import.meta.url), 'utf8')
  const steps = workflow.split('\n  publish:\n')[1]
  const step = name => {
    const value = steps.split('      - name: ' + name + '\n')[1]
    assert.ok(value, 'missing protected budget step: ' + name)
    return value.split('\n      - ')[0]
  }
  const script = name => step(name).split('        run: |\n')[1].replace(/^ {10}/gm, '')
  const captureName = 'Preserve the reviewed hosted model call budget from the main driver'
  const checkName = 'Check the reviewed hosted model call budget against the accepted API source'
  const compileName = 'Compile the official Eve runtime and shared product resources offline'
  const verifyName = 'Verify the reviewed hosted model call budget'
  const captureScript = script(captureName)
  assert.ok(steps.indexOf(captureName) < steps.indexOf('Check out the original API product source'))
  assert.ok(steps.indexOf(checkName) > steps.indexOf('uses: ./.github/actions/pnpm-install'))
  assert.ok(steps.indexOf(verifyName) > steps.indexOf(compileName))
  assert.ok(steps.indexOf(verifyName) < steps.indexOf('Publish the verified runtime image'))
  assert.ok(step(verifyName).includes("if: inputs.maintenance_hosted_call_budget_sha != ''"))
  const work = await mkdtemp(join(tmpdir(), 'mikka-hosted-budget-backport-'))
  try {
    const run = (command, args, env = {}) => spawnSync(command, args, { cwd: work, env: { ...process.env, ...env }, encoding: 'utf8' })
    const git = (...args) => {
      const child = run('git', args)
      assert.equal(child.status, 0, child.stderr)
      return child.stdout.trim()
    }
    const commit = message => git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', message)
    const policy = join(work, 'lib/abuse/policy.ts')
    const original = 'export const HOSTED_CALL_TIMEOUT_MS = 60_000\nexport const OTHER_LIMIT = 1\n'
    const reviewed = 'export const HOSTED_CALL_TIMEOUT_MS = 120_000\nexport const OTHER_LIMIT = 1\n'
    const sha = value => createHash('sha256').update(value).digest('hex')
    git('init', '-q')
    await mkdir(join(work, 'lib/abuse'), { recursive: true })
    await mkdir(join(work, 'scripts'))
    await writeFile(policy, original)
    await writeFile(join(work, '.gitignore'), 'node_modules/\n')
    await writeFile(join(work, 'scripts/build-cloudflare-eve-image.sh'), '#!/usr/bin/env bash\nset -euo pipefail\n[[ "$1" == --prebuilt-api ]]\nsha256sum lib/abuse/policy.ts > "$COMPILED_POLICY_OBSERVATION"\nexit "${TEST_COMPILE_STATUS:-0}"\n')
    git('add', '.')
    commit('accepted frozen API source')
    const accepted = git('rev-parse', 'HEAD')
    const runnerTemp = join(work, 'node_modules/runner-temp')
    await mkdir(runnerTemp, { recursive: true })
    const environment = { RUNNER_TEMP: runnerTemp, MAINTENANCE_OWNER_RELEASE: ownerRelease,
      COMPILED_POLICY_OBSERVATION: join(runnerTemp, 'compiled-policy') }
    const invoke = (name, extra = {}) => run('bash', ['--noprofile', '--norc', '-c', name === captureName ? captureScript : script(name)], { ...environment, ...extra })
    const selectDriver = async value => {
      git('checkout', '--detach', '-q', accepted)
      await writeFile(policy, value)
      git('add', 'lib/abuse/policy.ts')
      commit('reviewed main policy')
      return { GITHUB_SHA: git('rev-parse', 'HEAD'), HOSTED_CALL_BUDGET_SHA256: sha(value) }
    }
    const forbidden = await selectDriver(reviewed.replace('OTHER_LIMIT = 1', 'OTHER_LIMIT = 2'))
    assert.equal(invoke(captureName, forbidden).status, 0)
    git('checkout', '--detach', '-q', accepted)
    assert.notEqual(invoke(checkName, forbidden).status, 0, 'an unrelated reviewed policy edit cannot ride the maintenance override')
    assert.equal(await readFile(policy, 'utf8'), original)
    const selected = await selectDriver(reviewed)
    for (const invalid of [{ MAINTENANCE_OWNER_RELEASE: '' }, { HOSTED_CALL_BUDGET_SHA256: selected.HOSTED_CALL_BUDGET_SHA256.toUpperCase() },
      { HOSTED_CALL_BUDGET_SHA256: 'a'.repeat(64) }, { HOSTED_CALL_BUDGET_SHA256: selected.HOSTED_CALL_BUDGET_SHA256.slice(1) }, { GITHUB_SHA: accepted }]) {
      assert.notEqual(invoke(captureName, { ...selected, ...invalid }).status, 0)
    }
    assert.equal(invoke(captureName, selected).status, 0)
    git('checkout', '--detach', '-q', accepted)
    const checked = invoke(checkName, selected)
    assert.equal(checked.status, 0, checked.stderr)
    const failed = invoke(compileName, { ...selected, TEST_COMPILE_STATUS: '23' })
    assert.equal(failed.status, 23, failed.stderr)
    assert.equal(await readFile(policy, 'utf8'), original, 'compiler failure restores the accepted source before a later publication step')
    assert.equal(git('status', '--porcelain', '--untracked-files=no'), '')
    assert.notEqual(invoke(verifyName, selected).status, 0, 'failed compilation cannot emit an authenticated budget marker')
    const completed = invoke(compileName, selected)
    assert.equal(completed.status, 0, completed.stderr)
    assert.equal((await readFile(environment.COMPILED_POLICY_OBSERVATION, 'utf8')).split(' ')[0], selected.HOSTED_CALL_BUDGET_SHA256)
    assert.equal(await readFile(policy, 'utf8'), original)
    const verified = invoke(verifyName, selected)
    assert.equal(verified.status, 0, verified.stderr)
    assert.equal(verified.stdout.trim(), 'MIKKA_EVE_HOSTED_CALL_BUDGET_SHA256=' + selected.HOSTED_CALL_BUDGET_SHA256)
    assert.equal(git('rev-parse', 'HEAD'), accepted)
    assert.equal(git('status', '--porcelain', '--untracked-files=no'), '')
    const normal = invoke(compileName, { HOSTED_CALL_BUDGET_SHA256: '' })
    assert.equal(normal.status, 0, normal.stderr)
    assert.equal((await readFile(environment.COMPILED_POLICY_OBSERVATION, 'utf8')).split(' ')[0], sha(original), 'absent input keeps the original compiler path')
  } finally { await rm(work, { recursive: true, force: true }) }
})


test('an organization runtime publisher accepts an unchanged protected API receipt from before transfer', () => {
  const repository = 'aspectly-labs/Mikka'
  const transferred = { ...env, GITHUB_REPOSITORY: repository, GITHUB_REPOSITORY_OWNER_ID: '359279274',
    GITHUB_WORKFLOW_REF: repository + '/.github/workflows/cloudflare-eve-image.yml@refs/heads/main' }
  const original = JSON.stringify(api)
  assert.equal(releaseIdentity(transferred, 'eve', api).repository, repository)
  assert.equal(JSON.stringify(api), original)
  assert.throws(() => releaseIdentity(transferred, 'eve', { ...api, repository }), /cloudflare-api-image/)
})

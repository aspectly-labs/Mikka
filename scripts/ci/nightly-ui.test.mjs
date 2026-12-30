import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { zipSync } from 'fflate'
import { migrationRoots } from '../release/migration-inputs.mjs'
import { RELEASE_BOT } from '../release/rebuild-provenance.mjs'
import { releaseManifest, serviceNames } from '../release/service-builds.mjs'
import { restoreNightlyUi, selectNightlyUi } from './nightly-ui.mjs'
import { rendererActionContract } from '@mikka/protocol/renderer-actions'

const source = 'a'.repeat(40), webSource = 'b'.repeat(40), overlay = 'c'.repeat(40)
const identity = { id: 1427517699, full_name: 'aspectly-labs/Mikka', private: false, fork: false }
const owner = { id: 183887963, login: 'alexj11324' }
const devin = { id: 158243242, login: 'devin-ai-integration[bot]' }
const run = { id: 102, run_attempt: 1, head_sha: source, head_branch: 'main', event: 'workflow_dispatch', status: 'completed', conclusion: 'success',
  path: '.github/workflows/cloudflare-api-image.yml', display_title: 'Rebuild main', actor: owner, triggering_actor: owner, repository: identity, head_repository: identity }
const original = { ...run, id: 101, head_sha: webSource, event: 'push', display_title: 'Historical Web build' }
const apiOnly = { ...run, id: 103, display_title: 'Publish API image' }
const botOnly = { ...run, id: 104, actor: RELEASE_BOT, triggering_actor: RELEASE_BOT }

const entry = '.hosted-ui/apps/web/src/main.tsx'
const transport = '.hosted-ui/packages/client/src/transport.ts'

function archive(extra = [], proofOverrides = {}, actionsOverride) {
  const proof = { version: 1, target: 'web', rendererBuild: 'd'.repeat(64), usedActions: ['tasks.read'], modules: { tasks: ['read'] },
    inputs: [entry, transport], serverModules: [], ...proofOverrides }
  const release = 'bbbbbbb-101-1'
  const files = [
    { name: 'site/index.html', content: `<html><script src="/mikka/assets/main.js?dpl=${release}"></script></html>` },
    { name: 'site/assets/main.js', content: 'export const syntheticFixture = true;' },
    { name: 'site/renderer-actions.json', content: JSON.stringify(actionsOverride ?? rendererActionContract({ ...proof, target: 'web' })) },
    { name: 'proof/renderer-manifest.json', content: JSON.stringify(proof) }, ...extra,
  ]
  const result = JSON.parse(execFileSync('python3', ['-c', String.raw`
import base64,hashlib,io,json,sys,tarfile,zipfile
data=json.load(sys.stdin); tar_bytes=io.BytesIO()
with tarfile.open(fileobj=tar_bytes,mode='w:gz') as tar:
 for file in data['files']:
  info=tarfile.TarInfo(file['name']); content=file.get('content','').encode()
  if file.get('type')=='symlink': info.type=tarfile.SYMTYPE;info.linkname='../../outside'
  else: info.size=len(content)
  tar.addfile(info,io.BytesIO(content))
body=tar_bytes.getvalue(); digest='sha256:'+hashlib.sha256(body).hexdigest()
receipt={'service':'web','kind':'worker','contextDigest':'sha256:'+'e'*64,'sourceCommit':data['source'],'overlayCommit':data['overlay'],'release':data['release'],'reused':False,
 'build':{'runId':'101','runAttempt':'1','workflow':'cloudflare-api-image.yml'},'artifacts':{'assets':{'path':'web.tar.gz','digest':digest}}}
output=io.BytesIO()
with zipfile.ZipFile(output,'w',zipfile.ZIP_DEFLATED) as bundle:
 bundle.writestr('service-receipt.json',json.dumps(receipt));bundle.writestr('web.tar.gz',body)
print(json.dumps({'archive':base64.b64encode(output.getvalue()).decode(),'web':receipt}))
`], { input: JSON.stringify({ files, source: webSource, overlay, release }), encoding: 'utf8' }))
  return { source, run, manifestArtifact: { id: 303 }, archive: Buffer.from(result.archive, 'base64'),
    web: { ...result.web, reused: true, build: { ...result.web.build, artifactId: '202' } } }
}

async function output(t) {
  const root = await mkdtemp(join(tmpdir(), 'nightly-ui-contract-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return join(root, 'renderer')
}

const page = (key, rows) => ({ total_count: rows.length, [key]: rows })
const job = (build, name, steps) => ({ name, run_id: build.id, run_attempt: build.run_attempt, head_sha: build.head_sha,
  status: 'completed', conclusion: 'success', steps: steps.map(name => ({ name, conclusion: 'success' })) })
const manifestJob = job(run, 'release-manifest', ['Verify every service and write the immutable manifest', 'Upload release manifest'])
const artifact = (build, id, name, bytes) => ({ id, name, expired: false, size_in_bytes: bytes.length,
  digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
  workflow_run: { id: build.id, head_sha: build.head_sha, head_branch: 'main', repository_id: identity.id, head_repository_id: identity.id } })

function publication() {
  const { web, archive: webZip } = archive()
  const digest = web.contextDigest
  const services = { web }
  for (const [index, name] of serviceNames.entries()) {
    if (name === 'web') continue
    services[name] = { kind: name === 'world' ? 'worker' : 'container', contextDigest: digest, sourceCommit: source,
      overlayCommit: name === 'api' ? overlay : null,
      build: { runId: '102', runAttempt: '1', artifactId: String(400 + index), workflow: 'cloudflare-api-image.yml' },
      artifacts: { worker: { path: 'workers/' + name + '.mjs', digest } },
      ...(name === 'world' ? {} : { imageDigest: digest, localImageId: digest,
        image: 'registry.cloudflare.com/' + 'd'.repeat(32) + '/mikka-' + name + '@' + digest }) }
  }
  const manifest = releaseManifest({ sourceCommit: source, overlayCommit: overlay, services,
    migrations: { version: 3, contextDigest: digest, files: ['drizzle/20261120000000_initial.sql'],
      execution: { entrypoint: 'scripts/migrate.mjs', contextDigest: digest, files: [...migrationRoots].sort(),
        runtime: { imports: [], lockfileVersion: '9.0', nodeMajor: 24, packages: [] } } } }, services)
  const manifestZip = zipSync({ 'release-manifest.json': Buffer.from(JSON.stringify(manifest)) })
  return {
    'runs/102/artifacts': page('artifacts', [artifact(run, 303, 'release-manifest-102-1', manifestZip)]),
    'artifacts/303/zip': manifestZip,
    'runs/101/attempts/1': original,
    'runs/101/attempts/1/jobs': page('jobs', [job(original, 'service-build (web)',
      ['Build and verify service', 'Publish immutable service image', 'Upload service artifact', 'Upload service cache receipt'])]),
    'artifacts/202': artifact(original, 202, 'service-web-101-1', webZip),
    'artifacts/202/zip': webZip,
  }
}

function actions({ runs = [run], attempt = run, jobs = [manifestJob], published = {} } = {}) {
  const downloads = []
  const api = async path => {
    const [route, query] = path.split('/actions/')[1].split('?')
    if (route === 'workflows/cloudflare-api-image.yml/runs') {
      const filters = new URLSearchParams(query)
      return page('workflow_runs', runs.filter(row => row.event === filters.get('event') && row.head_sha === filters.get('head_sha')
        && row.head_branch === filters.get('branch') && row.conclusion === filters.get('status')))
    }
    const listed = runs.find(row => route === `runs/${row.id}/attempts/${row.run_attempt}`)
    if (listed) return listed.id === run.id ? attempt : listed
    if (route === 'runs/102/attempts/1/jobs') return page('jobs', jobs)
    if (route.endsWith('/zip')) downloads.push(route)
    if (Object.hasOwn(published, route)) return published[route]
    if (route === 'runs/102/artifacts') return page('artifacts', [])
    assert.fail('Unexpected Actions request ' + route)
  }
  return { api, downloads }
}

test('both release titles skip newer bot and API-only dispatches and restore the original push Web build', async t => {
  const directory = await output(t)
  const published = publication()
  for (const attempt of [run, { ...run, display_title: 'Release main to production', actor: devin, triggering_actor: devin }]) {
    const { api } = actions({ runs: [botOnly, apiOnly, attempt, { ...run, id: 100 }], attempt, published })
    const result = await restoreNightlyUi(await selectNightlyUi({ source, api }), directory)
    assert.equal(result.source, source)
    assert.equal(result.producerRun, '102')
    assert.equal(result.webSource, webSource)
    assert.equal(result.webRun, '101')
    assert.equal(result.reused, true)
    assert.equal(result.overlay, overlay)
    const html = await readFile(join(directory, 'index.html'), 'utf8')
    assert.equal(result.indexDigest, 'sha256:' + createHash('sha256').update(html).digest('hex'))
    assert.match(html, /dpl=bbbbbbb-101-1/)
    assert.equal(JSON.parse(await readFile(join(directory, 'renderer-manifest.json'), 'utf8')).target, 'web')
  }
})

test('unsafe paths, links and duplicate tar members never replace an existing renderer', async t => {
  const directory = await output(t)
  await restoreNightlyUi(archive(), directory)
  await writeFile(join(directory, 'sentinel'), 'previous valid renderer')
  for (const entry of [
    { name: 'site/../escaped', content: 'bad' },
    { name: '/absolute', content: 'bad' },
    { name: 'site/link', type: 'symlink' },
    { name: 'site/index.html', content: 'duplicate' },
  ]) {
    await assert.rejects(restoreNightlyUi(archive([entry]), directory))
    assert.equal(await readFile(join(directory, 'sentinel'), 'utf8'), 'previous valid renderer')
  }
})

test('nonofficial renderers, source files, mismatched member digests and changed action contracts are rejected', async t => {
  const directory = await output(t)
  for (const packet of [
    archive([], { inputs: [entry] }),
    archive([], { inputs: [transport] }),
    archive([], { inputs: ['apps/web/src/main.tsx', 'packages/client/src/transport.ts'] }),
    archive([], { headless: true }),
    archive([], { target: 'desktop' }),
    archive([{ name: 'site/component.tsx', content: 'synthetic raw source' }]),
    archive([], {}, { version: 1, target: 'web', rendererBuild: 'f'.repeat(64), usedActions: ['tasks.read'], modules: { tasks: ['read'] } }),
  ]) await assert.rejects(restoreNightlyUi(packet, directory))
  const mismatch = archive()
  mismatch.web.artifacts.assets.digest = 'sha256:' + '0'.repeat(64)
  await assert.rejects(restoreNightlyUi(mismatch, directory))
})

test('source checks, retries, non-promoters and releases for other commits cannot supply the manifest', async () => {
  const { api } = actions({ runs: [{ ...run, id: 106, actor: RELEASE_BOT }, { ...run, id: 105, triggering_actor: RELEASE_BOT },
    { ...run, id: 104, event: 'push' }, apiOnly, { ...run, run_attempt: 2 }, { ...run, id: 100, head_sha: webSource }] })
  await assert.rejects(selectNightlyUi({ source, api }), /exact_producer_unavailable/)
})

test('the actual first attempt must match the selected release and both actors must be promoters before download', async () => {
  for (const [change, reason] of [
    [{ event: 'push' }, /producer_mismatch/], [{ id: 104 }, /producer_mismatch/], [{ head_sha: webSource }, /producer_mismatch/],
    [{ display_title: apiOnly.display_title }, /producer_mismatch/], [{ triggering_actor: devin }, /producer_mismatch/],
    [{ run_attempt: 2 }, /pipeline_run_actor_untrusted/],
    [{ actor: RELEASE_BOT }, /producer_mismatch/], [{ triggering_actor: RELEASE_BOT }, /producer_mismatch/],
    [{ actor: { ...owner, login: 'unknown' } }, /pipeline_run_actor_untrusted/],
    [{ head_repository: { ...identity, fork: true } }, /pipeline_run_fork_rejected/],
    [{ conclusion: 'cancelled' }, /pipeline_run_unsuccessful/],
  ]) {
    const { api, downloads } = actions({ attempt: { ...run, ...change } })
    await assert.rejects(selectNightlyUi({ source, api }), reason)
    assert.deepEqual(downloads, [])
  }
})

test('missing or skipped publication evidence never authorizes a download', async () => {
  for (const [jobs, reason] of [
    [[], /manifest_job_required/], [[{ ...manifestJob, conclusion: 'skipped' }], /manifest_job_unsuccessful/],
    [[{ ...manifestJob, steps: manifestJob.steps.slice(0, 1) }], /manifest_step_required/], [[manifestJob], /pipeline_original_artifact_required/],
  ]) {
    const { api, downloads } = actions({ runs: [run, { ...run, id: 100 }], jobs })
    await assert.rejects(selectNightlyUi({ source, api }), reason)
    assert.deepEqual(downloads, [])
  }
})

test('a reused Web archive requires its original source and successful publication before download', async () => {
  const published = publication()
  const [webJob] = published['runs/101/attempts/1/jobs'].jobs
  for (const change of [
    { 'runs/101/attempts/1': { ...original, head_sha: source } },
    { 'runs/101/attempts/1/jobs': page('jobs', [{ ...webJob, steps: webJob.steps.filter(step => step.name !== 'Publish immutable service image') }]) },
  ]) {
    const { api, downloads } = actions({ published: { ...published, ...change } })
    await assert.rejects(selectNightlyUi({ source, api }), { code: 'ERR_ASSERTION' })
    assert.deepEqual(downloads, ['artifacts/303/zip'])
  }
})

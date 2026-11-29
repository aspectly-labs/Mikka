import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { serviceDigest } from './service-builds.mjs'
import { planHistoricalServiceRelease, planServiceRelease } from './service-diff.mjs'
import { migrationRoots } from './migration-inputs.mjs'

const digest = value => 'sha256:' + createHash('sha256').update(value).digest('hex')
function release() {
  return { version: 1, sourceCommit: 'a'.repeat(40), overlayCommit: 'b'.repeat(40),
    services: Object.fromEntries(['web', 'api', 'eve', 'task', 'world', 'litellm'].map(name => {
      const worker = name === 'web' || name === 'world'
      const imageDigest = digest(name + ':image')
      const service = { kind: worker ? 'worker' : 'container', contextDigest: digest(name + ':context'),
        sourceCommit: 'a'.repeat(40), reused: false,
        ...(['api', 'web'].includes(name) ? { overlayCommit: 'b'.repeat(40) } : {}),
        build: { runId: '101', runAttempt: '1', artifactId: '201', workflow: 'cloudflare-api-image.yml' },
        artifacts: { worker: { path: name + '/worker.mjs', digest: digest(name + ':worker') } },
        ...(!worker ? { localImageId: digest(name + ':local image'), imageDigest,
          image: 'registry.cloudflare.com/' + 'c'.repeat(32) + '/mikka-' + name + '@' + imageDigest } : {}) }
      return [name, { ...service, digest: serviceDigest(service) }]
    })),
    migrations: { version: 3, contextDigest: digest('initial migrations'), files: ['drizzle/20261120000000_initial.sql'],
      execution: { entrypoint: 'scripts/migrate.mjs', contextDigest: digest('initial migration execution'),
        files: [...migrationRoots].sort(),
        runtime: { imports: [], lockfileVersion: '9.0', nodeMajor: 24, packages: [] } } } }
}
function change(manifest, name) {
  const service = manifest.services[name]
  service.sourceCommit = manifest.sourceCommit
  service.contextDigest = digest(name + ':changed context')
  service.artifacts.worker.digest = digest(name + ':changed worker')
  service.digest = serviceDigest(service)
}

test('unchanged artifacts retain every service despite a new release commit', () => {
  const current = release(), next = structuredClone(current)
  next.sourceCommit = 'd'.repeat(40)
  for (const service of Object.values(next.services)) service.reused = true
  const plan = planServiceRelease(current, next)
  assert.deepEqual(plan.changedServices, [])
  assert.deepEqual(plan.retainedServices, ['world', 'task', 'litellm', 'eve', 'api', 'web'])
  assert.equal(plan.migrations.changed, false)
  assert.equal(plan.services.eve.after.sourceCommit, current.services.eve.sourceCommit)
})

test('a LiteLLM-only release changes one deployment unit and retains the other five', () => {
  const current = release(), next = structuredClone(current)
  next.sourceCommit = 'd'.repeat(40)
  change(next, 'litellm')
  const plan = planServiceRelease(current, next)
  assert.deepEqual(plan.changedServices, ['litellm'])
  assert.deepEqual(plan.deploymentOrder, ['litellm'])
  for (const name of ['web', 'api', 'eve', 'task', 'world']) {
    assert.equal(plan.services[name].changed, false)
    assert.deepEqual(plan.services[name].after, current.services[name])
  }
})

test('multiple changed services deploy before their callers', () => {
  const current = release(), next = structuredClone(current)
  for (const name of ['web', 'api', 'eve', 'world', 'task']) change(next, name)
  assert.deepEqual(planServiceRelease(current, next).deploymentOrder, ['world', 'task', 'eve', 'api', 'web'])
})

test('a Worker artifact change deploys even without a container image change', () => {
  const current = release(), next = structuredClone(current)
  change(next, 'world')
  assert.deepEqual(planServiceRelease(current, next).changedServices, ['world'])
})

function declareRuntime(manifest) {
  const service = manifest.services.litellm
  service.artifacts.worker.path = 'workers/litellm.mjs'
  service.workerRuntime = { version: 1, service: 'litellm', sourceCommit: service.sourceCommit,
    workerArtifact: { name: 'worker', ...service.artifacts.worker },
    compatibilityDate: '2026-11-01', compatibilityFlags: ['nodejs_compat'] }
  service.digest = serviceDigest(service)
  return manifest
}

test('runtime identity changes select only LiteLLM and preserve legacy rollback receipts', () => {
  const old = release(), before = JSON.stringify(old), current = declareRuntime(structuredClone(old))
  assert.deepEqual(planServiceRelease(old, current).changedServices, ['litellm'])
  assert.deepEqual(planHistoricalServiceRelease(current, old).changedServices, ['litellm'])
  assert.equal(JSON.stringify(old), before)
  for (const mutate of [
    value => { value.workerRuntime.compatibilityDate = '2026-11-02' },
    value => { value.workerRuntime.compatibilityFlags = ['enable_request_signal', 'nodejs_compat'] },
  ]) {
    const next = structuredClone(current)
    mutate(next.services.litellm)
    next.services.litellm.digest = serviceDigest(next.services.litellm)
    const plan = planServiceRelease(current, next)
    assert.equal(next.services.litellm.imageDigest, current.services.litellm.imageDigest)
    assert.deepEqual(next.services.litellm.artifacts, current.services.litellm.artifacts)
    assert.deepEqual(plan.changedServices, ['litellm'])
    assert.deepEqual(plan.retainedServices, ['world', 'task', 'eve', 'api', 'web'])
    assert.equal(plan.migrations.changed, false)
  }
})

test('a migration-only release has no service deployment and preserves the previous ledger', () => {
  const current = release(), next = structuredClone(current)
  next.migrations = { ...current.migrations, contextDigest: digest('expanded migrations'),
    files: [...current.migrations.files, 'drizzle/20261120010000_add_title.sql'] }
  const plan = planServiceRelease(current, next)
  assert.deepEqual(plan.deploymentOrder, [])
  assert.equal(plan.migrations.changed, true)
  assert.deepEqual(plan.migrations.before, current.migrations)
  assert.deepEqual(plan.migrations.after, next.migrations)
  next.migrations.files.shift()
  assert.throws(() => planServiceRelease(current, next), /cannot remove previously released migrations/)
})

test('SQL-only history cannot become a new candidate or claim an unchanged execution identity', () => {
  const next = release(), current = structuredClone(next)
  delete current.migrations.version
  delete current.migrations.execution
  const before = structuredClone(current)
  const plan = planServiceRelease(current, next)
  assert.equal(plan.migrations.changed, true)
  assert.deepEqual(plan.changedServices, [])
  assert.deepEqual(plan.migrations.before, current.migrations)
  assert.deepEqual(current, before)
  assert.throws(() => planServiceRelease(next, current), /execution identity v3/)
  assert.throws(() => planServiceRelease(null, current), /execution identity v3/)
})

test('the explicit historical comparator describes rollback artifacts without authorizing SQL removal or a legacy forward candidate', () => {
  const old = release(), current = structuredClone(old)
  change(current, 'web')
  current.migrations.files.push('drizzle/20261120010000_add_title.sql')
  current.migrations.contextDigest = digest('expanded migrations')
  assert.throws(() => planServiceRelease(current, old), /cannot remove previously released migrations/)
  delete old.migrations.version
  delete old.migrations.execution
  const before = structuredClone(current)
  const rollback = planHistoricalServiceRelease(current, old)
  assert.deepEqual(rollback.changedServices, ['web'])
  assert.deepEqual(rollback.migrations.before, current.migrations)
  assert.deepEqual(rollback.migrations.after, old.migrations)
  assert.deepEqual(current, before)
  assert.throws(() => planServiceRelease(current, old), /execution identity v3/)
  const firstRollback = planHistoricalServiceRelease(null, old)
  assert.equal(firstRollback.bootstrap, true)
  assert.equal(firstRollback.previousSourceCommit, null)
  assert.deepEqual(firstRollback.changedServices, ['world', 'task', 'litellm', 'eve', 'api', 'web'])
  assert.ok(Object.values(firstRollback.services).every(service => service.before === null))
  assert.throws(() => planHistoricalServiceRelease(undefined, old))
  old.services.web.digest = digest('forged rollback artifact')
  assert.throws(() => planHistoricalServiceRelease(current, old), /artifact digest differs/)
})

test('incomplete manifests and forged deployment digests fail before producing a plan', () => {
  const current = release(), next = structuredClone(current)
  delete next.services.task
  assert.throws(() => planServiceRelease(current, next))
  const forged = release()
  forged.services.api.digest = digest('unrelated artifact')
  assert.throws(() => planServiceRelease(current, forged), /artifact digest differs/)
})

test('explicit first-release bootstrap keeps the previous state unknown instead of inventing a manifest', () => {
  const next = release()
  const plan = planServiceRelease(null, next)
  assert.equal(plan.bootstrap, true)
  assert.equal(plan.previousSourceCommit, null)
  assert.deepEqual(plan.changedServices, ['world', 'task', 'litellm', 'eve', 'api', 'web'])
  assert.deepEqual(plan.retainedServices, [])
  assert.equal(plan.migrations.before, null)
  assert.equal(plan.migrations.changed, true)
  assert.equal(Object.values(plan.services).every(service => service.before === null && service.changed), true)
  assert.throws(() => planServiceRelease(undefined, next))
  assert.equal(planServiceRelease(next, next).bootstrap, false)
})

test('the CLI writes the full plan and prints only the release summary', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mikka-service-diff-'))
  try {
    const current = release(), next = structuredClone(current)
    change(next, 'litellm')
    const paths = ['current.json', 'next.json', 'plan.json'].map(file => join(directory, file))
    await writeFile(paths[0], JSON.stringify(current))
    await writeFile(paths[1], JSON.stringify(next))
    const stdout = execFileSync(process.execPath, [new URL('./service-diff.mjs', import.meta.url).pathname, ...paths], { encoding: 'utf8' })
    assert.deepEqual(JSON.parse(stdout).changedServices, ['litellm'])
    assert.equal(stdout.includes('registry.cloudflare.com'), false)
    assert.deepEqual(JSON.parse(await readFile(paths[2], 'utf8')).retainedServices, ['world', 'task', 'eve', 'api', 'web'])
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('the actual CLI admits a runtime-only change and rejects an unknown declaration before writing a plan', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'mikka-runtime-diff-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const current = declareRuntime(release()), next = structuredClone(current)
  next.services.litellm.workerRuntime.compatibilityFlags = []
  next.services.litellm.digest = serviceDigest(next.services.litellm)
  const paths = ['current.json', 'next.json', 'plan.json'].map(file => join(directory, file))
  await writeFile(paths[0], JSON.stringify(current))
  await writeFile(paths[1], JSON.stringify(next))
  const command = [new URL('./service-diff.mjs', import.meta.url).pathname, ...paths]
  const stdout = execFileSync(process.execPath, command, { encoding: 'utf8' })
  assert.deepEqual(JSON.parse(stdout).changedServices, ['litellm'])
  assert.deepEqual(JSON.parse(await readFile(paths[2], 'utf8')).services.litellm.after.workerRuntime, next.services.litellm.workerRuntime)
  await rm(paths[2])
  next.services.litellm.workerRuntime.version = 2
  await writeFile(paths[1], JSON.stringify(next))
  const invalid = spawnSync(process.execPath, command, { encoding: 'utf8' })
  assert.ifError(invalid.error)
  assert.equal(invalid.status, 1)
  assert.match(invalid.stderr, /Worker runtime/)
  await assert.rejects(readFile(paths[2]), { code: 'ENOENT' })
})

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { assertInputCoverage, buildContexts, readBuildInputs, releaseManifest, serviceDigest, serviceNames, validateHistoricalReleaseManifest, validateReleaseManifest, validateServiceManifest } from './service-builds.mjs'
import { buildMigrationContext, migrationRoots, readLockfile, validateHistoricalMigrations } from './migration-inputs.mjs'
import { planServiceRelease } from './service-diff.mjs'

const firstSource = 'a'.repeat(40), secondSource = 'b'.repeat(40)
const digest = value => 'sha256:' + value.repeat(64)
const build = { runId: '101', runAttempt: '1', artifactId: '201', workflow: 'service-images.yml' }

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'mikka-service-inputs-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const git = args => execFileSync('git', args, { cwd: directory, encoding: 'utf8', stdio: 'pipe' })
  const put = async (path, value) => { await mkdir(dirname(join(directory, path)), { recursive: true }); await writeFile(join(directory, path), value) }
  const services = Object.fromEntries(serviceNames.map(name => [name, { kind: ['web', 'world'].includes(name) ? 'worker' : 'container',
    groups: ['shared'], paths: [name + '/**'], entrypoints: [name + '/index.mjs'], ...(name === 'web' ? { overlay: true } : {}) }]))
  const inputs = { version: 1, exclude: ['**/*.test.mjs'], groups: { shared: ['shared/**'] }, services, migrations: ['drizzle/*.sql'] }
  await put('config/service-build-inputs.json', JSON.stringify(inputs))
  await put('shared/value.mjs', 'export const value = 1\n')
  for (const name of serviceNames) await put(name + '/index.mjs', "export { value } from '../shared/value.mjs'\n")
  await put('drizzle/202611200001_add_column.sql', 'ALTER TABLE example ADD COLUMN label text;\n')
  await put('scripts/migrate.mjs', "import './migration-helper.mjs'\nawait import('./migration-backfill.mjs')\nthrow new Error('Candidate migration code must not be evaluated')\n")
  await put('scripts/migration-helper.mjs', "export { value } from './migration-nested.mjs'\n")
  await put('scripts/migration-nested.mjs', 'export const value = 1\n')
  await put('scripts/migration-backfill.mjs', 'export const backfill = 1\n')
  await put('scripts/check-migrations.mjs', 'export const checkMigrations = () => []\n')
  await put('scripts/migration-steps.mjs', 'export const headerLines = () => []\n')
  await put('.node-version', '24\n')
  await put('package.json', '{"private":true}\n')
  await put('pnpm-lock.yaml', 'lockfileVersion: 9.0\n')
  await put('pnpm-workspace.yaml', 'packages: []\n')
  git(['init', '--quiet']); git(['add', '.'])
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'initial inputs'])
  return { directory, put, git, inputs }
}

test('browser service digests omit explicit server-only storage modules and guard that boundary', async t => {
  const { directory, put, git, inputs } = await fixture(t)
  const storage = 'shared/storage.mjs'
  inputs.services.web.serverOnlyInputs = [storage]
  await put(storage, "import 'server-only'\nexport const quota = 1\n")
  git(['add', storage])
  const first = (await buildContexts({ directory, inputs })).services
  assert.ok(first.api.files.includes(storage))
  assert.ok(!first.web.files.includes(storage))
  await put(storage, "import 'server-only'\nexport const quota = 2\n")
  const second = (await buildContexts({ directory, inputs })).services
  assert.equal(first.web.contextDigest, second.web.contextDigest)
  assert.notEqual(first.api.contextDigest, second.api.contextDigest)
  await put('web/index.mjs', "export { quota } from '../shared/storage.mjs'\n")
  await assert.rejects(assertInputCoverage({ directory, inputs }), /Service build inputs omit imported files/)
  await put(storage, 'export const quota = 3\n')
  await assert.rejects(buildContexts({ directory, inputs }), /Excluded browser build input must import server-only/)
})

const runtime = { imports: [], lockfileVersion: '9.0', nodeMajor: 24, packages: [] }
function plan(contexts = {}) {
  return { version: 1, sourceCommit: firstSource, overlayCommit: firstSource,
    services: Object.fromEntries(serviceNames.map(name => [name, { kind: ['web', 'world'].includes(name) ? 'worker' : 'container', contextDigest: contexts[name] ?? digest('1') }])),
    migrations: { version: 3, contextDigest: digest('2'), files: ['drizzle/202611200001_add_column.sql'],
      execution: { entrypoint: 'scripts/migrate.mjs', contextDigest: digest('6'), files: [...migrationRoots].sort(), runtime } } }
}

// The same lockfile and module fixture is in the private verifier's tests;
// both implementations must produce the expected digests below byte for byte.
const integrity = key => 'sha512-' + createHash('sha512').update(key).digest('base64')
function lockfile({ pg = '8.23.1', pgRef = pg, protocol = '1.16.1', frontend = '', packages = '', snapshots = '', integrities = {} } = {}) {
  const sum = key => integrities[key] ?? integrity(key)
  return `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .:
    dependencies:
      pg:
        specifier: ${pg}
        version: ${pgRef}

  apps/frontend:
    dependencies:
      react:
        specifier: 19.3.1
        version: 19.3.1
${frontend}
packages:

  pg-cloudflare@1.4.1:
    resolution: {integrity: ${sum('pg-cloudflare@1.4.1')}}

  pg-pool@3.14.0:
    resolution: {integrity: ${sum('pg-pool@3.14.0')}}
    peerDependencies:
      pg: '>=8.0'

  pg-protocol@${protocol}:
    resolution: {integrity: ${sum('pg-protocol@' + protocol)}}

  pg@${pg}:
    resolution: {integrity: ${sum('pg@' + pg)}}
    engines: {node: '>= 16.0.0'}

  react@19.3.1:
    resolution: {integrity: ${sum('react@19.3.1')}}
    engines: {node: '>=0.10.0'}
${packages}
snapshots:

  pg-cloudflare@1.4.1:
    optional: true

  pg-pool@3.14.0(pg@${pgRef}):
    dependencies:
      pg: ${pgRef}

  pg-protocol@${protocol}: {}

  pg@${pgRef}:
    dependencies:
      pg-pool: 3.14.0(pg@${pgRef})
      pg-protocol: ${protocol}
    optionalDependencies:
      pg-cloudflare: 1.4.1

  react@19.3.1: {}
${snapshots}`
}
const unrelatedDependency = {
  frontend: `      virtua:
        specifier: 0.48.6
        version: 0.48.6(react@19.3.1)
`,
  packages: `
  virtua@0.48.6:
    resolution: {integrity: ${integrity('virtua@0.48.6')}}
    peerDependencies:
      react: '>=16.14.0'
`,
  snapshots: `
  virtua@0.48.6(react@19.3.1):
    dependencies:
      react: 19.3.1
`,
}
const runtimeFixture = {
  '.node-version': '24\n',
  'package.json': '{"type":"module","packageManager":"pnpm@10.34.3","dependencies":{"pg":"8.23.1"}}\n',
  'pnpm-lock.yaml': lockfile(),
  'pnpm-workspace.yaml': 'packages: []\n',
  'scripts/migrate.mjs': "import { writeFileSync } from 'node:fs';\nimport './migration-helper.mjs';\nwriteFileSync(new URL('../executed', import.meta.url), 'candidate evaluated');\n",
  // Built from parts so scripts/run-db-tests.mjs does not take this fixture text for a real pg import.
  'scripts/migration-helper.mjs': ['import pg from', "'pg';", '\nexport const pool = pg.Pool;\n'].join(' ').replace("'pg'; \n", "'pg';\n"),
  'scripts/check-migrations.mjs': 'export const checkMigrations = () => [];\n',
  'scripts/migration-steps.mjs': 'export const headerLines = () => [];\n',
  'drizzle/0001_base.sql': 'CREATE TABLE example (id integer);\n',
}
const crossCheck = {
  execution: 'sha256:cc6f0a2a62f60f41d07d36486bebf4d7857627f48a42596fa4c6259d57387e17',
  migrations: 'sha256:2312bd5ed77c23a110ce43d9ca68bd18c1e895e8e576f1a9d3c9ae9b73d8a696',
}

async function runtimeContext(t) {
  const directory = await mkdtemp(join(tmpdir(), 'mikka-migration-runtime-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const put = async (path, value) => { await mkdir(dirname(join(directory, path)), { recursive: true }); await writeFile(join(directory, path), value) }
  for (const [path, value] of Object.entries(runtimeFixture)) await put(path, value)
  const context = async () => {
    const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others'], { cwd: directory, encoding: 'utf8' }).split('\0').filter(Boolean)
    return buildMigrationContext({ directory, files, sqlFiles: files.filter(file => file.endsWith('.sql')).sort() })
  }
  execFileSync('git', ['init', '--quiet'], { cwd: directory })
  return { directory, put, context }
}

function publications(context) {
  return Object.fromEntries(serviceNames.map(name => [name, { ...context.services[name], sourceCommit: context.sourceCommit,
    overlayCommit: ['api', 'web'].includes(name) ? context.overlayCommit : null, build,
    artifacts: { worker: { digest: digest('3'), path: 'workers/' + name + '.mjs' } },
    ...(context.services[name].kind === 'container' ? { image: 'registry.cloudflare.com/' + 'c'.repeat(32) + '/mikka-' + name + '@' + digest('4'), imageDigest: digest('4'), localImageId: digest('5') } : {}) }]))
}

function workerRuntime(service) {
  return { version: 1, service: 'litellm', sourceCommit: service.sourceCommit,
    workerArtifact: { name: 'worker', path: service.artifacts.worker.path, digest: service.artifacts.worker.digest },
    compatibilityDate: '2026-11-01', compatibilityFlags: ['nodejs_compat'] }
}

test('an unrelated commit and repeat runs retain every context, while a LiteLLM edit changes only LiteLLM', async t => {
  const { directory, put, git } = await fixture(t)
  const before = await buildContexts({ directory })
  await put('notes.md', 'An unrelated change\n'); git(['add', '.'])
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'unrelated source'])
  const after = await buildContexts({ directory })
  assert.notEqual(after.sourceCommit, before.sourceCommit)
  for (const name of serviceNames) assert.equal(after.services[name].contextDigest, before.services[name].contextDigest, name)
  await put('litellm/index.mjs', "export { value } from '../shared/value.mjs'\nexport const proxyVersion = 2\n")
  const changed = await buildContexts({ directory })
  assert.deepEqual(serviceNames.filter(name => changed.services[name].contextDigest !== before.services[name].contextDigest), ['litellm'])
  assert.equal(changed.migrations.contextDigest, before.migrations.contextDigest)
})

test('Eve keeps reachable shared code and resources, while API-only source leaves its digest unchanged', async t => {
  const { directory, put, git, inputs } = await fixture(t)
  inputs.services.eve.reachableGroups = ['shared']
  await put('api/index.mjs', "export { value } from '../shared/api-only.mjs'\n")
  await put('shared/api-only.mjs', 'export const value = 1\n')
  await put('shared/runtime.txt', 'generated-workflow resource')
  git(['add', '.'])
  const initial = await buildContexts({ directory, inputs })
  assert.ok(initial.services.eve.files.includes('shared/value.mjs'))
  assert.ok(initial.services.eve.files.includes('shared/runtime.txt'))
  assert.ok(!initial.services.eve.files.includes('shared/api-only.mjs'))

  await put('shared/api-only.mjs', 'export const value = 2\n')
  const apiChanged = await buildContexts({ directory, inputs })
  assert.notEqual(apiChanged.services.api.contextDigest, initial.services.api.contextDigest)
  assert.equal(apiChanged.services.eve.contextDigest, initial.services.eve.contextDigest)

  await put('shared/value.mjs', 'export const value = 3\n')
  const sharedChanged = await buildContexts({ directory, inputs })
  assert.notEqual(sharedChanged.services.eve.contextDigest, initial.services.eve.contextDigest)
})

test('overlay and public build settings affect only the declared consumers', async t => {
  const { directory } = await fixture(t)
  const before = await buildContexts({ directory, overlayCommit: firstSource, publicSettings: { NAME: 'old' } })
  const after = await buildContexts({ directory, overlayCommit: secondSource, publicSettings: { NAME: 'new' } })
  assert.deepEqual(serviceNames.filter(name => before.services[name].contextDigest !== after.services[name].contextDigest), ['web'])
})

test('the production input declarations isolate a proxy configuration edit and do not rebuild it for API-only code', async t => {
  const { directory, put, git } = await fixture(t)
  const inputs = await readBuildInputs()
  await put('config/service-build-inputs.json', JSON.stringify(inputs))
  await put('package.json', '{"private":true}\n')
  await put('deploy/litellm/config.yaml', 'model_list: []\n')
  await put('apps/api/runtime/http-policy.mjs', 'export const limit = 1\n')
  git(['add', '.'])
  const first = await buildContexts({ directory, inputs })
  await put('deploy/litellm/config.yaml', 'model_list: []\n# reviewed proxy setting\n')
  const proxy = await buildContexts({ directory, inputs })
  assert.deepEqual(serviceNames.filter(name => proxy.services[name].contextDigest !== first.services[name].contextDigest), ['litellm'])
  await put('apps/api/runtime/http-policy.mjs', 'export const limit = 2\n')
  const api = await buildContexts({ directory, inputs })
  assert.notEqual(api.services.api.contextDigest, proxy.services.api.contextDigest)
  assert.equal(api.services.litellm.contextDigest, proxy.services.litellm.contextDigest)
})

test('migrations have an independent context so a migration-only change does not rebuild services', async t => {
  const { directory, put } = await fixture(t)
  const before = await buildContexts({ directory })
  await put('drizzle/202611200001_add_column.sql', 'ALTER TABLE example ADD COLUMN label varchar(100);\n')
  const after = await buildContexts({ directory })
  assert.notEqual(before.migrations.contextDigest, after.migrations.contextDigest)
  for (const name of serviceNames) assert.equal(before.services[name].contextDigest, after.services[name].contextDigest, name)
})

test('helper-only changes bind static and literal dynamic migration code without evaluating it or rebuilding services', async t => {
  const { directory, put } = await fixture(t)
  let before = await buildContexts({ directory, overlayCommit: firstSource })
  for (const file of ['scripts/migration-nested.mjs', 'scripts/migration-backfill.mjs', 'scripts/check-migrations.mjs']) {
    assert.ok(before.migrations.execution.files.includes(file), file)
    await put(file, 'export const changed = 2\n')
    const after = await buildContexts({ directory, overlayCommit: firstSource })
    assert.notEqual(after.migrations.execution.contextDigest, before.migrations.execution.contextDigest, file)
    assert.notEqual(after.migrations.contextDigest, before.migrations.contextDigest, file)
    assert.deepEqual(after.migrations.files, before.migrations.files)
    for (const name of serviceNames) assert.equal(after.services[name].contextDigest, before.services[name].contextDigest, name)
    const release = planServiceRelease(releaseManifest(before, publications(before)), releaseManifest(after, publications(after)))
    assert.equal(release.migrations.changed, true)
    assert.deepEqual(release.changedServices, [])
    before = after
  }
})

test('migration identity includes package-manager configuration, install hooks, the Node major and executable modes', async t => {
  const { directory, put, git } = await fixture(t)
  await put('.npmrc', 'ignore-scripts=true\n')
  await put('.pnpmfile.mjs', "import './scripts/migration-hook.mjs'\n")
  await put('scripts/migration-hook.mjs', 'export const hook = 1\n')
  git(['add', '.'])
  let before = await buildContexts({ directory, overlayCommit: firstSource })
  for (const file of ['.npmrc', '.pnpmfile.mjs', 'scripts/migration-hook.mjs']) assert.ok(before.migrations.execution.files.includes(file), file)
  for (const file of ['.npmrc', '.pnpmfile.mjs', 'scripts/migration-hook.mjs', '.node-version']) {
    const original = await readFile(join(directory, file), 'utf8')
    await put(file, file === '.node-version' ? '26\n' : original + (file.endsWith('.mjs') ? '// changed execution input\n' : '# changed toolchain input\n'))
    const after = await buildContexts({ directory, overlayCommit: firstSource })
    assert.notEqual(after.migrations.execution.contextDigest, before.migrations.execution.contextDigest, file)
    assert.notEqual(after.migrations.contextDigest, before.migrations.contextDigest, file)
    assert.equal(planServiceRelease(releaseManifest(before, publications(before)), releaseManifest(after, publications(after))).migrations.changed, true)
    before = after
  }
  await chmod(join(directory, 'scripts/migration-nested.mjs'), 0o755)
  const executable = await buildContexts({ directory, overlayCommit: firstSource })
  assert.notEqual(executable.migrations.execution.contextDigest, before.migrations.execution.contextDigest)
  assert.notEqual(executable.migrations.contextDigest, before.migrations.contextDigest)
})

test('whole manifests, the workspace file, patches and unrelated lockfile entries are not migration inputs', async t => {
  const { directory, put, git } = await fixture(t)
  const before = await buildContexts({ directory, overlayCommit: firstSource })
  assert.deepEqual(before.migrations.execution.files, [...migrationRoots, 'scripts/migration-backfill.mjs',
    'scripts/migration-helper.mjs', 'scripts/migration-nested.mjs'].sort())
  await put('package.json', '{"private":true,"dependencies":{"virtua":"0.48.6"}}\n')
  await put('pnpm-workspace.yaml', "packages: ['apps/*']\n")
  await put('apps/frontend/package.json', '{"name":"frontend","dependencies":{"virtua":"0.48.6"}}\n')
  await put('patches/virtua@0.48.6.patch', 'reviewed UI patch\n')
  await put('pnpm-lock.yaml', 'lockfileVersion: 9.0\n\npatchedDependencies:\n  virtua@0.48.6:\n    hash: abc\n    path: patches/virtua@0.48.6.patch\n')
  await put('.node-version', '24.11.1\n')
  git(['add', '.'])
  const after = await buildContexts({ directory, overlayCommit: firstSource })
  assert.deepEqual(after.migrations, before.migrations)
})

test('an unrelated UI dependency keeps the identity while any change to what pg installs changes it', async t => {
  const { put, context } = await runtimeContext(t)
  const before = await context()
  assert.deepEqual(before.execution.runtime.imports, [{ importer: '.', key: 'pg@8.23.1', name: 'pg' }])
  assert.deepEqual(before.execution.runtime.packages.map(entry => entry.key),
    ['pg-cloudflare@1.4.1', 'pg-pool@3.14.0(pg@8.23.1)', 'pg-protocol@1.16.1', 'pg@8.23.1'])
  assert.equal(before.execution.runtime.nodeMajor, 24)
  assert.equal(before.execution.contextDigest, crossCheck.execution)
  assert.equal(before.contextDigest, crossCheck.migrations)

  await put('pnpm-lock.yaml', lockfile(unrelatedDependency))
  await put('apps/frontend/package.json', '{"name":"frontend","dependencies":{"react":"19.3.1","virtua":"0.48.6"}}\n')
  await put('package.json', '{"type":"module","dependencies":{"pg":"8.23.1"},"devDependencies":{"@pierre/trees":"1.0.0"}}\n')
  await put('.node-version', '24.11.1\n')
  assert.deepEqual(await context(), before)

  for (const [label, text] of [
    ['pg version', lockfile({ pg: '8.23.2' })],
    ['pg patch', lockfile({ pgRef: '8.23.1(patch_hash=4f2a)' })],
    ['pg integrity', lockfile({ integrities: { 'pg@8.23.1': integrity('a different pg tarball') } })],
    ['transitive version', lockfile({ protocol: '1.16.2' })],
    ['transitive integrity', lockfile({ integrities: { 'pg-protocol@1.16.1': integrity('a different protocol tarball') } })],
    ['optional transitive integrity', lockfile({ integrities: { 'pg-cloudflare@1.4.1': integrity('another') } })],
  ]) {
    await put('pnpm-lock.yaml', text)
    const after = await context()
    assert.notEqual(after.execution.contextDigest, before.execution.contextDigest, label)
    assert.notEqual(after.contextDigest, before.contextDigest, label)
  }
  await put('pnpm-lock.yaml', lockfile())
  await put('.node-version', '26\n')
  assert.notEqual((await context()).execution.contextDigest, before.execution.contextDigest)
  await put('.node-version', '24\n')
  await put('scripts/migration-helper.mjs', runtimeFixture['scripts/migration-helper.mjs'] + 'export const changed = 1;\n')
  assert.notEqual((await context()).execution.contextDigest, before.execution.contextDigest)
})

test('a migration package outside the registry, without integrity or outside the reviewed lockfile subset fails closed', async t => {
  const { put, context } = await runtimeContext(t)
  const base = lockfile()
  for (const [label, text] of [
    ['missing importer entry', base.replace('      pg:\n        specifier: 8.23.1\n        version: 8.23.1\n', '')],
    ['workspace link', base.replace('version: 8.23.1\n\n  apps', 'version: link:packages/pg\n\n  apps')],
    ['file dependency', base.replace('version: 8.23.1\n\n  apps', 'version: file:vendor/pg\n\n  apps')],
    ['git dependency', base.replace('version: 8.23.1\n\n  apps', 'version: git+https://example.invalid/pg.git#abc\n\n  apps')],
    ['tarball dependency', base.replace('version: 8.23.1\n\n  apps', 'version: https://example.invalid/pg.tgz\n\n  apps')],
    ['tarball resolution', base.replace(`{integrity: ${integrity('pg@8.23.1')}}`, `{integrity: ${integrity('pg@8.23.1')}, tarball: https://example.invalid/pg.tgz}`)],
    ['missing integrity', base.replace(`{integrity: ${integrity('pg-protocol@1.16.1')}}`, '{directory: vendor/pg-protocol}')],
    ['weak integrity', base.replace(integrity('pg-protocol@1.16.1'), 'sha1-' + createHash('sha1').update('x').digest('base64'))],
    ['missing transitive snapshot', base.replace('  pg-protocol@1.16.1: {}\n', '')],
    ['missing transitive package', base.replace(`  pg-protocol@1.16.1:\n    resolution: {integrity: ${integrity('pg-protocol@1.16.1')}}\n`, '')],
    ['unknown snapshot field', base.replace('  pg-protocol@1.16.1: {}', '  pg-protocol@1.16.1:\n    id: unreviewed')],
    ['older lockfile', base.replace("lockfileVersion: '9.0'", "lockfileVersion: '6.0'")],
    ['comment', base.replace('  pg-protocol@1.16.1: {}', '  pg-protocol@1.16.1: {} # note')],
    ['anchor', base.replace('  pg-protocol@1.16.1: {}', '  pg-protocol@1.16.1: &protocol {}')],
    ['tab', base.replace('  pg-protocol@1.16.1: {}', '\tpg-protocol@1.16.1: {}')],
    ['duplicate key', base + '\n  pg-protocol@1.16.1: {}\n'],
    ['double quotes', base.replace("lockfileVersion: '9.0'", 'lockfileVersion: "9.0"')],
    ['carriage return', base.replaceAll('\n', '\r\n')],
  ]) {
    await put('pnpm-lock.yaml', text)
    await assert.rejects(context(), /registry package|pnpm lockfile v9/, label)
  }
  await put('pnpm-lock.yaml', base)
  await put('.node-version', 'lts/jod\n')
  await assert.rejects(context(), /Node declaration/)
})

test('the lockfile reader returns YAML failsafe values and refuses constructs it does not model', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(readLockfile(lockfile(unrelatedDependency)).snapshots['pg@8.23.1'])),
    { dependencies: { 'pg-pool': '3.14.0(pg@8.23.1)', 'pg-protocol': '1.16.1' }, optionalDependencies: { 'pg-cloudflare': '1.4.1' } })
  assert.deepEqual(JSON.parse(JSON.stringify(readLockfile("a:\n  - 'b'\n  - c\nd: [e, 'f, g']\n'h''i': {j: 'k: l', m: true}\n"))),
    { a: ['b', 'c'], d: ['e', 'f, g'], "h'i": { j: 'k: l', m: 'true' } })
  for (const text of ['a: |\n  b\n', 'a: *b\n', 'a: !tag b\n', 'a:\n', 'a: b\n   c: d\n', '- a\n', '---\na: b\n', 'a: {b: {c: d}}\n', 'a: b \n'])
    assert.throws(() => readLockfile(text), /pnpm lockfile v9 subset/, JSON.stringify(text))
})

test('computed migration imports, missing files, undeclared external modules and import escapes fail closed', async t => {
  const { directory, put } = await fixture(t)
  for (const source of [
    "await import(target)", "await import('./migration-' + 'backfill.mjs')", "await import(`./migration-backfill.mjs`)",
    "await import /* guarded comment */ (target)", "await import('./migration-backfill.mjs', {})",
    "await import('./migration-\\u0062ackfill.mjs')", "await import('./missing.mjs')", "await import('../outside.mjs?extra')",
    "await import('../../outside.mjs')", "await import('file:///tmp/private.mjs')", "await import('unknown-dependency')",
    "require('./migration-backfill.mjs')", "await import.meta.resolve('./migration-backfill.mjs')",
    "import {createRequire} from 'node:module'", "eval('load code')", "new Function('load code')",
    "import value from './migration-helper.mjs' with {type:'json'}", "import source value from './migration-helper.mjs'",
  ]) {
    await put('scripts/migrate.mjs', source + '\n')
    await assert.rejects(buildContexts({ directory }), undefined, source)
  }
  await put('scripts/untracked.mjs', 'export const value = 1\n')
  await put('scripts/migrate.mjs', "await import('./untracked.mjs')\n")
  await assert.rejects(buildContexts({ directory }), /Untracked or escaping/)
})

test('migration imports in template expressions and after comments cannot escape the execution identity', async t => {
  const { directory, put } = await fixture(t)
  await put('scripts/migrate.mjs', "export const value = `${await import /* comment */ ( /* argument */ './migration-backfill.mjs' /* end */ )}`\n")
  const before = await buildContexts({ directory })
  assert.ok(before.migrations.execution.files.includes('scripts/migration-backfill.mjs'))
  await put('scripts/migration-backfill.mjs', 'export const backfill = 2\n')
  assert.notEqual((await buildContexts({ directory })).migrations.contextDigest, before.migrations.contextDigest)
  await put('scripts/migrate.mjs', 'export const value = `${await import(target)}`\n')
  await assert.rejects(buildContexts({ directory }), /one literal path/)
})

test('every JavaScript line terminator preserves imports after a line comment', async t => {
  const { directory, put } = await fixture(t)
  for (const ending of ['\n', '\r', '\u2028', '\u2029']) {
    await put('scripts/migrate.mjs', `await import // comment${ending}('./migration-backfill.mjs');\n`)
    const context = await buildContexts({ directory })
    assert.ok(context.migrations.execution.files.includes('scripts/migration-backfill.mjs'), JSON.stringify(ending))
  }
})

test('multiline static imports and re-exports retain the same closure on supported Node parsers', async t => {
  const { directory, put } = await fixture(t)
  await put('scripts/migrate.mjs', "import\n { value }\n from './migration-helper.mjs'\nexport { backfill } from './migration-backfill.mjs'\n")
  const context = await buildContexts({ directory })
  for (const file of ['scripts/migration-helper.mjs', 'scripts/migration-nested.mjs', 'scripts/migration-backfill.mjs']) {
    assert.ok(context.migrations.execution.files.includes(file), file)
  }
})

test('migration execution inputs reject file and parent symlinks and an incomplete SQL source snapshot', async t => {
  const { directory, put, git, inputs } = await fixture(t)
  await rm(join(directory, 'scripts/migration-nested.mjs'))
  await symlink('migration-backfill.mjs', join(directory, 'scripts/migration-nested.mjs'))
  await assert.rejects(buildContexts({ directory }), /regular files/)
  await rm(join(directory, 'scripts/migration-nested.mjs'))
  await put('scripts/migration-nested.mjs', 'export const value = 1\n')
  await put('scripts/nested/helper.mjs', 'export const nested = 1\n')
  await put('scripts/migrate.mjs', "import './nested/helper.mjs'\n")
  git(['add', '.'])
  await rename(join(directory, 'scripts/nested'), join(directory, 'scripts/actual'))
  await symlink('actual', join(directory, 'scripts/nested'))
  await assert.rejects(buildContexts({ directory }), /parent must not be a symbolic link/)
  await rm(join(directory, 'scripts/nested'))
  await rename(join(directory, 'scripts/actual'), join(directory, 'scripts/nested'))
  inputs.migrations = ['drizzle/absent.sql']
  await assert.rejects(buildContexts({ directory, inputs }), /complete source snapshot/)
})

test('the checked-in migration execution identity contains the actual runner, checker, helper closure and pg runtime', async () => {
  const context = await buildContexts()
  for (const file of [...migrationRoots,
    'scripts/bot-environment-backfill.mjs', 'scripts/task-workspace-evidence.mjs', 'scripts/preview-database-url.mjs',
    'scripts/integration-migration-history.mjs']) {
    assert.ok(context.migrations.execution.files.includes(file), file)
  }
  for (const file of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.node-version', 'patches/@workflow__world-postgres@5.4.1.patch'])
    assert.ok(!context.migrations.execution.files.includes(file), file)
  assert.equal(context.migrations.version, 3)
  const { runtime } = context.migrations.execution
  assert.deepEqual(runtime.imports.map(entry => [entry.importer, entry.name]), [['.', 'pg']])
  assert.ok(runtime.packages.some(entry => entry.key === runtime.imports[0].key))
  assert.ok(!runtime.packages.some(entry => /^(?:virtua|react|next|@tiptap\/|@pierre\/)/.test(entry.key)))
  assert.equal(runtime.nodeMajor, Number((await readFile(new URL('../../.node-version', import.meta.url), 'utf8')).trim().split('.')[0]))
  assert.deepEqual(context.migrations.execution.files, [...new Set(context.migrations.execution.files)].sort())
})

test('removing an imported path from the declared inputs fails coverage at that import', async t => {
  const { directory, inputs } = await fixture(t)
  assert.deepEqual(await assertInputCoverage({ directory, inputs }), { services: 6 })
  inputs.services.eve.groups = []
  await assert.rejects(assertInputCoverage({ directory, inputs }), error => {
    assert.match(error.message, /"service":"eve","importer":"eve\/index.mjs","imported":"shared\/value.mjs"/)
    return true
  })
})

test('the checked-in service entries cover their current transitive repository imports', async () => {
  assert.deepEqual(await assertInputCoverage(), { services: 6 })
  for (const file of ['deployment-id.mjs', 'node-native-delivery-receipt.mjs']) {
    const inputs = await readBuildInputs()
    const path = 'packages/protocol/src/' + file
    inputs.services.world.paths = inputs.services.world.paths.filter(input => input !== path)
    await assert.rejects(assertInputCoverage({ inputs }), e =>
      e.message.includes('"service":"world"') && e.message.includes('"imported":' + JSON.stringify(path)))
  }
})

test('a repeated release reuses all original immutable artifacts and source receipts', () => {
  const initial = plan(), first = releaseManifest(initial, publications(initial))
  const next = releaseManifest({ ...initial, sourceCommit: secondSource }, {}, first)
  assert.equal(next.sourceCommit, secondSource)
  for (const name of serviceNames) {
    assert.equal(next.services[name].reused, true)
    assert.equal(next.services[name].sourceCommit, firstSource)
    assert.deepEqual(next.services[name].build, build)
    assert.equal(next.services[name].overlayCommit, ['api', 'web'].includes(name) ? firstSource : null)
    assert.equal(next.services[name].digest, first.services[name].digest)
  }
})

test('a single service change requires one new artifact; missing publication fails closed', () => {
  const initial = plan(), first = releaseManifest(initial, publications(initial))
  const next = { ...plan({ litellm: digest('8') }), sourceCommit: secondSource }
  assert.throws(() => releaseManifest(next, {}, first), /No published artifact for changed service: litellm/)
  const published = publications(next)
  published.litellm.imageDigest = digest('9')
  published.litellm.image = 'registry.cloudflare.com/' + 'c'.repeat(32) + '/mikka-litellm@' + digest('9')
  const release = releaseManifest(next, { litellm: published.litellm }, first)
  assert.deepEqual(serviceNames.filter(name => !release.services[name].reused), ['litellm'])
  assert.notEqual(release.services.litellm.digest, first.services.litellm.digest)
  for (const name of serviceNames.filter(name => name !== 'litellm')) assert.equal(release.services[name].digest, first.services[name].digest)
})

test('worker bytes participate in deployment identity even when a container image is unchanged', () => {
  const before = { imageDigest: digest('1'), artifacts: { worker: { digest: digest('2'), path: 'worker.mjs' } } }
  const after = { ...before, artifacts: { worker: { digest: digest('3'), path: 'worker.mjs' } } }
  assert.notEqual(serviceDigest(before), serviceDigest(after))
  assert.equal(serviceDigest(before), serviceDigest({ ...before, sourceCommit: secondSource, reused: true, build: { ...build, runId: '999' } }))
  // Captured from the pre-runtime identity; historical receipts keep these exact bytes.
  assert.equal(serviceDigest(before), 'sha256:912f7a9878230d787ab2d84e271159c502bc8c0b5195548577642ca20cbca293')
  assert.equal(serviceDigest({ artifacts: before.artifacts }), 'sha256:5ee6f9a16462bb5001cf9e5abdd86078f3630e0c7e4b0eb223d6a5cec5af9bc5')
})

test('a LiteLLM Worker runtime declaration has a canonical v2 identity without changing its input', () => {
  const initial = plan(), published = publications(initial), service = published.litellm
  service.workerRuntime = workerRuntime(service)
  const original = structuredClone(service)
  const expected = 'sha256:735d5063c537bd6fc66e4373ef6c1a743a4c54dd25a36e9a312740a0fcc624b2'
  assert.equal(serviceDigest(service), expected)
  assert.deepEqual(service, original)
  const reordered = structuredClone(service)
  reordered.workerRuntime = Object.fromEntries(Object.entries(reordered.workerRuntime).reverse())
  reordered.workerRuntime.workerArtifact = Object.fromEntries(Object.entries(reordered.workerRuntime.workerArtifact).reverse())
  assert.equal(serviceDigest(reordered), expected)
  assert.equal(serviceDigest({ ...service, reused: true, build: { ...build, runId: '999', artifactId: '999' } }), expected)
  for (const mutate of [
    value => { value.workerRuntime.compatibilityDate = '2026-11-02' },
    value => { value.workerRuntime.compatibilityFlags = [] },
    value => { value.workerRuntime.compatibilityFlags = ['enable_request_signal', 'nodejs_compat'] },
    value => { value.sourceCommit = secondSource; value.workerRuntime.sourceCommit = secondSource },
    value => { value.artifacts.worker.digest = digest('8'); value.workerRuntime.workerArtifact.digest = digest('8') },
  ]) {
    const changed = structuredClone(service); mutate(changed)
    assert.notEqual(serviceDigest(changed), expected)
  }
  const leapDay = structuredClone(service)
  leapDay.workerRuntime.compatibilityDate = '2028-02-29'
  assert.match(serviceDigest(leapDay), /^sha256:[a-f0-9]{64}$/)
  const first = releaseManifest(initial, published), before = JSON.stringify(first)
  const next = releaseManifest({ ...initial, sourceCommit: secondSource }, {}, first)
  assert.equal(next.sourceCommit, secondSource)
  assert.equal(next.services.litellm.sourceCommit, firstSource)
  assert.equal(next.services.litellm.digest, expected)
  assert.deepEqual(next.services.litellm.workerRuntime, service.workerRuntime)
  assert.deepEqual(next.services.litellm.build, build)
  assert.equal(validateHistoricalReleaseManifest(first), first)
  assert.equal(JSON.stringify(first), before)
  const relabeled = structuredClone(next)
  relabeled.services.litellm.workerRuntime.sourceCommit = secondSource
  assert.throws(() => validateReleaseManifest(relabeled), /Worker runtime/)
})

test('a present Worker runtime must have the complete supported shape and original artifact identity', async t => {
  const service = releaseManifest(plan(), publications(plan())).services.litellm
  service.workerRuntime = workerRuntime(service)
  service.digest = serviceDigest(service)
  const cases = [
    ['null', value => { value.workerRuntime = null }],
    ['undefined', value => { value.workerRuntime = undefined }],
    ['array', value => { value.workerRuntime = [] }],
    ['string', value => { value.workerRuntime = 'runtime' }],
    ['unknown version', value => { value.workerRuntime.version = 2 }],
    ['string version', value => { value.workerRuntime.version = '1' }],
    ['missing field', value => { delete value.workerRuntime.compatibilityFlags }],
    ['extra field', value => { value.workerRuntime.extra = 'unexpected' }],
    ['wrong service', value => { value.workerRuntime.service = 'api' }],
    ['wrong original receipt service', value => { value.service = 'api' }],
    ['wrong source', value => { value.workerRuntime.sourceCommit = secondSource }],
    ['invalid source', value => { value.workerRuntime.sourceCommit = 'main' }],
    ['null artifact', value => { value.workerRuntime.workerArtifact = null }],
    ['artifact array', value => { value.workerRuntime.workerArtifact = [] }],
    ['artifact extra field', value => { value.workerRuntime.workerArtifact.extra = true }],
    ['artifact missing field', value => { delete value.workerRuntime.workerArtifact.digest }],
    ['wrong artifact name', value => { value.workerRuntime.workerArtifact.name = 'routes' }],
    ['wrong artifact path', value => { value.workerRuntime.workerArtifact.path = 'workers/api-ingress.mjs' }],
    ['wrong artifact digest', value => { value.workerRuntime.workerArtifact.digest = digest('8') }],
    ['renamed artifact on both sides', value => { value.artifacts.worker.path = value.workerRuntime.workerArtifact.path = 'other.mjs' }],
    ['missing artifact', value => { delete value.artifacts.worker }],
    ['date type', value => { value.workerRuntime.compatibilityDate = 20261101 }],
    ['short date', value => { value.workerRuntime.compatibilityDate = '2026-11-1' }],
    ['impossible date', value => { value.workerRuntime.compatibilityDate = '2026-02-29' }],
    ['invalid month', value => { value.workerRuntime.compatibilityDate = '2026-13-01' }],
    ['date with time', value => { value.workerRuntime.compatibilityDate = '2026-11-01T00:00:00Z' }],
    ['flags type', value => { value.workerRuntime.compatibilityFlags = 'nodejs_compat' }],
    ['null flags', value => { value.workerRuntime.compatibilityFlags = null }],
    ['non-string flag', value => { value.workerRuntime.compatibilityFlags = [1] }],
    ['empty flag', value => { value.workerRuntime.compatibilityFlags = [''] }],
    ['uppercase flag', value => { value.workerRuntime.compatibilityFlags = ['Nodejs_compat'] }],
    ['punctuation flag', value => { value.workerRuntime.compatibilityFlags = ['nodejs-compat'] }],
    ['duplicate flag', value => { value.workerRuntime.compatibilityFlags.push('nodejs_compat') }],
    ['unsorted flags', value => { value.workerRuntime.compatibilityFlags.push('enable_request_signal') }],
    ['long flag', value => { value.workerRuntime.compatibilityFlags = ['a'.repeat(97)] }],
    ['too many flags', value => { value.workerRuntime.compatibilityFlags = Array.from({ length: 65 }, (_, i) => 'flag_' + String(i).padStart(2, '0')) }],
  ]
  for (const [label, mutate] of cases) await t.test(label, () => {
    const altered = structuredClone(service); mutate(altered)
    assert.throws(() => serviceDigest(altered), /Worker runtime/)
    assert.throws(() => validateServiceManifest('litellm', altered), /Worker runtime/)
  })
})

test('unsupported services and corrupt historical runtime declarations cannot use the legacy path', () => {
  const initial = releaseManifest(plan(), publications(plan())), original = JSON.stringify(initial)
  for (const name of serviceNames.filter(name => name !== 'litellm')) {
    const altered = structuredClone(initial)
    altered.services[name].workerRuntime = workerRuntime(altered.services.litellm)
    assert.throws(() => validateReleaseManifest(altered), /Worker runtime/)
    assert.throws(() => validateHistoricalReleaseManifest(altered), /Worker runtime/)
  }
  for (const value of [null, undefined, { version: 2 }]) {
    const altered = structuredClone(initial)
    altered.services.litellm.workerRuntime = value
    assert.throws(() => validateHistoricalReleaseManifest(altered), /Worker runtime/)
  }
  assert.equal(validateHistoricalReleaseManifest(initial), initial)
  assert.equal(JSON.stringify(initial), original)
})

test('invalid Worker runtime fields do not appear in diagnostic messages', () => {
  const service = publications(plan()).litellm, canary = 'runtime-unknown-field-secret-canary'
  service.workerRuntime = { ...workerRuntime(service), [canary]: canary }
  assert.throws(() => serviceDigest(service), error => {
    assert.match(error.message, /Worker runtime/)
    assert.equal(error.stack.includes(canary), false)
    return true
  })
})

test('a manifest rejects mutable image references, traversal, and forged artifact digests', () => {
  const initial = plan(), release = releaseManifest(initial, publications(initial))
  for (const mutate of [
    value => { value.services.litellm.image = 'registry.cloudflare.com/' + 'c'.repeat(32) + '/mikka-litellm:latest' },
    value => { value.services.api.artifacts.worker.path = '../private/token' },
    value => { value.services.eve.digest = digest('f') },
    value => { value.services.task.build.artifactId = '' },
    value => { value.services.web.overlayCommit = null },
  ]) {
    const altered = structuredClone(release); mutate(altered)
    assert.throws(() => validateReleaseManifest(altered))
  }
})

test('new releases require complete v3 migration identity while v2 and older receipts remain readable', () => {
  const initial = plan(), release = releaseManifest(initial, publications(initial))
  const old = structuredClone(release)
  delete old.migrations.version
  delete old.migrations.execution
  const v2 = structuredClone(release)
  v2.migrations.version = 2
  delete v2.migrations.execution.runtime
  v2.migrations.execution.files = [...migrationRoots, '.node-version', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'].sort()
  for (const historical of [old, v2]) {
    const original = structuredClone(historical)
    assert.equal(validateHistoricalReleaseManifest(historical), historical)
    assert.throws(() => validateReleaseManifest(historical), /execution identity v3/)
    assert.throws(() => releaseManifest({ ...initial, migrations: historical.migrations }, publications(initial)), /execution identity v3/)
    const next = releaseManifest({ ...initial, sourceCommit: secondSource }, {}, historical)
    assert.equal(next.migrations.version, 3)
    assert.equal(planServiceRelease(historical, next).migrations.changed, true)
    assert.deepEqual(historical, original)
  }
  assert.throws(() => validateHistoricalMigrations({ ...v2.migrations, execution: { ...v2.migrations.execution, files: [...migrationRoots].sort() } }))
  const withPackages = structuredClone(release)
  withPackages.migrations.execution.runtime = { imports: [{ importer: '.', key: 'pg@8.23.1', name: 'pg' }], lockfileVersion: '9.0', nodeMajor: 24,
    packages: [{ dependencies: [['pg-protocol', 'pg-protocol@1.16.1']], integrity: integrity('pg@8.23.1'), key: 'pg@8.23.1', optionalDependencies: [] },
      { dependencies: [], integrity: integrity('pg-protocol@1.16.1'), key: 'pg-protocol@1.16.1', optionalDependencies: [] }].sort((a, b) => a.key < b.key ? -1 : 1) }
  assert.equal(validateReleaseManifest(withPackages), withPackages)
  for (const mutate of [
    value => { delete value.migrations.execution },
    value => { value.migrations.version = 2 },
    value => { value.migrations.unknown = true },
    value => { value.migrations.execution.entrypoint = 'scripts/other.mjs' },
    value => { value.migrations.execution.files = [] },
    value => { value.migrations.execution.files.push('scripts/migrate.mjs') },
    value => { value.migrations.execution.files.reverse() },
    value => { value.migrations.execution.files = value.migrations.execution.files.filter(file => file !== 'scripts/migrate.mjs') },
    value => { value.migrations.execution.files.push('../private/token') },
    value => { value.migrations.execution.files.push('pnpm-lock.yaml'); value.migrations.execution.files.sort() },
    value => { delete value.migrations.execution.runtime },
    value => { value.migrations.execution.runtime.nodeMajor = '24' },
    value => { value.migrations.execution.runtime.lockfileVersion = '6.0' },
    value => { value.migrations.execution.runtime.extra = true },
    value => { value.migrations.execution.runtime.packages[0].integrity = 'sha1-abc=' },
    value => { value.migrations.execution.runtime.packages.reverse() },
    value => { value.migrations.execution.runtime.packages[0].dependencies.push(['ghost', 'ghost@1.0.0']) },
    value => { value.migrations.execution.runtime.packages.push({ dependencies: [], integrity: integrity('virtua@0.48.6'), key: 'virtua@0.48.6', optionalDependencies: [] }) },
    value => { value.migrations.execution.runtime.imports[0].name = 'virtua' },
    value => { value.migrations.execution.runtime.imports[0].key = 'pg@9.0.0' },
    value => { value.migrations.files.push(value.migrations.files[0]) },
  ]) {
    const altered = structuredClone(withPackages); mutate(altered)
    assert.throws(() => validateReleaseManifest(altered), undefined, mutate.toString())
  }
})

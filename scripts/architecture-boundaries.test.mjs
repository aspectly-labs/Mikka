import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import {
  ARCHITECTURE_BASELINE_PATH,
  analyzeArchitectureBoundaries,
  auditArchitectureBoundaries,
  buildShrunkArchitectureBaseline,
  importSpecifiers,
  resolvePackageExport,
} from './architecture-boundaries.mjs'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'mikka-architecture-boundaries-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  execFileSync('git', ['init', '-q'], { cwd: root })
  const write = (file, source) => {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), source)
  }
  write('package.json', JSON.stringify({ name: 'root-app', private: true, dependencies: { '@test/shared': 'workspace:*' } }))
  write('packages/shared/package.json', JSON.stringify({
    name: '@test/shared', private: true,
    exports: { '.': './src/index.ts', './public': './src/public.ts' },
  }))
  write('packages/shared/src/index.ts', "export { sharedValue } from './public'\n")
  write('packages/shared/src/public.ts', 'export const sharedValue = 1\n')
  write('packages/consumer/package.json', JSON.stringify({
    name: '@test/consumer', private: true,
    dependencies: { '@test/shared': 'workspace:*' },
  }))
  write('packages/consumer/src/index.ts', "import { sharedValue } from '@test/shared/public'\nexport const consumerValue = sharedValue\n")
  return { root, write }
}

test('the current repository architecture boundary ledger has zero new violations and zero stale entries', () => {
  const result = auditArchitectureBoundaries()
  assert.deepEqual(result.findings, [])
  assert.deepEqual(result.stale, [])
})

test('static imports, re-exports, dynamic imports and require calls are all parsed', () => {
  const found = importSpecifiers('x.ts', `
import a from './a'
export { b } from './b'
const c = await import('./c')
const d = require('./d')
function hoisted() { return lateRequire('./before-declaration') }
const localRequire = createRequire(import.meta.url)
const lateRequire = createRequire(import.meta.url)
const e = localRequire('./e')
const f = createRequire(import.meta.url)('./f')
`)
  assert.deepEqual(found.map(item => [item.spec, item.kind]), [
    ['./a', 'import'], ['./b', 'export'], ['./c', 'dynamic-import'], ['./d', 'require'], ['./before-declaration', 'require'], ['./e', 'require'], ['./f', 'require'],
  ])
})

test('createRequire relative resolution follows only a proven local factory base', () => {
  const found = importSpecifiers('apps/desktop/scripts/install.mjs', `
const localFactory = createRequire(new URL('../package.json', import.meta.url))
const local = localFactory('./package.json')
const externalFactory = createRequire(require.resolve('electron/package.json'))
const external = externalFactory('./package.json')
const directoryFactory = createRequire(new URL('./fixtures/', import.meta.url))
const insideDirectory = directoryFactory('./asset.json')
`)
  assert.equal(found.find(item => item.spec === './package.json' && item.baseFile !== null)?.baseFile, 'apps/desktop/package.json')
  assert.equal(found.filter(item => item.spec === './package.json').at(-1)?.baseFile, null)
  assert.equal(found.find(item => item.spec === './asset.json')?.baseFile, 'apps/desktop/scripts/fixtures/')
})

test('a createRequire alias cannot hide a cross-package require boundary violation', t => {
  const f = fixture(t)
  f.write('packages/consumer/src/index.ts', `
import { createRequire } from 'node:module'
const packageRequire = createRequire(import.meta.url)
const hidden = packageRequire('../../shared/src/public')
export const consumerValue = hidden
`)
  const result = auditArchitectureBoundaries(f.root, { relativePackageBoundary: [], forbiddenDependencyDirection: [], cyclicPackageEdges: [] })
  assert.ok(result.findings.some(finding => finding.rule === 'architecture/relative-package-boundary' && finding.spec === '../../shared/src/public'))
})

test('a directory-rooted createRequire alias cannot hide a cross-package require boundary violation', t => {
  const f = fixture(t)
  f.write('packages/consumer/src/index.ts', `
import { createRequire } from 'node:module'
const fixtureRequire = createRequire(new URL('./fixture-root/', import.meta.url))
const hidden = fixtureRequire('../../../shared/src/public')
export const consumerValue = hidden
`)
  const result = auditArchitectureBoundaries(f.root, { relativePackageBoundary: [], forbiddenDependencyDirection: [], cyclicPackageEdges: [] })
  assert.ok(result.findings.some(finding => finding.rule === 'architecture/relative-package-boundary' && finding.spec === '../../../shared/src/public'))
})

test('a legal exported package import with a declared workspace dependency passes', t => {
  const f = fixture(t)
  const result = auditArchitectureBoundaries(f.root, { relativePackageBoundary: [], forbiddenDependencyDirection: [], cyclicPackageEdges: [] })
  assert.deepEqual(result.findings, [])
  assert.deepEqual(result.stale, [])
})

test('a package import must be declared by the importing package manifest', t => {
  const f = fixture(t)
  f.write('packages/consumer/package.json', JSON.stringify({ name: '@test/consumer', private: true }))
  const result = auditArchitectureBoundaries(f.root, { relativePackageBoundary: [], forbiddenDependencyDirection: [], cyclicPackageEdges: [] })
  assert.ok(result.findings.some(finding => finding.rule === 'architecture/missing-workspace-dependency' && finding.package === '@test/shared'))
})

test('a package import cannot bypass or miss the owning package exports map', t => {
  const f = fixture(t)
  f.write('packages/consumer/src/index.ts', "import { hidden } from '@test/shared/internal'\n")
  const result = auditArchitectureBoundaries(f.root, { relativePackageBoundary: [], forbiddenDependencyDirection: [], cyclicPackageEdges: [] })
  assert.ok(result.findings.some(finding => finding.rule === 'architecture/undeclared-package-export' && finding.spec === '@test/shared/internal'))
})

test('public package export targets must stay inside the owner and resolve even when nothing imports them yet', t => {
  const f = fixture(t)
  f.write('packages/shared/package.json', JSON.stringify({
    name: '@test/shared', private: true,
    exports: {
      '.': './src/index.ts',
      './missing': './src/missing.ts',
      './escape': './../consumer/src/index.ts',
      './absolute': '/tmp/shared.ts',
      './bare': 'src/index.ts',
    },
  }))
  const result = auditArchitectureBoundaries(f.root, { relativePackageBoundary: [], forbiddenDependencyDirection: [], cyclicPackageEdges: [] }, { targetBaseline: undefined })
  assert.ok(result.findings.some(finding => finding.rule === 'architecture/export-target-missing' && finding.key === './missing'))
  assert.ok(result.findings.some(finding => finding.rule === 'architecture/export-target-escapes-package' && finding.key === './escape'))
  assert.ok(result.findings.some(finding => finding.rule === 'architecture/export-target-escapes-package' && finding.key === './absolute'))
  assert.ok(result.findings.some(finding => finding.rule === 'architecture/export-target-invalid' && finding.key === './bare'))
})

test('string shorthand package exports are validated as public visibility targets', t => {
  const f = fixture(t)
  f.write('packages/shared/package.json', JSON.stringify({ name: '@test/shared', private: true, exports: './src/missing.ts' }))
  const result = auditArchitectureBoundaries(f.root, { relativePackageBoundary: [], forbiddenDependencyDirection: [], cyclicPackageEdges: [] }, { targetBaseline: undefined })
  assert.ok(result.findings.some(finding => finding.rule === 'architecture/export-target-missing' && finding.key === '.'))

  f.write('packages/shared/src/missing.ts', 'export const shorthand = 1\n')
  const repaired = auditArchitectureBoundaries(f.root, { relativePackageBoundary: [], forbiddenDependencyDirection: [], cyclicPackageEdges: [] }, { targetBaseline: undefined })
  assert.equal(repaired.findings.filter(finding => finding.rule === 'architecture/export-target-missing').length, 0)
})

test('relative and alias imports cannot bypass package public interfaces, and the ratchet is shrink-only', t => {
  const f = fixture(t)
  f.write('packages/consumer/src/index.ts', "import { sharedValue } from '../../shared/src/public'\nexport * from '@/packages/shared/src/public'\n")
  const analysis = analyzeArchitectureBoundaries(f.root)
  assert.equal(analysis.relative.length, 2)
  const first = analysis.relative[0]
  const baseline = {
    relativePackageBoundary: [{ file: first.file, importer: first.importer, target: first.target, spec: first.spec, access: first.access, count: 1 }],
    forbiddenDependencyDirection: [], cyclicPackageEdges: [],
  }
  const result = auditArchitectureBoundaries(f.root, baseline)
  assert.equal(result.findings.filter(finding => finding.rule === 'architecture/relative-package-boundary').length, 1)
  assert.equal(result.stale.length, 0)
  f.write('packages/consumer/src/index.ts', 'export const clean = true\n')
  const stale = auditArchitectureBoundaries(f.root, baseline)
  assert.ok(stale.stale.some(line => line.includes('stale relative-package boundary baseline entry')))
})

test('shared packages cannot reverse-depend on root application implementation', t => {
  const f = fixture(t)
  f.write('lib/root-implementation.ts', 'export const rootValue = 1\n')
  f.write('packages/shared/src/public.ts', "import { rootValue } from '../../../lib/root-implementation'\nexport const sharedValue = rootValue\n")
  const result = auditArchitectureBoundaries(f.root, { relativePackageBoundary: [], forbiddenDependencyDirection: [], cyclicPackageEdges: [] })
  assert.ok(result.findings.some(finding => finding.rule === 'architecture/forbidden-dependency-direction' && finding.target === '<root>'))
})

test('shared packages cannot depend on application or deployment units even through public exports', t => {
  const f = fixture(t)
  f.write('cloudflare/worker/package.json', JSON.stringify({
    name: '@test/worker', private: true,
    exports: { '.': './index.mjs' },
  }))
  f.write('cloudflare/worker/index.mjs', 'export const workerValue = 1\n')
  f.write('apps/web/package.json', JSON.stringify({
    name: '@test/web-app', private: true,
    exports: { '.': './src/index.ts' },
  }))
  f.write('apps/web/src/index.ts', 'export const webValue = 1\n')
  f.write('packages/shared/package.json', JSON.stringify({
    name: '@test/shared', private: true,
    dependencies: { '@test/worker': 'workspace:*', '@test/web-app': 'workspace:*' },
    exports: { '.': './src/index.ts', './public': './src/public.ts' },
  }))
  f.write('packages/shared/src/public.ts', "import { workerValue } from '@test/worker'\nimport { webValue } from '@test/web-app'\nexport const sharedValue = workerValue + webValue\n")
  const result = auditArchitectureBoundaries(f.root, { relativePackageBoundary: [], forbiddenDependencyDirection: [], cyclicPackageEdges: [] }, { targetBaseline: undefined })
  assert.ok(result.findings.some(finding => finding.rule === 'architecture/forbidden-dependency-direction' && finding.target === 'cloudflare/worker'))
  assert.ok(result.findings.some(finding => finding.rule === 'architecture/forbidden-dependency-direction' && finding.target === 'apps/web'))
})

test('deployment units cannot launder cross-unit or application dependencies through package exports', t => {
  const f = fixture(t)
  f.write('cloudflare/worker/package.json', JSON.stringify({
    name: '@test/worker', private: true,
    dependencies: { '@test/other-worker': 'workspace:*', '@test/web-app': 'workspace:*', '@test/shared': 'workspace:*' },
    exports: { '.': './index.mjs' },
  }))
  f.write('cloudflare/other-worker/package.json', JSON.stringify({
    name: '@test/other-worker', private: true,
    exports: { '.': './index.mjs' },
  }))
  f.write('cloudflare/other-worker/index.mjs', 'export const otherValue = 1\n')
  f.write('apps/web/package.json', JSON.stringify({
    name: '@test/web-app', private: true,
    exports: { '.': './src/index.ts' },
  }))
  f.write('apps/web/src/index.ts', 'export const webValue = 1\n')
  f.write('cloudflare/worker/index.mjs', "import { otherValue } from '@test/other-worker'\nimport { webValue } from '@test/web-app'\nimport { sharedValue } from '@test/shared/public'\nexport const workerValue = otherValue + webValue + sharedValue\n")
  const result = auditArchitectureBoundaries(f.root, { relativePackageBoundary: [], forbiddenDependencyDirection: [], cyclicPackageEdges: [] }, { targetBaseline: undefined })
  assert.ok(result.findings.some(finding => finding.rule === 'architecture/forbidden-dependency-direction' && finding.target === 'cloudflare/other-worker'))
  assert.ok(result.findings.some(finding => finding.rule === 'architecture/forbidden-dependency-direction' && finding.target === 'apps/web'))
  assert.equal(result.findings.filter(finding => finding.target === 'packages/shared').length, 0)
})

test('shared packages cannot hide monolith dependencies behind the root package name', t => {
  const f = fixture(t)
  f.write('packages/shared/package.json', JSON.stringify({
    name: '@test/shared', private: true,
    dependencies: { 'root-app': 'workspace:*' },
    exports: { '.': './src/index.ts', './public': './src/public.ts' },
  }))
  f.write('lib/internal.ts', 'export const appValue = 1\n')
  f.write('packages/shared/src/public.ts', "import { appValue } from 'root-app/lib/internal'\nexport const sharedValue = appValue\n")
  const result = auditArchitectureBoundaries(f.root, { relativePackageBoundary: [], forbiddenDependencyDirection: [], cyclicPackageEdges: [] }, { targetBaseline: undefined })
  assert.ok(result.findings.some(finding => finding.rule === 'architecture/forbidden-dependency-direction' && finding.target === '<root>' && finding.spec === 'root-app/lib/internal'))
})

test('a package export of a worker entrypoint is a deployment boundary, not shared code', t => {
  const f = fixture(t)
  f.write('packages/eve-world/package.json', JSON.stringify({
    name: '@test/eve-world', private: true,
    exports: { '.': './src/node-world.mjs', './worker': './src/authority.mjs' },
  }))
  f.write('packages/eve-world/wrangler.jsonc', '{\n  // worker deployment entrypoint\n  "name": "eve-world", // inline comments are valid JSONC\n  "main": "src/authority.mjs",\n}\n')
  f.write('packages/eve-world/src/node-world.mjs', 'export const nodeWorld = {}\n')
  f.write('packages/eve-world/src/authority.mjs', 'export const authority = {}\n')
  f.write('cloudflare/worker/package.json', JSON.stringify({
    name: '@test/worker', private: true,
    dependencies: { '@test/eve-world': 'workspace:*' },
    exports: { '.': './index.mjs' },
  }))
  f.write('cloudflare/worker/index.mjs', "import { authority } from '@test/eve-world/worker'\nimport { nodeWorld } from '@test/eve-world'\nexport const workerValue = [authority, nodeWorld]\n")
  const result = auditArchitectureBoundaries(f.root, { relativePackageBoundary: [], forbiddenDependencyDirection: [], cyclicPackageEdges: [] }, { targetBaseline: undefined })
  const direction = result.findings.filter(finding => finding.rule === 'architecture/forbidden-dependency-direction')
  assert.ok(direction.some(finding => finding.spec === '@test/eve-world/worker'))
  assert.equal(direction.some(finding => finding.spec === '@test/eve-world'), false)
})

test('browser application source cannot import Node server builtins', t => {
  const f = fixture(t)
  f.write('apps/frontend/package.json', JSON.stringify({ name: '@test/web', private: true }))
  f.write('apps/frontend/src/index.ts', "import { readFileSync } from 'node:fs'\nexport const read = readFileSync\n")
  const result = auditArchitectureBoundaries(f.root, { relativePackageBoundary: [], forbiddenDependencyDirection: [], cyclicPackageEdges: [] })
  assert.ok(result.findings.some(finding => finding.rule === 'architecture/server-code-in-browser-package'))
})

test('package dependency cycles are rejected even when each import uses package exports', t => {
  const f = fixture(t)
  f.write('packages/shared/package.json', JSON.stringify({
    name: '@test/shared', private: true,
    dependencies: { '@test/consumer': 'workspace:*' },
    exports: { '.': './src/index.ts', './public': './src/public.ts' },
  }))
  f.write('packages/consumer/package.json', JSON.stringify({
    name: '@test/consumer', private: true,
    dependencies: { '@test/shared': 'workspace:*' },
    exports: { '.': './src/index.ts' },
  }))
  f.write('packages/shared/src/public.ts', "import { consumerValue } from '@test/consumer'\nexport const sharedValue = consumerValue\n")
  const analysis = analyzeArchitectureBoundaries(f.root)
  assert.ok(analysis.cyclicEdges.some(edge => edge.importer === 'packages/shared' && edge.target === 'packages/consumer'))
  const result = auditArchitectureBoundaries(f.root, { relativePackageBoundary: [], forbiddenDependencyDirection: [], cyclicPackageEdges: [] })
  assert.ok(result.findings.some(finding => finding.rule === 'architecture/package-cycle'))
})

test('wildcard and conditional package exports resolve to existing files', t => {
  const f = fixture(t)
  f.write('packages/shared/package.json', JSON.stringify({
    name: '@test/shared', private: true,
    exports: { './features/*': { types: './src/features/*.ts', default: './src/features/*.js' } },
  }))
  f.write('packages/shared/src/features/one.ts', 'export const one = 1\n')
  f.write('packages/shared/src/features/one.js', 'export const one = 1\n')
  const pkg = analyzeArchitectureBoundaries(f.root).packages.find(candidate => candidate.name === '@test/shared')
  assert.equal(resolvePackageExport(pkg, '@test/shared/features/one').targetPath, 'packages/shared/src/features/one.js')
})


test('a conditional export must have a runtime target for value imports even when types exist', t => {
  const f = fixture(t)
  f.write('packages/shared/package.json', JSON.stringify({
    name: '@test/shared', private: true,
    exports: { './feature': { types: './src/feature.d.ts', import: './src/feature.js' } },
  }))
  f.write('packages/shared/src/feature.d.ts', 'export declare const feature: number\n')
  f.write('packages/consumer/src/index.ts', "import { feature } from '@test/shared/feature'\n")
  const result = auditArchitectureBoundaries(f.root, { relativePackageBoundary: [], forbiddenDependencyDirection: [], cyclicPackageEdges: [] }, { targetBaseline: undefined })
  assert.ok(result.findings.some(finding => finding.rule === 'architecture/undeclared-package-export' && finding.spec === '@test/shared/feature'))

  f.write('packages/consumer/src/index.ts', "import type { feature } from '@test/shared/feature'\n")
  const typeOnly = auditArchitectureBoundaries(f.root, { relativePackageBoundary: [], forbiddenDependencyDirection: [], cyclicPackageEdges: [] }, { targetBaseline: undefined })
  assert.equal(typeOnly.findings.filter(finding => finding.rule === 'architecture/undeclared-package-export').length, 0)
})

test('manifestless Cloudflare worker deployment units have enforced boundaries', t => {
  const f = fixture(t)
  f.write('cloudflare/worker/wrangler.jsonc', '{ "name": "worker", "main": "index.mjs" }\n')
  f.write('cloudflare/worker/index.mjs', 'export default {}\n')
  f.write('lib/use-worker.ts', "import worker from '../cloudflare/worker/index.mjs'\nexport const use = worker\n")
  const analysis = analyzeArchitectureBoundaries(f.root)
  assert.ok(analysis.relative.some(item => item.target === 'cloudflare/worker'))
  const result = auditArchitectureBoundaries(f.root, { relativePackageBoundary: [], forbiddenDependencyDirection: [], cyclicPackageEdges: [] }, { targetBaseline: undefined })
  assert.ok(result.findings.some(finding => finding.rule === 'architecture/relative-package-boundary' && finding.target === 'cloudflare/worker'))
})


test('unmanifested application implementation is still a reverse dependency for deployment units', t => {
  const f = fixture(t)
  f.write('cloudflare/worker/wrangler.jsonc', '{ "name": "worker", "main": "index.mjs" }\n')
  f.write('apps/api/runtime/http-policy.mjs', 'export const policy = true\n')
  f.write('cloudflare/worker/index.mjs', "import { policy } from '../../apps/api/runtime/http-policy.mjs'\nexport default { policy }\n")
  const result = auditArchitectureBoundaries(f.root, { relativePackageBoundary: [], forbiddenDependencyDirection: [], cyclicPackageEdges: [] }, { targetBaseline: undefined })
  assert.ok(result.findings.some(finding => finding.rule === 'architecture/forbidden-dependency-direction' && finding.spec.includes('apps/api/runtime/http-policy')))
})

test('the debt ledger cannot grow relative to the target branch, while first bootstrap is explicit', t => {
  const f = fixture(t)
  f.write('packages/consumer/src/escape.ts', "import { sharedValue } from '../../shared/src/public'\n")
  const analysis = analyzeArchitectureBoundaries(f.root)
  const item = analysis.relative[0]
  const baseline = {
    relativePackageBoundary: [{ file: item.file, importer: item.importer, target: item.target, spec: item.spec, access: item.access, count: 1 }],
    forbiddenDependencyDirection: [], cyclicPackageEdges: [],
  }
  const emptyTarget = { relativePackageBoundary: [], forbiddenDependencyDirection: [], cyclicPackageEdges: [] }
  const grown = auditArchitectureBoundaries(f.root, baseline, { targetBaseline: emptyTarget })
  assert.ok(grown.findings.some(finding => finding.rule === 'architecture/baseline-growth'))
  const bootstrap = auditArchitectureBoundaries(f.root, baseline, { targetBaseline: null })
  assert.equal(bootstrap.findings.filter(finding => finding.rule === 'architecture/baseline-growth').length, 0)
})

test('the CI command fails on a deliberate violation and passes after removal', t => {
  const f = fixture(t)
  f.write('packages/consumer/src/escape.ts', "import { sharedValue } from '../../shared/src/public'\n")
  const policy = join(process.cwd(), 'scripts/architecture-boundaries.mjs')
  const rejected = spawnSync(process.execPath, [policy], { cwd: f.root, encoding: 'utf8' })
  assert.equal(rejected.status, 1)
  assert.match(rejected.stderr, /architecture\/relative-package-boundary/)
  rmSync(join(f.root, 'packages/consumer/src/escape.ts'))
  const accepted = spawnSync(process.execPath, [policy], { cwd: f.root, encoding: 'utf8' })
  assert.equal(accepted.status, 0, accepted.stderr)
})

test('CLI allows unratcheted baseline reductions in default mode, fails stale entries under --strict-ratchet, and tightens via --write-baseline', t => {
  const f = fixture(t)
  execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: f.root })
  execFileSync('git', ['config', 'user.name', 'Architecture Fixture'], { cwd: f.root })
  f.write('packages/consumer/src/escape.ts', "import { sharedValue } from '../../shared/src/public'\nexport const escaped = sharedValue\n")
  const initialAnalysis = analyzeArchitectureBoundaries(f.root)
  const item = initialAnalysis.relative[0]
  const baseline = {
    version: 1,
    relativePackageBoundary: [{ file: item.file, importer: item.importer, target: item.target, spec: item.spec, access: item.access, count: 1 }],
    forbiddenDependencyDirection: [],
    cyclicPackageEdges: [],
  }
  f.write(ARCHITECTURE_BASELINE_PATH, `${JSON.stringify(baseline, null, 2)}\n`)
  execFileSync('git', ['add', '-A'], { cwd: f.root })
  execFileSync('git', ['commit', '-q', '-m', 'base'], { cwd: f.root })
  execFileSync('git', ['branch', '-M', 'main'], { cwd: f.root })
  execFileSync('git', ['update-ref', 'refs/remotes/origin/main', 'main'], { cwd: f.root })
  execFileSync('git', ['checkout', '-q', '-b', 'feature'], { cwd: f.root })

  const policy = join(process.cwd(), 'scripts/architecture-boundaries.mjs')
  const run = (args = []) => spawnSync(process.execPath, [policy, ...args], { cwd: f.root, encoding: 'utf8' })

  assert.equal(run().status, 0)

  // Adding a new violation still fails immediately in default mode and --write-baseline refuses.
  f.write('packages/consumer/src/second.ts', "import { sharedValue } from '../../shared/src/public'\nexport const second = sharedValue\n")
  assert.equal(run().status, 1)
  const refusedWrite = run(['--write-baseline'])
  assert.equal(refusedWrite.status, 1)
  assert.match(refusedWrite.stderr, /refusing --write-baseline/)
  rmSync(join(f.root, 'packages/consumer/src/second.ts'))

  // Removing the baselined debt WITHOUT touching the shared baseline passes default mode
  // (preventing cross-PR merge conflicts), while --strict-ratchet flags the stale entry.
  rmSync(join(f.root, 'packages/consumer/src/escape.ts'))
  const cleanAnalysis = analyzeArchitectureBoundaries(f.root)
  assert.deepEqual(buildShrunkArchitectureBaseline(cleanAnalysis, baseline).relativePackageBoundary, [])

  const batchFriendlyPass = run()
  assert.equal(batchFriendlyPass.status, 0, batchFriendlyPass.stderr)
  assert.match(batchFriendlyPass.stdout, /1 ratchetable via --write-baseline/)

  const strictFail = run(['--strict-ratchet'])
  assert.equal(strictFail.status, 1)
  assert.match(strictFail.stderr, /stale relative-package boundary baseline entry/)

  // Running --write-baseline tightens the shared ledger, passing --strict-ratchet --base origin/main.
  const wrote = run(['--write-baseline'])
  assert.equal(wrote.status, 0, wrote.stderr)
  const tightened = JSON.parse(readFileSync(join(f.root, ARCHITECTURE_BASELINE_PATH), 'utf8'))
  assert.deepEqual(tightened.relativePackageBoundary, [])
  const strictPass = run(['--strict-ratchet', '--base', 'origin/main'])
  assert.equal(strictPass.status, 0, strictPass.stderr)

  // Unresolvable --base fails closed.
  const badBase = run(['--base', 'refs/heads/does-not-exist'])
  assert.equal(badBase.status, 1)
  assert.match(badBase.stderr, /cannot resolve --base ref/)
})

test('the same policy command is a local check and a required source CI step', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const boundaryCommand = pkg.scripts['check:architecture-boundaries']
  for (const required of ['node scripts/architecture-boundaries.mjs', 'node --test scripts/architecture-boundaries.test.mjs', 'node --test scripts/architecture-graph.test.mjs', 'pnpm check:build-boundaries', 'node scripts/check-desktop-output-schemas.mjs', 'node --test scripts/check-desktop-output-schemas.test.mjs', 'node scripts/check-protocol-browser-safety.mjs --bundle', 'node --test scripts/check-protocol-browser-safety.test.mjs']) assert.ok(boundaryCommand.split(' && ').includes(required), required)
  assert.ok(pkg.scripts.check.split(' && ').includes('pnpm check:architecture-boundaries'))
  const workflow = readFileSync(new URL('../.github/workflows/ui-policy.yml', import.meta.url), 'utf8')
  const sourceChecks = workflow.slice(workflow.indexOf('\n  source-checks:'), workflow.indexOf('\n  daemon-checks:'))
  assert.match(sourceChecks, /run: pnpm check:architecture-boundaries/)
})

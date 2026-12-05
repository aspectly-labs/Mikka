import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { architectureDependencyGraph } from './architecture-graph.mjs'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'mikka-architecture-graph-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  execFileSync('git', ['init', '-q'], { cwd: root })
  const write = (file, source) => {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), source)
  }
  write('package.json', JSON.stringify({ name: 'root-app', private: true, dependencies: { '@test/shared': 'workspace:*' } }))
  write('packages/shared/package.json', JSON.stringify({
    name: '@test/shared', private: true,
    exports: { './public': './src/public.ts' },
  }))
  write('packages/shared/src/public.ts', 'export const sharedValue = 1\n')
  write('packages/consumer/package.json', JSON.stringify({
    name: '@test/consumer', private: true,
    dependencies: { '@test/shared': 'workspace:*' },
    peerDependencies: { typescript: '*' },
    optionalDependencies: { fsevents: '*' },
  }))
  write('packages/consumer/src/index.ts', "import { sharedValue } from '@test/shared/public'\nexport const consumerValue = sharedValue\n")
  return { root, write }
}

test('the dependency graph is parseable and preserves complete import evidence', t => {
  const f = fixture(t)
  const graph = architectureDependencyGraph(f.root)
  assert.equal(graph.version, 1)
  assert.equal(graph.summary.packageCount, 2)
  assert.equal(graph.summary.importEdgeCount, 1)
  assert.equal(graph.summary.dependencyPairCount, 1)
  assert.equal(graph.edges.length, 1)
  const [edge] = graph.edges
  assert.equal(edge.importer, 'packages/consumer')
  assert.equal(edge.target, 'packages/shared')
  assert.equal(edge.importerZone, 'workspace-package')
  assert.equal(edge.targetZone, 'workspace-package')
  assert.equal(edge.importCount, 1)
  assert.equal(edge.fileCount, 1)
  assert.deepEqual(edge.access, { package: 1 })
  assert.deepEqual(edge.kinds, { import: 1 })
  assert.equal(edge.typeOnlyCount, 0)
  assert.equal(edge.locations.length, 1)
  assert.equal(edge.locations[0].file, 'packages/consumer/src/index.ts')
  assert.equal(edge.locations[0].spec, '@test/shared/public')
  assert.equal(typeof edge.locations[0].line, 'number')
  const consumer = graph.packages.find(pkg => pkg.root === 'packages/consumer')
  assert.deepEqual(consumer.declaredPeerDependencies, ['typescript'])
  assert.deepEqual(consumer.declaredOptionalDependencies, ['fsevents'])
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(graph)))
})

test('reverse deployment-unit imports into the application monolith remain visible as graph edges', t => {
  const f = fixture(t)
  f.write('lib/root-implementation.ts', 'export const rootValue = 1\n')
  f.write('packages/consumer/src/index.ts', "import { sharedValue } from '@test/shared/public'\nimport { rootValue } from '../../../lib/root-implementation'\nexport const consumerValue = sharedValue + rootValue\n")
  const graph = architectureDependencyGraph(f.root)
  const reverse = graph.edges.find(edge => edge.importer === 'packages/consumer' && edge.target === '<root>')
  assert.ok(reverse)
  assert.equal(reverse.targetZone, 'application-monolith')
  assert.equal(reverse.importCount, 1)
  assert.equal(reverse.locations[0].spec, '../../../lib/root-implementation')
  assert.equal(graph.summary.forbiddenDependencyDirectionCount, 1)
})

test('the checked-in repository graph exposes backend deployment zones and current violation counts', () => {
  const graph = architectureDependencyGraph()
  assert.ok(graph.summary.packageCount >= 18)
  assert.ok(graph.summary.sourceFileCount > 1000)
  assert.ok(graph.packages.some(pkg => pkg.root === 'cloudflare/device-gateway' && pkg.ownershipZone === 'cloudflare-deployment-unit'))
  assert.ok(graph.packages.some(pkg => pkg.root === 'packages/protocol' && pkg.ownershipZone === 'shared-contract'))
  assert.ok(graph.edges.some(edge => edge.importer === 'cloudflare/device-gateway' || edge.target === 'cloudflare/device-gateway'))
  assert.equal(typeof graph.summary.relativePackageBoundaryCount, 'number')
  assert.equal(typeof graph.summary.forbiddenDependencyDirectionCount, 'number')
  const serialized = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(serialized.scripts['architecture:graph'], 'node scripts/architecture-graph.mjs')
})

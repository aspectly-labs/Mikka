import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { analyzeProtocolBrowserSafety, PACKAGE_PATH, verifyBrowserBundle } from './check-protocol-browser-safety.mjs'

function createFixture(t, overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), 'protocol-browser-safety-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const write = (rel, content) => {
    const full = join(root, rel)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content, 'utf8')
  }
  const pkg = {
    name: '@mikka/protocol',
    version: '0.0.1',
    type: 'module',
    private: true,
    license: 'AGPL-3.0-only',
    exports: {
      '.': './src/index.ts',
      './live': './src/live.ts',
      './live-channel': './src/live-channel.ts',
      './local-test-mode': './src/local-test-mode.ts',
      './test-fixtures/subscription': './src/test-fixtures/subscription.ts',
      ...overrides.exports,
    },
    dependencies: {
      zod: '4.6.7',
      ...overrides.dependencies,
    },
  }
  const manifest = {
    manifestVersion: 1,
    packageName: '@mikka/protocol',
    license: 'AGPL-3.0-only',
    allowedExternalDependencies: ['zod'],
    browserSafeExports: ['./live'],
    excludedExports: {
      '.': 'node-only',
      './live-channel': 'node-only',
      './local-test-mode': 'test-or-dev-only',
      './test-fixtures/subscription': 'test-or-dev-only',
    },
    ...overrides.manifest,
  }
  write('packages/protocol/package.json', JSON.stringify(pkg, null, 2))
  write('packages/protocol/browser-safe-exports.json', JSON.stringify(manifest, null, 2))
  write('packages/protocol/src/index.ts', "export * from './live'\nexport * from './live-channel'\n")
  write('packages/protocol/src/live.ts', "import { z } from 'zod'\nexport const liveSchema = z.object({ kind: z.string() })\n")
  write('packages/protocol/src/live-channel.ts', "import { createHash } from 'node:crypto'\nexport const channel = (id: string) => createHash('sha256').update(id).digest('hex')\n")
  write('packages/protocol/src/local-test-mode.ts', 'export const localTest = () => false\n')
  write('packages/protocol/src/test-fixtures/subscription.ts', 'export const fixture = { tier: "pro" }\n')
  return { root, write, pkg, manifest }
}

test('live @mikka/protocol manifest passes with zero violations and stable SHA-256 schema digest', () => {
  const first = analyzeProtocolBrowserSafety()
  const second = analyzeProtocolBrowserSafety()
  assert.deepEqual(first.violations, [])
  assert.ok(first.provenance)
  assert.match(first.provenance.schemaDigest, /^[0-9a-f]{64}$/)
  assert.equal(first.provenance.schemaDigest, second.provenance.schemaDigest)
  const { browserSafeExportCount, excludedExportCount } = first.provenance
  assert.equal(browserSafeExportCount + excludedExportCount, Object.keys(first.pkg.exports).length)
  const safe = new Set(first.manifest.browserSafeExports)
  for (const entry of ['./auth', './live', './live-revocation', './run', './subscription']) {
    assert.ok(safe.has(entry), `${entry} must remain browser-safe`)
  }
  const root = join(import.meta.dirname, '..')
  const protocol = createRequire(join(root, PACKAGE_PATH))
  const scanned = new Set(first.closureFiles.map(file => join(root, file)))
  for (const entry of safe) {
    const specifier = `@mikka/protocol/${entry.slice(2)}`
    assert.ok(scanned.has(protocol.resolve(specifier)), `${specifier} was not scanned`)
  }
  assert.deepEqual(first.provenance.detectedExternalDependencies, ['zod'])
})

test('rejects direct and transitive Node builtins in browser-safe exports', t => {
  const fixture = createFixture(t)
  fixture.write('packages/protocol/src/helper.ts', "import { readFileSync } from 'node:fs'\nexport const read = () => readFileSync('/etc/hosts', 'utf8')\n")
  fixture.write('packages/protocol/src/live.ts', "import { read } from './helper'\nexport const live = () => read()\n")
  const result = analyzeProtocolBrowserSafety(fixture.root)
  assert.ok(result.violations.some(v => v.includes('imports Node builtin "node:fs"')))
})

test('rejects bare Node builtins, Node globals, server-only, URL-line evasion, and parent escapes', t => {
  const fixture = createFixture(t)
  fixture.write('lib/desktop-rpc/output-schemas.ts', 'export const secret = "internal"\n')
  fixture.write('packages/protocol/src/live.ts', [
    "import crypto from 'crypto'",
    "import 'server-only'",
    "import { secret } from '../../../lib/desktop-rpc/output-schemas'",
    'export const urlLeak = () => "https://example.com/" + process.cwd()',
    'export const leak = () => Buffer.from(process.env.TOKEN ?? process.platform ?? secret ?? crypto.randomUUID())',
  ].join('\n'))
  const result = analyzeProtocolBrowserSafety(fixture.root)
  assert.ok(result.violations.some(v => v.includes('imports Node builtin "crypto"')))
  assert.ok(result.violations.some(v => v.includes('forbidden server/desktop runtime module "server-only"')))
  assert.ok(result.violations.some(v => v.includes('escapes packages/protocol/src via "../../../lib/desktop-rpc/output-schemas"')))
  assert.ok(result.violations.some(v => v.includes('Node runtime global Buffer')))
  assert.ok(result.violations.some(v => v.includes('Node runtime global process.env')))
  assert.ok(result.violations.some(v => v.includes('Node runtime global process.platform')))
  assert.ok(result.violations.some(v => v.includes('Node runtime global process.cwd')))
})

test('rejects runtime dynamic import() and require() in browser-safe closures', t => {
  const fixture = createFixture(t)
  fixture.write('packages/protocol/src/helper.ts', [
    "export const loadLazy = (name: string) => [import('./other').then(m => m), import(name), require('node:fs')]",
  ].join('\n'))
  fixture.write('packages/protocol/src/live.ts', "import { loadLazy } from './helper'\nexport const run = loadLazy\n")
  const result = analyzeProtocolBrowserSafety(fixture.root)
  assert.ok(result.violations.some(v => v.includes('uses dynamic import("./other")')))
  assert.ok(result.violations.some(v => v.includes('uses dynamic import("name")')))
  assert.ok(result.violations.some(v => v.includes('uses require("node:fs")')))
})

test('rejects root, test-fixtures, local-test-mode, and node-* subpaths in browserSafeExports', t => {
  const fixture = createFixture(t, {
    exports: { './node-policy': './src/node-policy.ts' },
    manifest: {
      browserSafeExports: ['.', './live', './local-test-mode', './node-policy', './test-fixtures/subscription'],
      excludedExports: { './live-channel': 'node-only' },
    },
  })
  fixture.write('packages/protocol/src/node-policy.ts', 'export const policy = true\n')
  const result = analyzeProtocolBrowserSafety(fixture.root)
  assert.ok(result.violations.some(v => v.includes('package root export is forbidden')))
  assert.ok(result.violations.some(v => v.includes('test-fixtures subpaths are forbidden')))
  assert.ok(result.violations.some(v => v.includes('development/test helper subpaths are forbidden')))
  assert.ok(result.violations.some(v => v.includes('node-* subpaths are forbidden')))
})

test('fails closed on unclassified exports and unapproved external dependencies', t => {
  const fixture = createFixture(t, {
    exports: { './unclassified': './src/unclassified.ts' },
  })
  fixture.write('packages/protocol/src/unclassified.ts', 'export const x = 1\n')
  fixture.write('packages/protocol/src/live.ts', "import { streamText } from 'ai'\nexport const s = streamText\n")
  const result = analyzeProtocolBrowserSafety(fixture.root)
  assert.ok(result.violations.some(v => v.includes('./unclassified') && v.includes('unclassified')))
  assert.ok(result.violations.some(v => v.includes('unapproved external dependency "ai"')))
})

test('schemaDigest detects source drift deterministically', t => {
  const fixture = createFixture(t)
  const before = analyzeProtocolBrowserSafety(fixture.root)
  assert.deepEqual(before.violations, [])
  fixture.write('packages/protocol/src/live.ts', "import { z } from 'zod'\nexport const liveSchema = z.object({ kind: z.string(), seq: z.number() })\n")
  const after = analyzeProtocolBrowserSafety(fixture.root)
  assert.deepEqual(after.violations, [])
  assert.notEqual(before.provenance.schemaDigest, after.provenance.schemaDigest)
})

test('esbuild browser bundle succeeds for browserSafeExports and rejects node-only exports', async t => {
  try {
    await import('esbuild')
  } catch {
    t.skip('esbuild is not installed in this lightweight checkout')
    return
  }
  const bundleResult = await verifyBrowserBundle()
  assert.deepEqual(bundleResult.violations, [])
  assert.ok(bundleResult.bundleBytes > 0)
  assert.equal(bundleResult.negativeProbeRejected, true)
})

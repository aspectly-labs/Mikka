import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  buildExecutionLegs,
  CODING_WORKSPACE_DIFF_EXTRA_FILES,
  discoverAutoLibUnitFiles,
  discoverLibUnitFiles,
  main,
  MODULE_MOCK_TEST_FILES,
  REACT_TEST_FILES,
  STANDARD_EXPLICIT_TEST_FILES,
  STRIP_TYPES_TEST_FILES,
} from './run-lib-units.mjs'

test('package.json test:lib-units delegates to scripts/ci/run-lib-units.mjs', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
  assert.equal(pkg.scripts['test:lib-units'], 'node scripts/ci/run-lib-units.mjs')
})

test('discoverLibUnitFiles covers every original test:lib-units file and excludes all DB and self-managed tests', () => {
  const discovered = new Set(discoverLibUnitFiles())
  const expected = [
    'lib/loopback.test.ts',
    ...REACT_TEST_FILES,
    ...STRIP_TYPES_TEST_FILES,
    ...STANDARD_EXPLICIT_TEST_FILES,
    ...MODULE_MOCK_TEST_FILES,
    ...CODING_WORKSPACE_DIFF_EXTRA_FILES,
  ]
  for (const file of expected) {
    assert.equal(discovered.has(file), true, `expected ${file} to be covered by test:lib-units`)
  }
  for (const file of discovered) {
    assert.equal(/(?:\.db\.test\.|-db\.test\.|\.pg\.test\.|-postgres\.test\.|\.spec\.)/.test(file), false, `DB/spec test must not leak: ${file}`)
    assert.notEqual(file, 'lib/auth-email.test.ts')
  }
})

test('auto-discovery picks up new pure lib/**/*.test.ts files in deterministic locale order while excluding DB, vitest, and other-suite tests', t => {
  const root = mkdtempSync(join(tmpdir(), 'mikka-lib-units-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'lib/threads'), { recursive: true })
  mkdirSync(join(root, 'lib/owned'), { recursive: true })
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    scripts: {
      'test:lib-units': 'node scripts/ci/run-lib-units.mjs',
      'test:owned': 'node --import tsx --test lib/owned/other.test.ts',
    },
  }))
  const pgPkg = 'p' + 'g'
  writeFileSync(join(root, 'lib/threads/zeta.test.ts'), "import test from 'node:test'\ntest('z', () => {})\n")
  writeFileSync(join(root, 'lib/threads/alpha.test.ts'), `import test from 'node:test'\nimport type { Pool } from '${pgPkg}'\ntest('a', () => {})\n`)
  writeFileSync(join(root, 'lib/threads/skip.db.test.ts'), "import test from 'node:test'\n")
  writeFileSync(join(root, 'lib/threads/pg-runtime.test.ts'), `import { Pool } from '${pgPkg}'\n`)
  writeFileSync(join(root, 'lib/threads/vitest-only.test.ts'), "import { describe } from 'vitest'\n")
  writeFileSync(join(root, 'lib/owned/other.test.ts'), "import test from 'node:test'\n")

  const auto = discoverAutoLibUnitFiles(root)
  assert.deepEqual(auto, ['lib/threads/alpha.test.ts', 'lib/threads/zeta.test.ts'])

  const legs = buildExecutionLegs(root)
  const standard = legs.find(leg => leg.name === 'standard-lib-units')
  assert.ok(standard, 'standard leg must be created for auto-discovered lib unit tests')
  assert.ok(standard.args.includes('lib/threads/alpha.test.ts'))
  assert.ok(standard.args.includes('lib/threads/zeta.test.ts'))
})

test('runner executes all legs in sequence and fails closed on non-zero status, signal, or spawn error', () => {
  const calls = []
  assert.equal(main(process.cwd(), (cmd, args) => { calls.push([cmd, args]); return { status: 0 } }), 0)
  assert.equal(calls.length, 7)
  for (const bad of [{ status: 1 }, { status: 0, signal: 'SIGTERM' }, { status: 0, error: new Error('ENOENT') }]) {
    assert.equal(main(process.cwd(), () => bad), 1)
  }
})

import assert from 'node:assert/strict'
import test from 'node:test'
import {
  KNIP_BASELINE_PATH,
  KNIP_PRODUCTION_BASELINE_PATH,
  compareKnipFindings,
  extractKnipKeys,
  loadKnipBaseline,
} from '../check-knip.mjs'

test('extractKnipKeys extracts Knip v6 issue.files and sorts deterministically', () => {
  const keys = extractKnipKeys({
    files: ['lib/legacy-top.ts'],
    issues: [
      {
        file: 'lib/orphan-contract.ts',
        files: [{ name: 'lib/orphan-contract.ts' }],
        exports: [{ name: 'evaluateOrphan' }],
        types: [{ name: 'OrphanResult' }],
        dependencies: [{ name: 'unused-pkg' }],
        devDependencies: [{ name: 'unused-dev' }],
      },
    ],
  })

  assert.deepEqual(keys, [
    'dep::lib/orphan-contract.ts::unused-pkg',
    'devDep::lib/orphan-contract.ts::unused-dev',
    'export::lib/orphan-contract.ts::evaluateOrphan',
    'file::lib/legacy-top.ts',
    'file::lib/orphan-contract.ts',
    'type::lib/orphan-contract.ts::OrphanResult',
  ])
})

test('compareKnipFindings flags new test-only orphan modules and tracks shrunk entries', () => {
  const { added, stale } = compareKnipFindings(
    ['file::lib/existing.ts', 'file::lib/new-orphan.ts'],
    ['file::lib/existing.ts', 'file::lib/cleaned-up.ts'],
  )
  assert.deepEqual(added, ['file::lib/new-orphan.ts'])
  assert.deepEqual(stale, ['file::lib/cleaned-up.ts'])
})

test('standard knip baseline is retired at strict zero while production baseline tracks test-only orphans', () => {
  const standard = loadKnipBaseline(process.cwd(), KNIP_BASELINE_PATH)
  const production = loadKnipBaseline(process.cwd(), KNIP_PRODUCTION_BASELINE_PATH)
  assert.equal(standard.exists, false, 'scripts/knip-baseline.json must stay deleted once burned down to zero')
  assert.equal(production.exists, true)
  assert.ok(production.entries.length > 0)
  assert.ok(
    production.entries.some(entry => entry.startsWith('file::lib/')),
    'knip --production baseline must capture test-only orphan modules under lib/',
  )
})

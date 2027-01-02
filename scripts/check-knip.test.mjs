import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import {
  KNIP_BASELINE_PATH,
  KNIP_PRODUCTION_BASELINE_PATH,
  compareBaselineMonotonicity,
  compareKnipFindings,
  evaluateKnipGate,
  extractKnipKeys,
  loadKnipBaseline,
  parseCheckKnipArgs,
} from './check-knip.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '..')

test('knip.json covers workspace packages and ignores hosted-ui overlay and generated artifacts', () => {
  const cfg = JSON.parse(readFileSync(resolve(REPO_ROOT, 'knip.json'), 'utf8'))
  assert.equal(cfg.playwright, false)
  assert.ok(Array.isArray(cfg.ignore) && cfg.ignore.includes('.hosted-ui/**'))
  assert.ok(cfg.workspaces?.['.'].entry.includes('workflows/**/workflow.ts!'))
  assert.ok(cfg.workspaces['.'].project.includes('workflows/**/*.{ts,mjs}!'))
  assert.ok(cfg.workspaces?.['packages/*'])
  assert.ok(cfg.workspaces?.['apps/*'])
})

test('extractKnipKeys and compareKnipFindings detect new dead code and allow shrinking', () => {
  const actual = extractKnipKeys({
    files: ['lib/dead.ts'],
    issues: [
      {
        file: 'package.json',
        dependencies: [{ name: 'unused-pkg' }],
        devDependencies: [{ name: 'unused-dev' }],
        exports: [],
        types: [],
      },
      {
        file: 'lib/foo.ts',
        dependencies: [],
        devDependencies: [],
        exports: [{ name: 'deadExport' }],
        types: [{ name: 'DeadType' }],
      },
    ],
  })
  assert.deepEqual(actual, [
    'dep::package.json::unused-pkg',
    'devDep::package.json::unused-dev',
    'export::lib/foo.ts::deadExport',
    'file::lib/dead.ts',
    'type::lib/foo.ts::DeadType',
  ])

  const exact = compareKnipFindings(actual, actual)
  assert.deepEqual(exact.added, [])
  assert.deepEqual(exact.stale, [])

  const shrunk = compareKnipFindings(actual.slice(1), actual)
  assert.deepEqual(shrunk.added, [])
  assert.deepEqual(shrunk.stale, ['dep::package.json::unused-pkg'])

  const regressed = compareKnipFindings([...actual, 'file::lib/new-dead.ts'], actual)
  assert.deepEqual(regressed.added, ['file::lib/new-dead.ts'])
})

test('evaluateKnipGate allows unratcheted reductions by default, catches stale entries under --strict-ratchet, and rejects new debt or baseline expansion', () => {
  const baseEntries = ['file::lib/a.ts', 'file::lib/b.ts']
  // Shrinking dead code WITHOUT editing the baseline passes default mode.
  const defaultShrunk = evaluateKnipGate({
    actualKeys: ['file::lib/a.ts'],
    baselineEntries: baseEntries,
    baseEntries,
    strictRatchet: false,
  })
  assert.equal(defaultShrunk.ok, true)
  assert.deepEqual(defaultShrunk.stale, ['file::lib/b.ts'])

  // --strict-ratchet fails on stale entries until tightened.
  const strictStale = evaluateKnipGate({
    actualKeys: ['file::lib/a.ts'],
    baselineEntries: baseEntries,
    baseEntries,
    strictRatchet: true,
  })
  assert.equal(strictStale.ok, false)
  assert.deepEqual(strictStale.stale, ['file::lib/b.ts'])

  // Tightened baseline passes --strict-ratchet and monotonicity check.
  const tightened = evaluateKnipGate({
    actualKeys: ['file::lib/a.ts'],
    baselineEntries: ['file::lib/a.ts'],
    baseEntries,
    strictRatchet: true,
  })
  assert.equal(tightened.ok, true)
  assert.deepEqual(tightened.baselineExpanded, [])

  // Adding new dead code fails immediately in default mode.
  const addedDead = evaluateKnipGate({
    actualKeys: [...baseEntries, 'file::lib/new-dead.ts'],
    baselineEntries: baseEntries,
    baseEntries,
    strictRatchet: false,
  })
  assert.equal(addedDead.ok, false)
  assert.deepEqual(addedDead.added, ['file::lib/new-dead.ts'])

  // Expanding baseline relative to base fails closed even if actual matches expanded baseline.
  const expanded = evaluateKnipGate({
    actualKeys: [...baseEntries, 'file::lib/new-dead.ts'],
    baselineEntries: [...baseEntries, 'file::lib/new-dead.ts'],
    baseEntries,
    strictRatchet: true,
  })
  assert.equal(expanded.ok, false)
  assert.deepEqual(expanded.baselineExpanded, ['file::lib/new-dead.ts'])
  assert.deepEqual(compareBaselineMonotonicity(['file::lib/a.ts', 'file::lib/new.ts'], baseEntries), ['file::lib/new.ts'])

  assert.deepEqual(parseCheckKnipArgs(['--strict-ratchet', '--base', 'origin/main']), {
    writeMode: false,
    strictRatchet: true,
    baseRef: 'origin/main',
  })
  assert.deepEqual(parseCheckKnipArgs(['--write-baseline', '--base=origin/main']), {
    writeMode: true,
    strictRatchet: false,
    baseRef: 'origin/main',
  })
})

test('retired scripts/knip-baseline.json is deleted and scripts/knip-production-baseline.json loads cleanly with sorted unique entries', () => {
  const standard = loadKnipBaseline(REPO_ROOT, KNIP_BASELINE_PATH)
  assert.equal(standard.exists, false, 'scripts/knip-baseline.json must stay deleted once burned down to zero')
  const production = loadKnipBaseline(REPO_ROOT, KNIP_PRODUCTION_BASELINE_PATH)
  assert.equal(production.exists, true)
  const uniqueSorted = [...new Set(production.entries)].sort((a, b) => a.localeCompare(b, 'en'))
  assert.deepEqual(production.entries, uniqueSorted)
})

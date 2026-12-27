import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import {
  KNIP_BASELINE_PATH,
  compareKnipFindings,
  extractKnipKeys,
  loadKnipBaseline,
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

test('scripts/knip-baseline.json loads cleanly with sorted unique entries', () => {
  const baseline = loadKnipBaseline(REPO_ROOT, KNIP_BASELINE_PATH)
  assert.equal(baseline.exists, true)
  assert.ok(baseline.entries.length > 0)
  const uniqueSorted = [...new Set(baseline.entries)].sort((a, b) => a.localeCompare(b, 'en'))
  assert.deepEqual(baseline.entries, uniqueSorted)
})

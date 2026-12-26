import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'

import {
  isCanonicalPrimitiveSymbol,
  isDirectLowLevelClientPackage,
  isUnregisteredShimExportName,
} from './oxlint-plugin-mikka.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const OXLINT_BIN = path.join(REPO_ROOT, 'node_modules', '.bin', 'oxlint')
const PLUGIN_PATH = path.join(REPO_ROOT, 'scripts', 'oxlint-plugin-mikka.mjs')
const GIT_BIN = ['/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git'].find(p => fs.existsSync(p)) ?? '/usr/bin/git'
// Build the Postgres package specifier dynamically so static DB-test discovery does not classify this pure AST test as DB-backed.
const PG_SPEC = ['p', 'g'].join('')

function withFixtureRepo(files, ruleConfig, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mikka-l5-ratchet-'))
  try {
    const configPath = path.join(dir, 'oxlintrc.json')
    fs.writeFileSync(configPath, JSON.stringify({ jsPlugins: [PLUGIN_PATH], categories: { correctness: 'off' }, rules: ruleConfig }))
    for (const [relPath, content] of Object.entries(files)) {
      const absPath = path.join(dir, relPath)
      fs.mkdirSync(path.dirname(absPath), { recursive: true })
      fs.writeFileSync(absPath, content, 'utf8')
    }
    const runOxlint = (...targets) => {
      const res = spawnSync(OXLINT_BIN, ['-c', configPath, '--format', 'json', ...targets], { cwd: dir, encoding: 'utf8' })
      assert.equal(res.error, undefined, `oxlint spawn failed: ${res.error?.message}`)
      const parsed = JSON.parse(res.stdout)
      return { status: res.status, diagnostics: parsed.diagnostics ?? [], stderr: res.stderr }
    }
    return fn({ dir, runOxlint })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test('L5 helpers classify low-level client packages, canonical primitives, and unregistered shim exports', () => {
  assert.equal(isDirectLowLevelClientPackage('ioredis'), 'ioredis')
  assert.equal(isDirectLowLevelClientPackage('bullmq/dist/esm'), 'bullmq')
  assert.equal(isDirectLowLevelClientPackage('unstorage/drivers/redis'), 'unstorage')
  assert.equal(isDirectLowLevelClientPackage('drizzle-orm'), null)
  assert.equal(isCanonicalPrimitiveSymbol('defineRoute'), true)
  assert.equal(isCanonicalPrimitiveSymbol('jsonbSafeInt'), true)
  assert.equal(isCanonicalPrimitiveSymbol('customHelper'), false)
  assert.equal(isUnregisteredShimExportName('legacyTaskRead'), true)
  assert.equal(isUnregisteredShimExportName('compatBridge'), true)
  assert.equal(isUnregisteredShimExportName('authCompatShim'), true)
  assert.equal(isUnregisteredShimExportName('readTask'), false)
})

test('L5 no-direct-low-level-client: flags direct pg Pool/Client and Redis/queue/storage imports; allows type-only pg, non-pg Client, lib/db/**, and tests', () => {
  withFixtureRepo(
    {
      'lib/bad-clients.ts': [
        `import { Pool, Client as PgClient } from '${PG_SPEC}'`,
        `import pg from '${PG_SPEC}'`,
        "import Redis from 'ioredis'",
        "import { Queue } from 'bullmq'",
        "import { createStorage } from 'unstorage'",
        `const { Pool: ReqPool } = require('${PG_SPEC}')`,
        'export const a = new Pool()',
        'export const b = new PgClient()',
        'export const c = new pg.Pool()',
        'export const d = new ReqPool()',
        'export const refs = [Redis, Queue, createStorage]',
      ].join('\n'),
      'lib/good-clients.ts': [
        `import type { Pool, PoolClient } from '${PG_SPEC}'`,
        "import { Client } from 'eve'",
        'export const eveClient = new Client({ baseUrl: "https://example.test" })',
        'export type DbTypes = Pool | PoolClient',
      ].join('\n'),
      'lib/db/adapter.ts': `import { Pool } from '${PG_SPEC}'\nexport const pool = new Pool()\n`,
      'lib/bad-clients.test.ts': `import { Pool } from '${PG_SPEC}'\nexport const p = new Pool()\n`,
    },
    { 'mikka/no-direct-low-level-client': 'error' },
    ({ runOxlint }) => {
      const bad = runOxlint('lib/bad-clients.ts')
      assert.equal(bad.status, 1)
      const diags = bad.diagnostics.filter(d => d.code === 'mikka(no-direct-low-level-client)')
      // 3 forbidden package imports (ioredis, bullmq, unstorage) + 4 direct pg instantiations = 7
      assert.equal(diags.length, 7)

      const good = runOxlint('lib/good-clients.ts', 'lib/db/adapter.ts', 'lib/bad-clients.test.ts')
      assert.equal(good.status, 0)
      assert.equal(good.diagnostics.length, 0)
    },
  )
})

test('L5 no-handrolled-primitive-or-shim: flags hand-rolled canonical primitives and unregistered shims; allows lib/primitives/** and R4-registered shims', () => {
  const ledger = JSON.stringify({
    version: 1,
    shims: [{ id: 'tracked', path: 'lib/tracked-shim.ts', owner: '#1', reason: 'test', retireCondition: 'done', verifyDeleteBy: '2027-01-01', canonicalReplacement: 'new' }],
  })
  withFixtureRepo(
    {
      'scripts/compat-lifecycle-ledger.json': ledger,
      'lib/bad-handroll.ts': [
        'export function defineRoute() { return null }',
        'function jsonbSafeInt() { return null }',
        'export const workspaceErrorResponse = () => null',
        'export function legacyUnregisteredHelper() { return null }',
        'export const routeCompatShim = () => null',
        'export const keep = jsonbSafeInt',
      ].join('\n'),
      'lib/tracked-shim.ts': 'export function legacyTrackedHelper() { return null }\n',
      'lib/primitives/define-route.ts': 'export function defineRoute() { return null }\n',
      'lib/good-consumer.ts': "import { defineRoute } from '@/lib/primitives/define-route'\nexport const handler = defineRoute\n",
    },
    { 'mikka/no-handrolled-primitive-or-shim': 'error' },
    ({ runOxlint }) => {
      const bad = runOxlint('lib/bad-handroll.ts')
      assert.equal(bad.status, 1)
      const diags = bad.diagnostics.filter(d => d.code === 'mikka(no-handrolled-primitive-or-shim)')
      assert.equal(diags.length, 5)

      const good = runOxlint('lib/tracked-shim.ts', 'lib/primitives/define-route.ts', 'lib/good-consumer.ts')
      assert.equal(good.status, 0)
      assert.equal(good.diagnostics.length, 0)
    },
  )
})

test('L5 shrink-only ratchet: allows exact baseline count, rejects +1 or unlisted file, and fails closed on malformed baseline', () => {
  withFixtureRepo(
    {
      'scripts/l5-direct-client-baseline.json': JSON.stringify({
        version: 1,
        files: { 'lib/existing.ts': 1 },
      }),
      'lib/existing.ts': `import { Pool } from '${PG_SPEC}'\nexport const p1 = new Pool()\n`,
      'lib/new-bypass.ts': `import { Pool } from '${PG_SPEC}'\nexport const p = new Pool()\n`,
    },
    { 'mikka/no-direct-low-level-client': ['error', { baselinePath: 'scripts/l5-direct-client-baseline.json' }] },
    ({ dir, runOxlint }) => {
      assert.equal(runOxlint('lib/existing.ts').status, 0)
      assert.equal(runOxlint('lib/new-bypass.ts').status, 1)

      fs.writeFileSync(
        path.join(dir, 'lib/existing.ts'),
        `import { Pool } from '${PG_SPEC}'\nexport const p1 = new Pool()\nexport const p2 = new Pool()\n`,
      )
      const grown = runOxlint('lib/existing.ts')
      assert.equal(grown.status, 1)
      assert.ok(grown.diagnostics.some(d => d.message.includes('exceeding baseline max 1')))

      fs.writeFileSync(path.join(dir, 'scripts/l5-direct-client-baseline.json'), '{broken')
      const malformed = runOxlint('lib/existing.ts')
      assert.equal(malformed.status, 1)
      assert.ok(malformed.diagnostics.some(d => d.message.includes('Invalid baseline JSON')))
    },
  )
})

test('Repository L5 shrink-only baselines are well-formed, reference existing files, and never grow relative to origin/main', () => {
  for (const relPath of ['scripts/l5-direct-client-baseline.json', 'scripts/l5-anti-handroll-baseline.json']) {
    const current = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8'))
    assert.equal(current.version, 1, `${relPath} must declare version 1`)
    assert.ok(current.files && typeof current.files === 'object', `${relPath} must contain a files map`)
    for (const [file, count] of Object.entries(current.files)) {
      assert.ok(Number.isInteger(count) && count > 0, `${relPath} entry "${file}" must be a positive integer`)
      assert.equal(fs.existsSync(path.join(REPO_ROOT, file)), true, `${relPath} references missing file "${file}"`)
    }
    let mainText = null
    try {
      mainText = execFileSync(GIT_BIN, ['show', `origin/main:${relPath}`], { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    } catch { mainText = null }
    if (mainText) {
      const mainFiles = JSON.parse(mainText).files ?? {}
      for (const [file, count] of Object.entries(current.files)) {
        const prev = mainFiles[file] ?? 0
        assert.ok(count <= prev, `${relPath} grew for "${file}" (${count} > ${prev} on origin/main); L5 baselines are shrink-only`)
      }
    }
  }
})

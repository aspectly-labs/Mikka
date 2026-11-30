import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import pg from 'pg'

const execFileAsync = promisify(execFile)

test('real catalog preserves unique NULL semantics through report and fingerprint generation', async t => {
  const adminUrl = new URL(process.env.MIKKA_DATABASE_URL)
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(adminUrl.hostname))
  assert.ok(adminUrl.pathname.includes('_e2e'), 'use an isolated test database')
  const database = `schema_drift_${randomUUID().replaceAll('-', '')}_e2e`
  const admin = new pg.Pool({ connectionString: adminUrl.href, max: 1 })
  const directory = await mkdtemp(join(tmpdir(), 'schema-drift-pg-'))
  let fixture
  try {
    await admin.query(`create database "${database}"`)
    const fixtureUrl = new URL(adminUrl)
    fixtureUrl.pathname = `/${database}`
    fixture = new pg.Pool({ connectionString: fixtureUrl.href, max: 1 })
    // Only the target table is compared below: other application tables are
    // intentionally absent. SQL is independent of the Drizzle inventory code.
    await fixture.query(`
      create table bots (id uuid primary key);
      create table coordinator_sessions (
        "userId" text not null,
        "botId" uuid references bots(id) on delete cascade,
        "leaseHolder" text,
        "leaseUntil" timestamptz,
        summary text,
        "summaryThrough" integer not null default 0,
        memory text not null default '',
        "lastError" text,
        "lastFailure" jsonb,
        "lastErrorAt" timestamptz,
        "updatedAt" timestamptz not null default now(),
        constraint coordinator_sessions_chat_key unique nulls not distinct ("userId", "botId")
      )`)
    const baseline = join(directory, 'baseline.json')
    async function report(name, args) {
      const output = join(directory, `${name}.json`)
      await execFileAsync(process.execPath, [
        '--import', 'tsx', 'scripts/schema-drift-report.mjs', '--output', output, ...args,
      ], { env: { ...process.env, MIKKA_DATABASE_URL: fixtureUrl.href, DATABASE_URL: fixtureUrl.href } })
      return JSON.parse(await readFile(output, 'utf8'))
    }
    await t.test('NULLS NOT DISTINCT constraint is a no-drift control', async () => {
      const control = await report('control', ['--write-baseline', baseline])
      assert.deepEqual(control.differences.filter(item => item.table === 'coordinator_sessions'), [])
    })
    await t.test('same-name same-column ordinary UNIQUE reports NULL semantics drift', async () => {
      await fixture.query(`alter table coordinator_sessions
        drop constraint coordinator_sessions_chat_key,
        add constraint coordinator_sessions_chat_key unique ("userId", "botId")`)
      const negative = await report('negative', ['--baseline', baseline])
      const differences = negative.differences.filter(item => item.table === 'coordinator_sessions')
      assert.equal(differences.length, 1, 'NULL semantics change must produce one attributable difference')
      const [difference] = differences
      assert.equal(difference.kind, 'constraint-definition-mismatch')
      assert.equal(difference.constraint, 'u:userId,botId')
      assert.equal(difference.expected.nullsNotDistinct, true)
      assert.equal(difference.actual.nullsNotDistinct, false)
      assert.equal(difference.actual.name, 'coordinator_sessions_chat_key')
      assert.deepEqual(difference.actual.columns, ['userId', 'botId'])
      assert.deepEqual(difference.problems, [{ property: 'nullsNotDistinct', expected: true, actual: false }])
      assert.equal(negative.ratchet.newCount, 1, 'NULL semantics must participate in fingerprints')
      assert.equal(negative.ratchet.resolvedCount, 0)
      assert.deepEqual(negative.ratchet.newDifferences, differences)
    })
  } finally {
    await fixture?.end()
    try { await admin.query(`drop database if exists "${database}"`) }
    finally {
      await admin.end()
      await rm(directory, { recursive: true, force: true })
    }
  }
})

import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { assertIndexValid, dropInvalidIndex, ENVIRONMENT_SCOPE_LIMITS, headerLines, planMigration, setLocalLimits } from './migration-steps.mjs'

const NOTX = '-- migrate: no-transaction\n'
const plan = (sql) => planMigration('x.sql', sql)
const rejects = (sql, pattern) => assert.throws(() => plan(sql), pattern)

test('a normal file is sent whole, in one transaction', () => {
  const sql = 'create table a (id int);\ncreate table b (id int);\n'
  assert.deepEqual(plan(sql), { target: 'MIKKA_DATABASE_URL', noTransaction: false, sql, concurrentIndex: null, concurrentIndexTable: null })
})

test('directives count only in the header (leading comment / blank lines)', () => {
  assert.equal(plan('-- note\n\n-- target: DATABASE_URL\ncreate table a (id int);\n').target, 'DATABASE_URL')
  // QA: `-- target:` after the first statement used to be honoured by a multiline regex.
  assert.equal(plan('create table a (id int);\n-- target: DATABASE_URL\n').target, 'MIKKA_DATABASE_URL')
  // QA: the marker after the first statement does not make the file no-transaction.
  assert.equal(plan('select 1;\n-- migrate: no-transaction\n').noTransaction, false)
  assert.deepEqual(headerLines('-- a\n\n-- b\nselect 1;\n-- c\n'), ['-- a', '', '-- b'])
})

test('Project rolling-upgrade fence is an atomic Workspace migration', async () => {
  const { readFile } = await import('node:fs/promises')
  const name = '20261111030008_project_writer_fence.sql'
  const source = await readFile(new URL(`../drizzle/${name}`, import.meta.url), 'utf8')
  const migration = planMigration(name, source)
  assert.equal(migration.target, 'DATABASE_URL')
  assert.equal(migration.noTransaction, false)
  assert.equal(migration.sql, source)
})

test('no-transaction: exactly one statement, trailing semicolon optional, comments ignored', () => {
  const sql = `-- Trigram index.\n${NOTX}-- built without blocking writes, see MIK-16\ncreate index concurrently if not exists issues_title_trgm_idx\n  on issues using gin (title gin_trgm_ops); -- trailing note\n`
  assert.deepEqual(plan(sql), { target: 'MIKKA_DATABASE_URL', noTransaction: true, sql, concurrentIndex: 'issues_title_trgm_idx', concurrentIndexTable: { schema: null, table: 'issues' } })
  assert.equal(plan(`${NOTX}/* block comment */ create index concurrently "q_idx" on t (a)`).concurrentIndex, 'q_idx')
  assert.equal(plan(`${NOTX}create unique index concurrently u_idx on t (a);`).concurrentIndex, 'u_idx')
  assert.equal(plan(`${NOTX}alter type s add value if not exists 'x';`).concurrentIndex, null)
})

test('no-transaction rejects a second statement (QA: files used to be split on ;)', () => {
  rejects(`${NOTX}create extension if not exists pg_trgm;\ncreate index concurrently i on t (a);\n`, /exactly one statement/)
  rejects(`${NOTX}select 1; select 2`, /exactly one statement/)
  rejects(`${NOTX}select ';'`, /exactly one statement/)
})

test('no-transaction rejects any $ quoting', () => {
  rejects(`${NOTX}do $$ begin perform 1; end $$;`, /\$ quoting|exactly one/)
  rejects(`${NOTX}do $body$ select 1 $body$`, /\$ quoting/)
  rejects(`${NOTX}select $1`, /\$ quoting/)
})

test('no-transaction rejects BEGIN / COMMIT / END / ROLLBACK', () => {
  for (const word of ['begin', 'COMMIT', 'End', 'rollback']) rejects(`${NOTX}${word}`, new RegExp(word.toUpperCase()))
  rejects(`${NOTX}select case when true then 1 end`, /END/)
})

test('empty files and misplaced CONCURRENTLY are rejected', () => {
  rejects(`${NOTX}-- nothing\n`, /no statements/)
  rejects('-- only comments\n', /no statements/)
  rejects('create index concurrently i on t (a);', /no-transaction/)
  rejects(`${NOTX}reindex index concurrently i`, /only CREATE/)
})

test('assertIndexValid passes a valid index and fails a missing or INVALID one', async () => {
  const fake = (rows) => async () => ({ rows })
  await assertIndexValid(fake([{ indisvalid: true }]), 'i', 'x.sql')
  await assert.rejects(assertIndexValid(fake([]), 'i', 'x.sql'), /was not created/)
  await assert.rejects(assertIndexValid(fake([{ indisvalid: false }]), 'i', 'x.sql'), /INVALID.*DROP INDEX CONCURRENTLY IF EXISTS i;.*not recorded/)
})

test('index names are looked up the way Postgres stores them', () => {
  assert.equal(plan(`${NOTX}create index concurrently Issues_Title_Idx on t (a)`).concurrentIndex, 'issues_title_idx')
  assert.equal(plan(`${NOTX}create index concurrently if not exists "Issues_Title_Idx" on t (a)`).concurrentIndex, 'Issues_Title_Idx')
})

// QA tried these three by hand: comment markers and a semicolon inside string literals.
// The checks use the comment-stripped text; Postgres always gets the file unchanged.
test('QA string forms: the raw file is executed, never the stripped text', () => {
  const dashes = `${NOTX}create index concurrently d_idx on t (a) where b <> '--x'\n`
  assert.equal(plan(dashes).sql, dashes)
  const block = `${NOTX}create index concurrently b_idx on t (a) where b <> '/* x */'\n`
  assert.equal(plan(block).sql, block)
  // A semicolon inside a string is rejected conservatively (no SQL lexer).
  rejects(`${NOTX}create index concurrently s_idx on t (a) where b <> ';'`, /exactly one statement/)
})

test('no-transaction: the ; count must survive comment stripping', () => {
  rejects(`${NOTX}-- note; with a semicolon\ncreate index concurrently i on t (a)`, /; inside a comment/)
  rejects(`${NOTX}/* a; b */ create index concurrently i on t (a)`, /; inside a comment/)
  rejects(`${NOTX}create index concurrently i on t (a); -- trailing; note`, /; inside a comment/)
  // A ; inside a string after -- would be stripped along with it; the count catches it.
  rejects(`${NOTX}create index concurrently i on t (a) where b <> '--;'`, /; inside a comment/)
  assert.equal(plan(`${NOTX}-- plain note\ncreate index concurrently i on t (a);`).concurrentIndex, 'i')
})

test('all tracked SQL preflights without altering historical migration bytes', async () => {
  const { readdirSync, readFileSync } = await import('node:fs')
  const dir = new URL('../drizzle/', import.meta.url)
  for (const name of readdirSync(dir).filter(name => name.endsWith('.sql'))) {
    const sql = readFileSync(new URL(name, dir), 'utf8')
    const result = planMigration(name, sql)
    assert.equal(result.sql, sql)
    assert.equal(result.target, /^--\s*target:\s*(\w+)/m.exec(sql)?.[1] ?? 'MIKKA_DATABASE_URL', 'historical routing unchanged')
    if (name.startsWith('2026102601300') && /CREATE INDEX CONCURRENTLY/.test(sql)) {
      assert.equal(result.noTransaction, true)
      assert.ok(result.concurrentIndex)
      assert.throws(() => planMigration(name, sql + '\n'), /no-transaction/, 'compatibility requires exact historical bytes')
    }
  }
})

test('only one explicitly retry-safe standalone concurrent index drop is accepted', () => {
  const drop = plan(`${NOTX}drop index concurrently if exists public.home_unique;`)
  assert.equal(drop.noTransaction,true)
  assert.equal(drop.concurrentIndex,null,'a retirement never enters CREATE index recovery')
  rejects('drop index concurrently if exists home_unique;', /no-transaction/)
  rejects(`${NOTX}drop index concurrently home_unique;`, /IF EXISTS/)
  rejects(`${NOTX}drop index concurrently if exists home_unique, extra;`, /one index/)
  rejects(`${NOTX}drop index concurrently if exists home_unique cascade;`, /one index/)
})

test('concurrent index plans carry their table and schema', () => {
  const on = (sql) => plan(`${NOTX}${sql}`).concurrentIndexTable
  assert.deepEqual(on('create index concurrently i on pending_actions (a)'), { schema: null, table: 'pending_actions' })
  assert.deepEqual(on('create index concurrently i on only Public.Pending_Actions (a)'), { schema: 'public', table: 'pending_actions' })
  assert.deepEqual(on('create index concurrently "I" on "S"."T" using gin (a)'), { schema: 'S', table: 'T' })
  assert.deepEqual(on('create unique index concurrently if not exists i on s . t(a)'), { schema: 's', table: 't' })
})

test('dropInvalidIndex drops only an INVALID index on the expected table, concurrently and schema-qualified', async () => {
  const calls = []
  const fake = (rows) => async (text, values) => { calls.push({ text, values }); return { rows: text.startsWith('select') ? rows : [] } }
  const on = { schema: null, table: 'pending_actions' }
  assert.equal(await dropInvalidIndex(fake([{ indisvalid: true, nspname: 'public' }]), 'i', 'x.sql', () => {}, on), false)
  assert.equal(await dropInvalidIndex(fake([]), 'i', 'x.sql', () => {}, on), false)
  assert.equal(await dropInvalidIndex(fake([{ indisvalid: false, nspname: 'public' }]), 'i', 'x.sql', () => {}), false, 'no table: never drop')
  assert.equal(calls.some(c => /drop/i.test(c.text)), false)
  assert.equal(await dropInvalidIndex(fake([{ indisvalid: false, nspname: 'public' }]), 'i', 'x.sql', () => {}, on), true)
  assert.deepEqual(calls.at(-2).values, ['i', 'pending_actions', null], 'lookup is bound to the table and schema')
  assert.match(calls.at(-2).text, /r\.relname = \$2/)
  assert.match(calls.at(-2).text, /n\.nspname = coalesce\(\$3, current_schema\(\)\)/)
  assert.equal(calls.at(-1).text, 'DROP INDEX CONCURRENTLY IF EXISTS "public"."i"')
})

test('the environment-scope migration bounds lock waits, statements and the idle ACL hold on both connections', async () => {
  const sent = []
  await setLocalLimits({ query: async text => { sent.push(text) } }, ENVIRONMENT_SCOPE_LIMITS.migration)
  await setLocalLimits({ query: async text => { sent.push(text) } }, ENVIRONMENT_SCOPE_LIMITS.acl)
  assert.deepEqual(sent, ["SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '60s'",
    "SET LOCAL lock_timeout = '5s'; SET LOCAL idle_in_transaction_session_timeout = '15min'"])
  // Each connection's first statement after BEGIN sets its limits, before any lock is taken.
  const runner = readFileSync(new URL('./migrate.mjs', import.meta.url), 'utf8')
  assert.match(runner, /await acl\.query\('BEGIN'\)\n\s*await setLocalLimits\(acl, ENVIRONMENT_SCOPE_LIMITS\.acl\)\n\s*const shared = await acl\.query/)
  assert.match(runner, /await client\.query\('BEGIN'\)\n\s*await setLocalLimits\(client, ENVIRONMENT_SCOPE_LIMITS\.migration\)\n\s*await client\.query\("SELECT set_config/)
})

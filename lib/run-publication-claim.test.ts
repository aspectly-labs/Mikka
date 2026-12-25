import assert from 'node:assert/strict'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { after, mock, test } from 'node:test'
import { getTableColumns } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import type { Pool } from 'pg'
import { runPublications } from './db/schema'

const fixture = new DatabaseSync(':memory:')
after(() => fixture.close())
const columns = Object.values(getTableColumns(runPublications))
  .map(column => '"' + column.name + '" ' + (column.name === 'attempts' ? 'INTEGER' : 'TEXT'))
fixture.exec('CREATE TABLE issues (id TEXT PRIMARY KEY); CREATE TABLE agent_runs (id TEXT PRIMARY KEY, "userId" TEXT, "issueId" TEXT REFERENCES issues(id));')
fixture.exec('CREATE TABLE run_publications (' + columns.join(', ') + ', thread_id TEXT, PRIMARY KEY ("runId"), FOREIGN KEY ("runId") REFERENCES agent_runs(id), FOREIGN KEY ("issueId") REFERENCES issues(id));')

const claimed = new Error('Task lease acquired; settlement belongs to the PostgreSQL suite')
const stopAtAuthority = () => { throw claimed }
const db = drizzle({
  async query(config: { text: string; rowMode?: 'array' }, values: SQLInputValue[]) {
    const { text, rowMode } = config
    // Use the exact output of the production PostgreSQL query builder. This
    // fixture only evaluates the shared UPDATE and the subsequent readback.
    if (!text.startsWith('update "run_publications" ') && !/^\s*select .+ from "run_publications" where /.test(text)) stopAtAuthority()
    const statement = fixture.prepare(text)
    statement.setReturnArrays(rowMode === 'array')
    const bindings = Object.fromEntries(values.map((value, index) => ['$' + (index + 1), value]))
    return { rows: statement.all(bindings) }
  },
} as unknown as Pool)
mock.module(new URL('./db/index.ts', import.meta.url).href, { namedExports: {
  db, pool: { query: stopAtAuthority }, withDatabaseClient: stopAtAuthority,
  withDatabaseTransaction: stopAtAuthority, readUnderDeviceAuthority: stopAtAuthority, createRequestDatabaseScope: stopAtAuthority,
} })
const { failRunPublication, publishRunResult } = await import('./run-publications')

const forbidPull = async () => assert.fail('No PR opener belongs to this lease-only fixture')
const old = '2000-01-01T00:00:00.000Z'
const read = (id: string) => fixture.prepare('SELECT * FROM run_publications WHERE "runId"=?').get(id)!
function seed(id: string, issueId: string | null, status: 'pending' | 'processing', leaseToken: string | null, expiry: string | null) {
  if (issueId) fixture.prepare('INSERT INTO issues(id) VALUES (?)').run(issueId)
  fixture.prepare('INSERT INTO agent_runs (id,"userId","issueId") VALUES (?,?,?)').run(id, 'fixture-owner', issueId)
  fixture.prepare('INSERT INTO run_publications ("runId","userId","issueId",thread_id,status,"leaseToken","leaseExpiresAt",attempts,"updatedAt") VALUES (?,?,?,?,?,?,?,?,?)')
    .run(id, 'fixture-owner', issueId, issueId ? null : 'fixture-work-thread', status, leaseToken, expiry, 0, old)
}

test('the normal and exhausted Task publisher leave an unsupported Thread receipt unchanged', async () => {
  for (const [status, token, expiry] of [['pending', null, null], ['processing', 'held-lease', old]] as const) {
    const id = 'fixture-thread-' + status
    seed(id, null, status, token, expiry)
    const before = read(id)
    assert.deepEqual(await publishRunResult(id, forbidPull), { done: false })
    assert.deepEqual(read(id), before)
    assert.deepEqual(await failRunPublication(id), { done: false })
    assert.deepEqual(read(id), before)
  }
})

test('a retained Task receipt whose Run now belongs to another Task is not leased', async () => {
  const id = 'fixture-retained-run'
  seed(id, 'fixture-original-task', 'pending', null, null)
  fixture.prepare('INSERT INTO issues(id) VALUES (?)').run('fixture-current-task')
  fixture.prepare('UPDATE agent_runs SET "issueId"=? WHERE id=?').run('fixture-current-task', id)
  const before = read(id)
  assert.deepEqual(await publishRunResult(id, forbidPull), { done: false })
  assert.deepEqual(await failRunPublication(id), { done: false })
  assert.deepEqual(read(id), before)
})

test('ordinary Task receipt can claim and retry after expiry without changing its legacy generation', async () => {
  const id = 'fixture-task-run'
  seed(id, 'fixture-task', 'pending', null, null)
  const stopsAfterClaim = (error: unknown) => error === claimed || error instanceof Error && error.cause === claimed
  await assert.rejects(publishRunResult(id, forbidPull), stopsAfterClaim)
  const first = read(id)
  assert.equal(first.status, 'processing')
  assert.equal(first.attempts, 1)
  assert.match(String(first.leaseToken), /^[0-9a-f-]{36}$/)
  assert.equal(first.scopeVersion, null)
  assert.deepEqual(await failRunPublication(id), { done: false })
  assert.deepEqual(read(id), first)

  fixture.prepare('UPDATE run_publications SET "leaseExpiresAt"=? WHERE "runId"=?').run(old, id)
  await assert.rejects(failRunPublication(id), stopsAfterClaim)
  const retry = read(id)
  assert.equal(retry.attempts, 2)
  assert.notEqual(retry.leaseToken, first.leaseToken)
  assert.equal(retry.status, 'processing')
  assert.equal(retry.issueId, 'fixture-task')
  assert.equal(retry.scopeVersion, null)
})

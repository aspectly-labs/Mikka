import assert from 'node:assert/strict'
import test from 'node:test'
import { sql } from 'drizzle-orm'
import { pgTable, text, uuid } from 'drizzle-orm/pg-core'
import { compileSql, querySql, type PgQueryExecutor } from './pg-sql'

const sampleTable = pgTable('sample_rows', {
  id: uuid('id').primaryKey(),
  label: text('label').notNull(),
})

test('compileSql renders pgTable identifiers and preserves array parameters via sql.param', () => {
  const ids = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222']
  const compiled = compileSql(
    sql`SELECT id FROM ${sampleTable} WHERE id = ANY(${sql.param(ids)}::uuid[]) AND label = ${'ok'}`,
  )
  assert.equal(compiled.sql, 'SELECT id FROM "sample_rows" WHERE id = ANY($1::uuid[]) AND label = $2')
  assert.deepEqual(compiled.params, [ids, 'ok'])
})

test('querySql forwards compiled text and params to executor.query preserving returned Date values', async () => {
  const seen: Array<{ text: string; params: unknown[] | undefined }> = []
  const createdAt = new Date('2027-01-02T15:00:00.000Z')
  const executor: PgQueryExecutor = {
    async query(text: string, params?: unknown[]) {
      seen.push({ text, params })
      return { rows: [{ id: 'row-1', createdAt }], rowCount: 1 } as never
    },
  } as unknown as PgQueryExecutor

  const result = await querySql<{ id: string; createdAt: Date }>(
    executor,
    sql`SELECT id, "createdAt" FROM ${sampleTable} WHERE id = ${'row-1'}`,
  )
  assert.deepEqual(seen, [{ text: 'SELECT id, "createdAt" FROM "sample_rows" WHERE id = $1', params: ['row-1'] }])
  assert.equal(result.rowCount, 1)
  assert.ok(result.rows[0]?.createdAt instanceof Date)
  assert.equal(result.rows[0]?.createdAt.toISOString(), createdAt.toISOString())
})

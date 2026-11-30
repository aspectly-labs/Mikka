import assert from 'node:assert/strict'
import test from 'node:test'
import { index, integer, pgTable, text, timestamp } from 'drizzle-orm/pg-core'
import {
  baselineDocument, canonicalType, defaultSql, diffInventories, inventoryDeclaredSchema,
  normalizeExpression, normalizePredicate, ratchetDifferences,
} from './schema-drift-lib.mjs'

const driftUsers = pgTable('drift_users', {
  id: text('id').primaryKey(),
  email: text('email').notNull(),
  retries: integer('retries').notNull().default(0),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
}, table => [index('drift_users_email_idx').on(table.email)])

function actualMatchingDeclared(declared) {
  const table = declared.tables.drift_users
  return {
    tables: {
      drift_users: {
        name: 'drift_users',
        columns: Object.fromEntries(Object.entries(table.columns).map(([name, column]) => [name, { ...column, position: undefined }])),
        constraints: structuredClone(table.constraints),
        indexes: structuredClone(table.indexes),
      },
    },
  }
}

test('canonical types and defaults use stable PostgreSQL spellings', () => {
  assert.equal(canonicalType('character varying(200)'), 'varchar(200)')
  assert.equal(canonicalType('timestamp without time zone'), 'timestamp')
  assert.equal(normalizeExpression("'pending'::text"), "'pending'")
  assert.equal(normalizeExpression("''::character varying"), "''")
  assert.equal(normalizeExpression(defaultSql({ installed: false, version: null })), '\'{"installed":false,"version":null}\'')
  assert.equal(normalizeExpression('\'{"version": null, "installed": false}\'::jsonb'), '\'{"installed":false,"version":null}\'')
  assert.equal(normalizePredicate('("botId" IS NOT NULL)'), 'botId IS NOT NULL')
})

test('a matching declared and migrated inventory is the no-drift control', () => {
  const declared = inventoryDeclaredSchema({ driftUsers })
  const actual = actualMatchingDeclared(declared)
  assert.deepEqual(diffInventories(declared, actual), [])
})

test('injected table, column, type, default, index and constraint drift is detected and attributable', () => {
  const declared = inventoryDeclaredSchema({ driftUsers })
  const actual = actualMatchingDeclared(declared)
  actual.tables.drift_users.columns.retries.type = 'bigint'
  actual.tables.drift_users.columns.retries.default = '1'
  delete actual.tables.drift_users.indexes.drift_users_email_idx
  delete actual.tables.drift_users.constraints['p:id']
  actual.tables.drift_users.columns.extraInjected = { type: 'text', nullable: true, hasDefault: false, default: null, generated: '' }
  actual.tables.injected_table = { name: 'injected_table', columns: {}, constraints: {}, indexes: {} }
  const differences = diffInventories(declared, actual)
  const kinds = differences.map(item => item.kind)
  for (const kind of ['missing-table-in-schema', 'missing-column-in-schema', 'column-type-mismatch', 'column-default-mismatch', 'missing-index-in-database', 'missing-constraint-in-database']) {
    assert.ok(kinds.includes(kind), `${kind} missing from ${kinds.join(',')}`)
  }
  assert.ok(differences.every(item => item.table))
})

test('generated column expressions are compared as generated columns, not defaults', () => {
  const declared = inventoryDeclaredSchema({ driftUsers })
  const actual = actualMatchingDeclared(declared)
  declared.tables.drift_users.columns.id.generated = 'always'
  actual.tables.drift_users.columns.id.generated = 'always'
  actual.tables.drift_users.columns.id.hasDefault = true
  actual.tables.drift_users.columns.id.default = 'generated expression'
  assert.deepEqual(diffInventories(declared, actual), [])
})

test('ratchet reports only fingerprints absent from the baseline and permits resolved debt', () => {
  const declared = inventoryDeclaredSchema({ driftUsers })
  const clean = actualMatchingDeclared(declared)
  const drifted = actualMatchingDeclared(declared)
  drifted.tables.injected_table = { name: 'injected_table', columns: {}, constraints: {}, indexes: {} }
  const first = diffInventories(declared, drifted)
  const baseline = baselineDocument(first)
  assert.equal(ratchetDifferences(first, baseline).newCount, 0)
  const resolved = ratchetDifferences(diffInventories(declared, clean), baseline)
  assert.equal(resolved.newCount, 0)
  assert.equal(resolved.resolvedCount, baseline.fingerprints.length)
  drifted.tables.other_new_table = { name: 'other_new_table', columns: {}, constraints: {}, indexes: {} }
  const added = ratchetDifferences(diffInventories(declared, drifted), baseline)
  assert.equal(added.newCount, 1)
  assert.equal(added.newDifferences[0].table, 'other_new_table')
})

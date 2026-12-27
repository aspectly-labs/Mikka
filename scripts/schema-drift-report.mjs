#!/usr/bin/env node
/** Phase-0 schema drift reporter: compare the schema produced by the tracked
 * hand-written migrations with the Drizzle table declarations in lib/db/schema.ts.
 * It never rewrites migrations and never emits SQL DDL. Default mode is report-only;
 * --fail-on-new is the optional ratchet once a baseline is supplied. */
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import pg from 'pg'
import {
  baselineDocument, canonicalType, diffInventories, differenceFingerprint, foreignKeyAction,
  inventoryDeclaredSchema, normalizeExpression, normalizePredicate, ratchetDifferences,
  sortDifferences, stableStringify, summarizeDifferences,
} from './schema-drift-lib.mjs'

const { Pool } = pg

function parseArgs(argv) {
  const options = { output: 'artifacts/schema-drift-report.json', baseline: '', writeBaseline: '', failOnNew: false, check: false }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    const [flag, inline] = arg.split('=', 2)
    const value = () => inline ?? argv[++index]
    if (flag === '--output') options.output = value()
    else if (flag === '--baseline') options.baseline = value()
    else if (flag === '--write-baseline') options.writeBaseline = value()
    else if (flag === '--fail-on-new') options.failOnNew = true
    else if (flag === '--check') options.check = true
    else throw new Error(`schema-drift-report: unknown argument ${arg}`)
  }
  return options
}

function parsePgArray(value) {
  if (Array.isArray(value)) return value.map(Number)
  const text = String(value ?? '').trim()
  if (!text) return []
  if (text.startsWith('{') && text.endsWith('}')) return text.slice(1, -1).split(',').filter(Boolean).map(Number)
  return text.split(/\s+/).filter(Boolean).map(Number)
}

function constraintKey(kind, columns, extra = '') {
  return `${kind}:${(columns ?? []).join(',')}${extra ? `:${extra}` : ''}`
}

async function introspectDatabase(connectionString, target) {
  const pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 5_000 })
  try {
    const columnRows = (await pool.query(`select c.relname as table_name, a.attnum, a.attname as column_name,
      pg_catalog.format_type(a.atttypid,a.atttypmod) as type, a.attnotnull as not_null,
      pg_get_expr(d.adbin,d.adrelid) as default_expression, a.attgenerated as generated, a.attidentity as identity
      from pg_class c join pg_namespace n on n.oid=c.relnamespace
      join pg_attribute a on a.attrelid=c.oid
      left join pg_attrdef d on d.adrelid=c.oid and d.adnum=a.attnum
      where n.nspname='public' and c.relkind='r' and a.attnum>0 and not a.attisdropped
      order by c.relname,a.attnum`)).rows

    const tables = {}
    const attributeNames = new Map()
    for (const row of columnRows) {
      const table = tables[row.table_name] ??= { name: row.table_name, targets: [target], columns: {}, constraints: {}, indexes: {} }
      if (!table.targets.includes(target)) table.targets.push(target)
      table.columns[row.column_name] = {
        type: canonicalType(row.type),
        nullable: !row.not_null,
        hasDefault: row.default_expression !== null,
        default: row.default_expression === null ? null : normalizeExpression(row.default_expression),
        generated: row.generated === 's' ? 'always' : row.generated === 'v' ? 'virtual' : '',
        identity: row.identity ?? '',
        position: row.attnum,
      }
      attributeNames.set(`${row.table_name}:${row.attnum}`, row.column_name)
    }

    const constraintRows = (await pool.query(`select c.relname as table_name, con.conname as name, con.contype as kind,
      con.conkey::text as columns, con.confkey::text as foreign_columns, ft.relname as foreign_table,
      con.confupdtype as on_update, con.confdeltype as on_delete, pg_get_constraintdef(con.oid) as definition,
      ix.indnullsnotdistinct as nulls_not_distinct
      from pg_constraint con join pg_class c on c.oid=con.conrelid join pg_namespace n on n.oid=c.relnamespace
      left join pg_class ft on ft.oid=con.confrelid
      left join pg_index ix on ix.indexrelid=con.conindid
      where n.nspname='public' and c.relkind='r' order by c.relname,con.conname`)).rows
    for (const row of constraintRows) {
      const table = tables[row.table_name]
      if (!table) continue
      const columns = parsePgArray(row.columns).map(attnum => attributeNames.get(`${row.table_name}:${attnum}`) ?? `#${attnum}`)
      if (row.kind === 'p' || row.kind === 'u') {
        table.constraints[constraintKey(row.kind, columns)] = {
          kind: row.kind, name: row.name, columns,
          ...(row.kind === 'u' ? { nullsNotDistinct: Boolean(row.nulls_not_distinct) } : {}),
        }
      } else if (row.kind === 'f') {
        const foreignColumns = parsePgArray(row.foreign_columns).map(attnum => attributeNames.get(`${row.foreign_table}:${attnum}`) ?? `#${attnum}`)
        const key = constraintKey('f', columns, `${row.foreign_table}(${foreignColumns.join(',')})`)
        table.constraints[key] = {
          kind: 'f', name: row.name, columns, foreignTable: row.foreign_table, foreignColumns,
          onUpdate: foreignKeyAction(row.on_update), onDelete: foreignKeyAction(row.on_delete),
        }
      } else if (row.kind === 'c') {
        table.constraints[constraintKey('c', [row.name])] = {
          kind: 'c', name: row.name, columns,
          expression: normalizePredicate(row.definition.replace(/^CHECK\s*/i, '')),
        }
      }
    }

    const indexRows = (await pool.query(`select t.relname as table_name, i.relname as name, ix.indisunique as unique,
      am.amname as method, ix.indkey::text as key_vector, ix.indoption::text as option_vector,
      coalesce(pg_get_expr(ix.indpred,ix.indrelid),'') as predicate, con.conname as constraint_name
      from pg_index ix join pg_class i on i.oid=ix.indexrelid join pg_class t on t.oid=ix.indrelid
      join pg_namespace n on n.oid=t.relnamespace join pg_am am on am.oid=i.relam
      left join pg_constraint con on con.conindid=ix.indexrelid
      where n.nspname='public' and t.relkind='r' and ix.indisvalid
      order by t.relname,i.relname`)).rows
    for (const row of indexRows) {
      const table = tables[row.table_name]
      if (!table || row.constraint_name) continue
      const attnums = parsePgArray(row.key_vector)
      const options = parsePgArray(row.option_vector)
      table.indexes[row.name] = {
        name: row.name,
        unique: Boolean(row.unique),
        method: row.method,
        columns: attnums.map((attnum, index) => ({
          name: attnum === 0 ? '<expression>' : attributeNames.get(`${row.table_name}:${attnum}`) ?? `#${attnum}`,
          order: (options[index] & 1) ? 'desc' : 'asc',
        })),
        predicate: normalizePredicate(row.predicate),
      }
    }
    return { target, tables, tableCount: Object.keys(tables).length }
  } finally { await pool.end().catch(() => {}) }
}

function sameStructure(left, right) {
  return stableStringify({ columns: left.columns, constraints: left.constraints, indexes: left.indexes }) === stableStringify({ columns: right.columns, constraints: right.constraints, indexes: right.indexes })
}

function mergeActualInventories(inventories) {
  const tables = {}
  const targetConflicts = []
  for (const inventory of inventories) {
    for (const [name, table] of Object.entries(inventory.tables)) {
      if (!tables[name]) {
        tables[name] = structuredClone(table)
        tables[name].targets = [inventory.target]
      } else if (sameStructure(tables[name], table)) {
        if (!tables[name].targets.includes(inventory.target)) tables[name].targets.push(inventory.target)
      } else {
        targetConflicts.push({ table: name, keptTarget: tables[name].targets[0], conflictingTarget: inventory.target })
        if (!tables[name].targets.includes(inventory.target)) tables[name].targets.push(inventory.target)
      }
    }
  }
  return { tables, tableCount: Object.keys(tables).length, targetConflicts }
}

function redactedTarget(connectionString) {
  try {
    const url = new URL(connectionString)
    return `${url.hostname}:${url.port || '5432'}${url.pathname}`
  } catch { return 'configured-database' }
}

const options = parseArgs(process.argv.slice(2))
const targetInputs = [
  ['MIKKA_DATABASE_URL', process.env.MIKKA_DATABASE_URL],
  ['DATABASE_URL', process.env.DATABASE_URL],
]
for (const [name, value] of targetInputs) if (!value) throw new Error(`schema-drift-report: ${name} is required`)
const uniqueTargets = [...new Map(targetInputs.filter(([, value]) => value).map(([name, value]) => [value, name])).entries()].map(([value, name]) => ({ name, value }))
const inventories = []
for (const target of uniqueTargets) inventories.push(await introspectDatabase(target.value, target.name))
const actual = mergeActualInventories(inventories)
const schemaModule = await import('../lib/db/schema.ts')
const expected = inventoryDeclaredSchema(schemaModule)
const differences = sortDifferences(diffInventories(expected, actual))
for (const conflict of actual.targetConflicts) differences.push({ kind: 'target-shape-conflict', table: conflict.table, ...conflict })
const sorted = sortDifferences(differences)
const fingerprints = sorted.map(differenceFingerprint)

let ratchet = null
if (options.baseline) {
  const { readFile } = await import('node:fs/promises')
  const baseline = JSON.parse(await readFile(options.baseline, 'utf8'))
  if (baseline?.schemaVersion !== 1 || !Array.isArray(baseline.fingerprints)) throw new Error('schema-drift-report: invalid baseline schemaVersion')
  ratchet = ratchetDifferences(sorted, baseline)
}

const report = {
  schemaVersion: 1,
  kind: 'mikka-schema-drift-report',
  generatedAt: new Date().toISOString(),
  inputs: {
    schemaModule: 'lib/db/schema.ts',
    migrationExecutor: 'scripts/migrate.mjs (unchanged hand-written migration path)',
    targets: uniqueTargets.map(target => ({ env: target.name, database: redactedTarget(target.value) })),
  },
  declared: { tableCount: expected.tableCount },
  migrated: { tableCount: actual.tableCount, targetConflictCount: actual.targetConflicts.length },
  summary: summarizeDifferences(sorted),
  ratchet,
  differences: sorted,
  fingerprints,
}
await mkdir(dirname(options.output), { recursive: true })
await writeFile(options.output, `${JSON.stringify(report, null, 2)}\n`)
if (options.writeBaseline) {
  await mkdir(dirname(options.writeBaseline), { recursive: true })
  await writeFile(options.writeBaseline, `${JSON.stringify(baselineDocument(sorted), null, 2)}\n`)
}
console.log(JSON.stringify({
  status: 'reported', report: options.output, tables: { declared: expected.tableCount, migrated: actual.tableCount },
  differences: report.summary, ratchet: ratchet ? { newCount: ratchet.newCount, resolvedCount: ratchet.resolvedCount, baselineFingerprintCount: ratchet.baselineFingerprintCount } : null,
}, null, 2))
if (ratchet?.newCount) {
  console.error('schema-drift-report: new differences not present in the ratchet baseline:')
  for (const item of ratchet.newDifferences.slice(0, 20)) console.error(JSON.stringify(item))
  if (ratchet.newCount > 20) console.error(`schema-drift-report: ... ${ratchet.newCount - 20} more`)
}
if ((options.check && sorted.length) || (options.failOnNew && ratchet?.newCount)) process.exitCode = 1

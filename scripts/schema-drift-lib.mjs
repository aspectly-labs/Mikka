import { createHash } from 'node:crypto'
import { getTableConfig } from 'drizzle-orm/pg-core'

/** Canonical type spelling used on both sides of the report. */
export function canonicalType(type) {
  const value = String(type ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
  if (value.startsWith('character varying')) return value.replace(/^character varying/, 'varchar')
  if (value === 'timestamp without time zone') return 'timestamp'
  return value
}

function quoteIdentifier(name) {
  return `"${String(name).replaceAll('"', '""')}"`
}

/** Render the small SQL subset drizzle uses in defaults, predicates and checks.
 * Column objects become their quoted column name; StringChunk arrays are joined.
 * This is inventory-only code and never sends the rendered text to PostgreSQL. */
export function renderSql(value) {
  if (value === undefined || value === null) return ''
  if (['string', 'number', 'boolean', 'bigint'].includes(typeof value)) return String(value)
  if (Array.isArray(value)) return value.map(renderSql).join('')
  if (Array.isArray(value.queryChunks)) return value.queryChunks.map(renderSql).join('')
  if (Array.isArray(value.value)) return value.value.map(renderSql).join('')
  if (typeof value.name === 'string' && typeof value.columnType === 'string') return quoteIdentifier(value.name)
  return String(value)
}

function sqlStringLiteral(text) {
  return `'${String(text).replaceAll("'", "''")}'`
}

/** Convert a drizzle default object to the SQL literal shape PostgreSQL reports. */
export function defaultSql(value) {
  if (value === undefined) return null
  if (value === null) return 'null'
  if (['string', 'number', 'boolean', 'bigint'].includes(typeof value)) {
    return typeof value === 'string' ? sqlStringLiteral(value) : String(value)
  }
  if (Array.isArray(value) || (typeof value === 'object' && !Array.isArray(value.queryChunks) && value.constructor?.name === 'Object')) {
    return sqlStringLiteral(JSON.stringify(value))
  }
  return renderSql(value)
}

function balancedOuterParens(text) {
  if (!text.startsWith('(') || !text.endsWith(')')) return false
  let depth = 0, quote = false
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (quote) {
      if (char === "'" && text[index + 1] === "'") index++
      else if (char === "'") quote = false
      continue
    }
    if (char === "'") quote = true
    else if (char === '(') depth++
    else if (char === ')') {
      depth--
      if (depth === 0 && index !== text.length - 1) return false
      if (depth < 0) return false
    }
  }
  return depth === 0
}

function stripOuterParens(text) {
  let out = text.trim()
  while (balancedOuterParens(out)) out = out.slice(1, -1).trim()
  return out
}

/** Normalize catalog expressions without pretending to be a SQL parser. Type is
 * compared separately, so a trailing simple cast is not meaningful here. */
export function normalizeExpression(input) {
  let out = String(input ?? '').trim().replace(/\s+/g, ' ')
  out = stripOuterParens(out)
  for (;;) {
    const next = out.replace(/::(?:"[^"]+"|character varying|[a-zA-Z_][\w]*(?:\[\])?)$/i, '')
    if (next === out) break
    out = stripOuterParens(next.trim())
  }
  // JSON defaults come back from the catalog with whitespace dictated by the
  // original hand-written SQL. Canonicalize their object key order/spacing.
  const jsonLiteral = out.match(/^'(\{.*\}|\[.*\])'$/s)
  if (jsonLiteral) {
    try { out = sqlStringLiteral(JSON.stringify(stableValue(JSON.parse(jsonLiteral[1])))) } catch { /* keep original text */ }
  }
  return out
}

/** Predicates and constraint expressions differ in optional quoting/parens between
 * drizzle-rendered SQL and pg_get_expr. Preserve identifier case but remove those
 * representation-only differences. */
export function normalizePredicate(input) {
  return normalizeExpression(String(input ?? '').replaceAll('"', '').replace(/::(?:text|character varying)/gi, ''))
    .replace(/\b(is\s+not\s+null|is\s+null|and|or)\b/gi, match => match.replace(/\s+/g, ' ').toUpperCase())
    .replace(/\s+([(),=<>])/g, '$1')
    .replace(/([(),=<>])\s+/g, '$1')
    .trim()
}

function constraintKey(kind, columns, extra = '') {
  return `${kind}:${(columns ?? []).join(',')}${extra ? `:${extra}` : ''}`
}

function foreignKeyAction(value) {
  return ({ a: 'no action', r: 'restrict', c: 'cascade', n: 'set null', d: 'set default' })[value] ?? String(value ?? 'no action')
}

function tableName(table) {
  try { return getTableConfig(table).name } catch { return undefined }
}

/** Build a deterministic inventory from lib/db/schema.ts exports. */
export function inventoryDeclaredSchema(schemaModule) {
  const tables = {}
  for (const [exportName, value] of Object.entries(schemaModule)) {
    let config
    try { config = getTableConfig(value) } catch { continue }
    if (!config?.name || config.schema) continue
    const columns = {}
    for (const [index, column] of config.columns.entries()) {
      columns[column.name] = {
        type: canonicalType(column.getSQLType()),
        nullable: !column.notNull,
        hasDefault: Boolean(column.hasDefault),
        default: column.hasDefault ? normalizeExpression(defaultSql(column.default)) : null,
        generated: column.generated?.type ?? '',
        position: index + 1,
      }
    }

    const constraints = {}
    const inlinePrimary = config.columns.filter(column => column.primary).map(column => column.name)
    for (const primary of config.primaryKeys ?? []) {
      const names = primary.columns?.map(column => column.name).filter(Boolean) ?? []
      if (names.length) constraints[constraintKey('p', names)] = { kind: 'p', columns: names }
    }
    if (!Object.values(constraints).some(item => item.kind === 'p') && inlinePrimary.length) {
      constraints[constraintKey('p', inlinePrimary)] = { kind: 'p', columns: inlinePrimary }
    }

    for (const column of config.columns.filter(item => item.isUnique)) {
      constraints[constraintKey('u', [column.name])] = { kind: 'u', columns: [column.name], nullsNotDistinct: false }
    }
    for (const unique of config.uniqueConstraints ?? []) {
      const names = unique.columns?.map(column => column.name).filter(Boolean) ?? []
      if (names.length) constraints[constraintKey('u', names)] = { kind: 'u', columns: names, nullsNotDistinct: Boolean(unique.nullsNotDistinct) }
    }

    for (const foreign of config.foreignKeys ?? []) {
      const reference = foreign.reference()
      const columns = reference.columns?.map(column => column.name).filter(Boolean) ?? []
      const foreignColumns = reference.foreignColumns?.map(column => column.name).filter(Boolean) ?? []
      const foreignTable = tableName(reference.foreignTable)
      if (!columns.length || !foreignTable || !foreignColumns.length) continue
      const key = constraintKey('f', columns, `${foreignTable}(${foreignColumns.join(',')})`)
      constraints[key] = {
        kind: 'f', columns, foreignTable, foreignColumns,
        onUpdate: foreignKeyAction(foreign.onUpdate), onDelete: foreignKeyAction(foreign.onDelete),
      }
    }

    for (const check of config.checks ?? []) {
      const expression = normalizePredicate(renderSql(check.value))
      const name = check.name || `unnamed:${expression}`
      constraints[constraintKey('c', [name])] = { kind: 'c', name, expression }
    }

    const indexes = {}
    for (const item of config.indexes ?? []) {
      const index = item.config
      if (!index?.name) continue
      indexes[index.name] = {
        name: index.name,
        unique: Boolean(index.unique),
        method: index.method ?? 'btree',
        columns: (index.columns ?? []).map(column => ({
          name: column.name,
          order: column.indexConfig?.order ?? 'asc',
          nulls: column.indexConfig?.nulls ?? 'last',
        })),
        predicate: normalizePredicate(renderSql(index.where)),
      }
    }

    tables[config.name] = { name: config.name, exportName, columns, constraints, indexes }
  }
  return { tables, tableCount: Object.keys(tables).length }
}

function sortedObjectEntries(object) {
  return Object.entries(object ?? {}).sort(([left], [right]) => left.localeCompare(right))
}

function diff(kind, table, detail) {
  return { kind, table, ...detail }
}

function sameColumns(left, right) {
  return JSON.stringify(left ?? []) === JSON.stringify(right ?? [])
}

function compareConstraints(expectedTable, actualTable, table, out) {
  const expected = expectedTable.constraints ?? {}
  const actual = actualTable.constraints ?? {}
  for (const [key, item] of sortedObjectEntries(expected)) {
    if (!actual[key]) {
      out.push(diff('missing-constraint-in-database', table, { constraint: key, expected: item }))
      continue
    }
    const problems = []
    if (item.kind === 'f') {
      for (const property of ['onUpdate', 'onDelete']) {
        if (item[property] !== actual[key][property]) problems.push({ property, expected: item[property], actual: actual[key][property] })
      }
    } else if (item.kind === 'u' && Boolean(item.nullsNotDistinct) !== Boolean(actual[key].nullsNotDistinct)) {
      problems.push({ property: 'nullsNotDistinct', expected: Boolean(item.nullsNotDistinct), actual: Boolean(actual[key].nullsNotDistinct) })
    } else if (item.kind === 'c' && normalizePredicate(item.expression) !== normalizePredicate(actual[key].expression)) {
      problems.push({ property: 'expression', expected: item.expression, actual: actual[key].expression })
    }
    if (problems.length) out.push(diff('constraint-definition-mismatch', table, { constraint: key, expected: item, actual: actual[key], problems }))
  }
  for (const [key, item] of sortedObjectEntries(actual)) {
    if (!expected[key]) out.push(diff('missing-constraint-in-schema', table, { constraint: key, actual: item }))
  }
}

function compareIndexes(expectedTable, actualTable, table, out) {
  const expected = expectedTable.indexes ?? {}
  const actual = actualTable.indexes ?? {}
  for (const [name, item] of sortedObjectEntries(expected)) {
    if (!actual[name]) {
      out.push(diff('missing-index-in-database', table, { index: name, expected: item }))
      continue
    }
    const problems = []
    for (const property of ['unique', 'method']) {
      if (item[property] !== actual[name][property]) problems.push({ property, expected: item[property], actual: actual[name][property] })
    }
    const expectedColumns = item.columns.map(column => `${column.name}:${column.order ?? 'asc'}`)
    const actualColumns = actual[name].columns.map(column => `${column.name}:${column.order ?? 'asc'}`)
    if (!sameColumns(expectedColumns, actualColumns)) problems.push({ property: 'columns', expected: item.columns, actual: actual[name].columns })
    if (normalizePredicate(item.predicate) !== normalizePredicate(actual[name].predicate)) problems.push({ property: 'predicate', expected: item.predicate, actual: actual[name].predicate })
    if (problems.length) out.push(diff('index-definition-mismatch', table, { index: name, expected: item, actual: actual[name], problems }))
  }
  for (const [name, item] of sortedObjectEntries(actual)) {
    if (!expected[name]) out.push(diff('missing-index-in-schema', table, { index: name, actual: item }))
  }
}

/** Compare two inventory shapes. Details outside common tables are intentionally
 * summarized as missing-table entries instead of thousands of nested duplicates. */
export function diffInventories(expected, actual) {
  const out = []
  const expectedTables = expected.tables ?? {}
  const actualTables = actual.tables ?? {}
  for (const [table, actualItem] of sortedObjectEntries(actualTables)) {
    if (!expectedTables[table]) out.push(diff('missing-table-in-schema', table, { actual: { targets: actualItem.targets ?? [] } }))
  }
  for (const [table, expectedItem] of sortedObjectEntries(expectedTables)) {
    if (!actualTables[table]) out.push(diff('missing-table-in-database', table, { expected: { exportName: expectedItem.exportName } }))
  }
  for (const [table, expectedItem] of sortedObjectEntries(expectedTables)) {
    const actualItem = actualTables[table]
    if (!actualItem) continue
    for (const [column, expectedColumn] of sortedObjectEntries(expectedItem.columns)) {
      const actualColumn = actualItem.columns[column]
      if (!actualColumn) {
        out.push(diff('missing-column-in-database', table, { column, expected: expectedColumn }))
        continue
      }
      if (canonicalType(expectedColumn.type) !== canonicalType(actualColumn.type)) {
        out.push(diff('column-type-mismatch', table, { column, expected: expectedColumn.type, actual: actualColumn.type }))
      }
      if (Boolean(expectedColumn.nullable) !== Boolean(actualColumn.nullable)) {
        out.push(diff('column-nullability-mismatch', table, { column, expected: expectedColumn.nullable, actual: actualColumn.nullable }))
      }
      // PostgreSQL stores a generated expression in pg_attrdef too; it is not
      // a default. The generated kind itself is compared just below.
      if (!(expectedColumn.generated || actualColumn.generated) && (Boolean(expectedColumn.hasDefault) !== Boolean(actualColumn.hasDefault) || normalizeExpression(expectedColumn.default) !== normalizeExpression(actualColumn.default))) {
        out.push(diff('column-default-mismatch', table, { column, expected: expectedColumn.hasDefault ? expectedColumn.default : null, actual: actualColumn.hasDefault ? actualColumn.default : null }))
      }
      if ((expectedColumn.generated ?? '') !== (actualColumn.generated ?? '')) {
        out.push(diff('column-generated-mismatch', table, { column, expected: expectedColumn.generated ?? '', actual: actualColumn.generated ?? '' }))
      }
    }
    for (const [column, actualColumn] of sortedObjectEntries(actualItem.columns)) {
      if (!expectedItem.columns[column]) out.push(diff('missing-column-in-schema', table, { column, actual: actualColumn }))
    }
    compareConstraints(expectedItem, actualItem, table, out)
    compareIndexes(expectedItem, actualItem, table, out)
  }
  return sortDifferences(out)
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]))
  }
  return value
}

export function stableStringify(value) {
  return JSON.stringify(stableValue(value))
}

export function differenceFingerprint(item) {
  return createHash('sha256').update(stableStringify(item)).digest('hex')
}

export function sortDifferences(differences) {
  return [...differences].sort((left, right) => stableStringify(left).localeCompare(stableStringify(right)))
}

export function summarizeDifferences(differences) {
  const byKind = {}
  for (const item of differences) byKind[item.kind] = (byKind[item.kind] ?? 0) + 1
  return { total: differences.length, byKind: Object.fromEntries(Object.entries(byKind).sort(([a], [b]) => a.localeCompare(b))) }
}

export function ratchetDifferences(differences, baseline) {
  const current = new Map(differences.map(item => [differenceFingerprint(item), item]))
  const old = new Set(baseline?.fingerprints ?? [])
  const newDifferences = [...current.entries()].filter(([fingerprint]) => !old.has(fingerprint)).map(([, item]) => item)
  const currentFingerprints = new Set(current.keys())
  const resolvedFingerprints = [...old].filter(fingerprint => !currentFingerprints.has(fingerprint)).sort()
  return {
    baselineFingerprintCount: old.size,
    currentFingerprintCount: current.size,
    newCount: newDifferences.length,
    resolvedCount: resolvedFingerprints.length,
    newDifferences: sortDifferences(newDifferences),
    resolvedFingerprints,
  }
}

export function baselineDocument(differences) {
  return {
    schemaVersion: 1,
    kind: 'mikka-schema-drift-ratchet-baseline',
    fingerprints: [...new Set(differences.map(differenceFingerprint))].sort(),
  }
}

export { foreignKeyAction }

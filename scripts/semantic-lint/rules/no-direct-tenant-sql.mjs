/**
 * Ratchet for mikka-cloud#633: tenant-table SQL belongs behind scoped readers.
 * The baseline is a multiset of normalized SQL-string fingerprints, not a raw
 * occurrence count: replacing one direct statement with another at the same
 * count is a finding. Static string concatenation/templates are folded through
 * the TypeScript AST so indirect table spellings cannot evade the rule.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const RULE_NAME = 'no-direct-tenant-sql'
// The single approved dynamic keyset implementation for account export. Its
// internal spec objects are audited in this file; every other dynamic tenant
// SQL builder shape is forbidden rather than merely counted.
export const ALLOWLIST = Object.freeze(['lib/tenant-data/export-readers.ts'])

const baselinePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'tenant-sql-baseline.json')
const BASELINE = Object.freeze(JSON.parse(fs.readFileSync(baselinePath, 'utf8')))
const TENANT_TABLE_PATTERN = '(?:artifacts|artifact_versions|agent_runs|run_messages|run_captures|run_checkpoints|issues|bots|coordinator_messages|chat_attachments)'
const TENANT_TABLE_RE = new RegExp(`\\b(${TENANT_TABLE_PATTERN})\\b`, 'i')
const PRE_FILTER_RE = /(?:artifacts|artifact_versions|agent_runs|run_messages|run_captures|run_checkpoints|issues|bots|coordinator_messages|chat_attachments|_runs|artifact_|coordinator_|chat_)/i
const NON_PROD_FILE_RE = /^(?:tests\/|apps\/[^/]+\/test\/|packages\/[^/]+\/test\/)|(?:\.(?:test|spec|integration|db-cases))\.[cm]?[jt]sx?$/i
const BARE_IDENT_RE = /^[a-z_][a-z0-9_]*$/i
const DOTTED_RPC_RE = /^(?!(?:public|pg_catalog)\.)[a-z][a-z0-9-]*\.[a-z][a-z0-9]*$/i
const ROUTE_PATH_RE = /^\/[a-z0-9_.\-[\]{}:/]+(?:\?[^\s]*)?$/i
const PERMISSION_SCOPE_RE = /^[a-z][a-z0-9_-]*:(?!:)[a-z][a-z0-9_:*.-]*$/i
const KEBAB_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)+$/i
const SQL_STATEMENT_RE = new RegExp(
  [
    '\\b(?:select|insert|update|delete|truncate|returning|on\\s+conflict|lock\\s+table',
    '|for\\s+(?:update|share|no\\s+key\\s+update|key\\s+share)|group\\s+by|order\\s+by',
    '|merge\\s+into|copy\\s+|explain\\s+|vacuum\\s+|analyze\\s+|reindex\\s+|grant\\s+|revoke\\s+',
    '|with\\s+(?:recursive\\s+)?[a-z_"][a-z0-9_"]*\\s+as\\s*\\(|union(?:\\s+all)?\\s+select)\\b',
    '|\\b(?:create|alter|drop)\\s+(?:temp(?:orary)?\\s+|unlogged\\s+|unique\\s+|or\\s+replace\\s+|materialized\\s+)?(?:table|index|view|trigger|policy)\\b',
    `|\\b(?:from|join|into|references)\\s+(?:only\\s+)?(?:"?[a-z_][a-z0-9_]*"?\\s*\\.\\s*)?"?${TENANT_TABLE_PATTERN}"?\\b`,
    `|\\b(?:from|join)\\s+(?:only\\s+)?(?:"?[a-z_][a-z0-9_]*"?\\s*\\.\\s*)?"?[a-z_][a-z0-9_]*"?(?:\\s+(?:as\\s+)?[a-z_][a-z0-9_]*)?\\s*,\\s*(?:"?[a-z_][a-z0-9_]*"?\\s*\\.\\s*)?"?${TENANT_TABLE_PATTERN}"?\\b`,
    '|\\b(?:inner|left|right|full|cross|natural|lateral)\\s+(?:outer\\s+)?join\\b',
    '|\\b(?:from|join)\\s+\\(',
    '|\\b(?:where|having)\\b[\\s\\S]*?(?:=|!=|<>|<|>|\\bin\\s*\\(|\\bis\\s+(?:not\\s+)?null\\b|\\$\\d|\\bexists\\s*\\(|\\blike\\b|\\bilike\\b)',
    '|\\bexists\\s*\\(',
    '|\\bset\\s+"?[a-z_][a-z0-9_]*"?\\s*=',
    '|\\bvalues\\s*\\(',
    '|\\b(?:limit\\s+(?:\\d+|\\$\\d+|all)|offset\\s+(?:\\d+|\\$\\d+))\\b',
    `|\\b${TENANT_TABLE_PATTERN}\\s*\\.\\s*"?[a-z_][a-z0-9_]*"?\\s*(?:=|!=|<>|<|>|::|\\bis\\b|\\bin\\b|\\blike\\b|\\bilike\\b|->|->>)`,
  ].join(''),
  'i',
)
const TABLE_ALIAS_FRAGMENT_RE = new RegExp(
  `^(?:(?:[a-z_][a-z0-9_]*\\.)?"?${TENANT_TABLE_PATTERN}"?(?:\\s+(?:as\\s+)?[a-z_][a-z0-9_]*)?(?:\\s*,\\s*)?)+$`,
  'i',
)

function normalizeSqlish(value) {
  return value
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n\r]*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

function fingerprint(value) {
  return crypto.createHash('sha256').update(normalizeSqlish(value)).digest('hex').slice(0, 24)
}

function looksLikeTenantSql(value, { inSqlSink = false } = {}) {
  const normalized = normalizeSqlish(value)
  if (!TENANT_TABLE_RE.test(normalized)) return false
  if (inSqlSink) return true
  // Structured wire identifiers, routes, permission scopes, and kebab tokens
  // outside SQL sinks are never SQL statements or table fragments.
  if (DOTTED_RPC_RE.test(normalized)) return false
  if (ROUTE_PATH_RE.test(normalized)) return false
  if (PERMISSION_SCOPE_RE.test(normalized)) return false
  if (KEBAB_ID_RE.test(normalized)) return false
  if (SQL_STATEMENT_RE.test(normalized)) return true
  if (TABLE_ALIAS_FRAGMENT_RE.test(normalized)) return true
  // Multi-word prose outside any SQL sink with zero SQL syntax is not SQL.
  if (/\s/.test(normalized)) return false
  return true
}

function isEqualityOperator(kind, ts) {
  return kind === ts.SyntaxKind.EqualsEqualsToken
    || kind === ts.SyntaxKind.EqualsEqualsEqualsToken
    || kind === ts.SyntaxKind.ExclamationEqualsToken
    || kind === ts.SyntaxKind.ExclamationEqualsEqualsToken
}

function isKeysetSpecObject(node, ts) {
  if (!ts.isObjectLiteralExpression(node)) return false
  const names = new Set()
  for (const property of node.properties) {
    if (!ts.isPropertyAssignment(property)) continue
    if (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) {
      names.add(property.name.text)
    }
  }
  return ['select', 'from', 'where', 'order'].every(name => names.has(name))
}

function childEntersSqlSink(parent, child, ts) {
  if (ts.isTaggedTemplateExpression(parent) && parent.template === child) {
    const tag = parent.tag
    if (ts.isIdentifier(tag) && /^(?:sql|pgStatement|sqlStatement)$/.test(tag.text)) return true
    if (ts.isPropertyAccessExpression(tag) && tag.name.text === 'sql') return true
    return false
  }
  if (ts.isCallExpression(parent) && parent.arguments.includes(child)) {
    const expr = parent.expression
    if (ts.isIdentifier(expr) && /^(?:sql|pgStatement|sqlStatement)$/.test(expr.text)) return true
    if (ts.isPropertyAccessExpression(expr)) {
      if (expr.name.text === 'raw') return true
      if (/^(?:query|execute|unsafe|prepare)$/.test(expr.name.text) && parent.arguments[0] === child) return true
    }
    return false
  }
  if (isKeysetSpecObject(parent, ts)) return true
  return false
}

function collectPgTableIdentifiers(sf, ts) {
  const identifiers = new Set()
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
    if (stmt.moduleSpecifier.text !== 'drizzle-orm/pg-core') continue
    const bindings = stmt.importClause?.namedBindings
    if (!bindings || !ts.isNamedImports(bindings)) continue
    for (const element of bindings.elements) {
      const imported = element.propertyName ? element.propertyName.text : element.name.text
      if (imported === 'pgTable') identifiers.add(element.name.text)
    }
  }
  return identifiers
}

function isSimpleStringNode(node, ts) {
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)
}

function isNonSqlAstContext(node, parent, inSqlSink, pgTableIds, ts) {
  if (!parent) return false
  // Dynamic import('...') module specifier.
  if (ts.isCallExpression(parent) && parent.expression.kind === ts.SyntaxKind.ImportKeyword && parent.arguments[0] === node) {
    return true
  }
  // Drizzle pgTable('<tableName>', ...) declaration bound to drizzle-orm/pg-core.
  if (
    ts.isCallExpression(parent)
    && ts.isIdentifier(parent.expression)
    && pgTableIds.has(parent.expression.text)
    && parent.arguments[0] === node
    && parent.arguments.length >= 2
    && isSimpleStringNode(node, ts)
    && BARE_IDENT_RE.test(node.text)
  ) {
    return true
  }
  if (inSqlSink) return false
  // Property membership check ("issues" in error).
  if (
    ts.isBinaryExpression(parent)
    && parent.operatorToken.kind === ts.SyntaxKind.InKeyword
    && parent.left === node
    && isSimpleStringNode(node, ts)
    && BARE_IDENT_RE.test(node.text)
  ) {
    return true
  }
  // Tag equality comparisons and switch case labels (event === 'issues', case 'issues':).
  if (
    isSimpleStringNode(node, ts)
    && BARE_IDENT_RE.test(node.text)
    && (
      (ts.isCaseClause(parent) && parent.expression === node)
      || (ts.isBinaryExpression(parent) && isEqualityOperator(parent.operatorToken.kind, ts))
    )
  ) {
    return true
  }
  // JS object property keys outside SQL sinks unless the key itself contains SQL syntax.
  if (
    ts.isPropertyAssignment(parent)
    && parent.name === node
    && isSimpleStringNode(node, ts)
    && !SQL_STATEMENT_RE.test(normalizeSqlish(node.text))
  ) {
    return true
  }
  return false
}

function collectStaticBindings(sf, ts) {
  const bindings = new Map()
  const evaluate = (node, depth = 0) => {
    if (!node || depth > 24) return undefined
    if (isSimpleStringNode(node, ts)) return node.text
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression?.(node)) return evaluate(node.expression, depth + 1)
    if (ts.isTemplateExpression(node)) {
      let out = node.head.text
      for (const span of node.templateSpans) {
        const value = evaluate(span.expression, depth + 1)
        if (value === undefined) return undefined
        out += value + span.literal.text
      }
      return out
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = evaluate(node.left, depth + 1)
      const right = evaluate(node.right, depth + 1)
      return left !== undefined && right !== undefined ? left + right : undefined
    }
    if (ts.isIdentifier(node)) return bindings.get(node.text)
    return undefined
  }
  // A small fixed-point pass handles declarations that refer to earlier local constants.
  const declarations = []
  const collect = node => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) declarations.push(node)
    ts.forEachChild(node, collect)
  }
  collect(sf)
  for (let round = 0; round < 4; round++) {
    for (const declaration of declarations) {
      const value = evaluate(declaration.initializer)
      if (value !== undefined) bindings.set(declaration.name.text, value)
    }
  }
  return { bindings, evaluate }
}

export function tenantOccurrences(source, ts, sf) {
  const { evaluate } = collectStaticBindings(sf, ts)
  const pgTableIds = collectPgTableIdentifiers(sf, ts)
  const occurrences = []
  const seenExpressionPositions = new Set()
  const record = (node, value, inSqlSink) => {
    if (!value || !looksLikeTenantSql(value, { inSqlSink })) return
    occurrences.push({ pos: node.getStart(sf), hash: fingerprint(value), table: TENANT_TABLE_RE.exec(normalizeSqlish(value))[1].toLowerCase() })
  }
  const visit = (node, parent, inSqlSink, parentPlusFolded) => {
    if (ts.isTypeNode(node)) return
    if (isNonSqlAstContext(node, parent, inSqlSink, pgTableIds, ts)) return
    let value
    let foldedPlus = false
    if (isSimpleStringNode(node, ts) || ts.isTemplateExpression(node) || ts.isIdentifier(node)) {
      value = evaluate(node)
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      // Record only the outermost folded concatenation; if an outer '+' contains
      // a dynamic operand and cannot fold, still evaluate its static subtrees.
      if (!parentPlusFolded) {
        value = evaluate(node)
        foldedPlus = value !== undefined
      } else {
        foldedPlus = true
      }
    }
    if (value !== undefined && !seenExpressionPositions.has(node.pos)) {
      seenExpressionPositions.add(node.pos)
      record(node, value, inSqlSink)
    }
    ts.forEachChild(node, child => {
      if (child === node.moduleSpecifier) return
      const nextSink = inSqlSink || childEntersSqlSink(node, child, ts)
      visit(child, node, nextSink, foldedPlus)
    })
  }
  visit(sf, undefined, false, false)
  return occurrences
}

function dynamicSpecNodes(ts, sf) {
  const nodes = []
  const visit = node => {
    if (isKeysetSpecObject(node, ts)) {
      const from = node.properties.find(property => ts.isPropertyAssignment(property) && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) && property.name.text === 'from')
      const literal = from && ts.isPropertyAssignment(from) && isSimpleStringNode(from.initializer, ts) ? from.initializer.text : undefined
      // Static account-data keysets are not tenant SQL. A tenant table in a
      // literal is already fingerprinted; an indirect/dynamic from is what must fail closed.
      if (literal === undefined) nodes.push(node)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return nodes
}

function countsByHash(occurrences) {
  const counts = new Map()
  for (const occurrence of occurrences) counts.set(occurrence.hash, (counts.get(occurrence.hash) ?? 0) + 1)
  return counts
}

export const noDirectTenantSqlRule = Object.freeze({
  name: RULE_NAME,
  description: 'Tenant-table SQL must enter through the TenantScope data-access layer; baseline SQL fingerprints may only be removed, never replaced or added.',
  allowlist: ALLOWLIST,
  matchesFile(relPath) {
    return !NON_PROD_FILE_RE.test(relPath)
      && !isAllowedPathForRule(relPath)
      && relPath !== 'scripts/semantic-lint/tenant-sql-baseline.json'
  },
  mightMatch(source) {
    return PRE_FILTER_RE.test(source)
  },
  check(ctx) {
    const sf = ctx.getSourceFile()
    const occurrences = tenantOccurrences(ctx.source, ctx.ts, sf)
    const baselineEntry = BASELINE[ctx.relPath]
    const baselineCounts = new Map(Object.entries(typeof baselineEntry === 'object' && baselineEntry !== null ? baselineEntry.fingerprints ?? {} : {}))
    const currentCounts = countsByHash(occurrences)
    const reported = new Set()
    for (const occurrence of occurrences) {
      const allowed = baselineCounts.get(occurrence.hash) ?? 0
      const current = currentCounts.get(occurrence.hash) ?? 0
      if (current <= allowed) continue
      if (reported.has(occurrence.hash)) continue
      reported.add(occurrence.hash)
      ctx.report(occurrence.pos, `Direct or dynamic tenant SQL for "${occurrence.table}" bypasses the TenantScope data-access layer. Move this read/write behind the approved scoped reader; same-count SQL replacement is not permitted.`)
    }
    if (!isAllowedPathForRule(ctx.relPath)) {
      for (const node of dynamicSpecNodes(ctx.ts, sf)) {
        ctx.report(node, 'Dynamic select/from/where/order tenant SQL builders are forbidden outside lib/tenant-data/export-readers.ts; route the operation through the approved scoped reader.')
      }
    }
  },
})

function isAllowedPathForRule(relPath) {
  return ALLOWLIST.includes(relPath)
}

export default noDirectTenantSqlRule

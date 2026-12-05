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
const TENANT_TABLE_RE = /\b(artifacts|artifact_versions|agent_runs|run_messages|run_captures|run_checkpoints|issues|bots|coordinator_messages|chat_attachments)\b/i
const PRE_FILTER_RE = /(?:artifacts|artifact_versions|agent_runs|run_messages|run_captures|run_checkpoints|issues|bots|coordinator_messages|chat_attachments|_runs|artifact_|coordinator_|chat_)/i
const TEST_FILE_RE = /\.test\.[cm]?[jt]sx?$/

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

function looksLikeTenantSql(value) {
  const normalized = normalizeSqlish(value)
  // Wire action names and schema keys may contain domain nouns such as
  // `issues`/`artifacts`/`bots` without being SQL. The ratchet is about tenant SQL,
  // so require an actual SQL verb or relational clause before fingerprinting.
  const table = TENANT_TABLE_RE.exec(normalized)
  if (!table) return false
  // A bare table name is SQL-builder input even before it is embedded in a
  // larger statement; dotted wire action names such as `issues.get...` are not.
  return normalized === table[1].toLowerCase() || /\b(?:select|insert|update|delete|with|from|join)\b/i.test(normalized)
}

function collectStaticBindings(sf, ts) {
  const bindings = new Map()
  const evaluate = (node, depth = 0) => {
    if (!node || depth > 24) return undefined
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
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
  const occurrences = []
  const seenExpressionPositions = new Set()
  const record = (node, value) => {
    if (!value || !looksLikeTenantSql(value)) return
    occurrences.push({ pos: node.getStart(sf), hash: fingerprint(value), table: TENANT_TABLE_RE.exec(normalizeSqlish(value))[1].toLowerCase() })
  }
  const visit = node => {
    let value
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) value = evaluate(node)
    else if (ts.isIdentifier(node)) value = evaluate(node)
    else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      // Record only the outermost concatenation, while child literals remain
      // visible for cases where the full expression cannot be folded.
      let parent = node.parent
      if (!(parent && ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.PlusToken)) value = evaluate(node)
    }
    if (value !== undefined && !seenExpressionPositions.has(node.pos)) {
      seenExpressionPositions.add(node.pos)
      record(node, value)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return occurrences
}

function dynamicSpecNodes(ts, sf) {
  const nodes = []
  const visit = node => {
    if (ts.isObjectLiteralExpression(node)) {
      const names = new Set(node.properties.map(property => ts.isPropertyAssignment(property) && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) ? property.name.text : null).filter(Boolean))
      if (['select', 'from', 'where', 'order'].every(name => names.has(name))) {
        const from = node.properties.find(property => ts.isPropertyAssignment(property) && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) && property.name.text === 'from')
        const literal = from && ts.isPropertyAssignment(from) && (ts.isStringLiteral(from.initializer) || ts.isNoSubstitutionTemplateLiteral(from.initializer)) ? from.initializer.text : undefined
        // Static account-data keysets are not tenant SQL. A tenant table in a
        // literal is already fingerprinted; an indirect/dynamic from is what must fail closed.
        if (literal === undefined) nodes.push(node)
      }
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
    return !TEST_FILE_RE.test(relPath) && relPath !== 'scripts/semantic-lint/tenant-sql-baseline.json'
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

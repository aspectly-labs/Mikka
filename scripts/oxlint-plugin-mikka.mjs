/**
 * Oxlint JS plugin enforcing Mikka's anti-hardcoding gates (Issue #3342):
 *   - mikka/no-raw-process-env (G1)
 *   - mikka/no-plan-name-branching (G3)
 *   - mikka/no-hardcoded-model-ids (G4)
 *   - mikka/no-hardcoded-hosts (G5)
 *
 * Each rule supports an optional ratchet baseline at
 * `scripts/baselines/<rule-name>.json`. When the baseline file is absent,
 * zero tolerance applies (0 allowed). When present, only listed files up to
 * their recorded max count are suppressed; any new file or any count increase
 * fails immediately.
 */
import fs from 'node:fs'
import path from 'node:path'

export const PLUGIN_NAME = 'mikka'
export const BASELINE_DIR = 'scripts/baselines'

export const PLAN_IDENTIFIERS = Object.freeze([
  'plan',
  'entitlementPlan',
  'billingPlan',
  'workspacePlan',
  'currentPlan',
  'orgPlan',
  'planId',
  'planName',
])
export const PLAN_IDENTIFIER_PATTERN = /(?:^|_)(?:plan|entitlementPlan|billingPlan|workspacePlan|currentPlan|orgPlan|planId|planName)$/i
export const PLAN_NAME_LITERALS = Object.freeze(['free', 'pro', 'enterprise', 'starter', 'max'])
export const EDITION_IDENTIFIER_PATTERN = /(?:^|_)(?:edition|workspaceEdition)$/i
export const PLAN_EDITION_LITERALS = Object.freeze(['team_free', 'team_pro', 'enterprise'])

export const HARDCODED_MODEL_ID_PATTERN = /(?:^|[\s/.,:'"`([])(?:claude-|gpt-|gemini-)[a-z0-9._:-]+/i
export const HARDCODED_MODEL_ID_REGEX_PATTERN = /(?:^|[\s/.,:'"`([^|?)]|\\b)(?:claude-|gpt-|gemini-)[a-z0-9._:-]+/i
export const HARDCODED_HOST_PATTERN =
  /127\.0\.0\.1|localhost|product\.internal|\[::1\]|(?:^|[\s/=,;'"`(@])(?:::1)(?=$|[\s/=,;'"`)?#])/i
export const HARDCODED_HOST_REGEX_PATTERN =
  /127\\?\.0\\?\.0\\?\.1|localhost|product\\?\.internal|\\\[::1\\\]|(?:^|[\s/=,;'"`(@^|?)])(?:::1)(?=$|[\s/=,;'"`)?#$|(])/i

export const RULE_ALLOWLISTS = Object.freeze({
  'no-raw-process-env': Object.freeze([
    'lib/env/**',
    'scripts/**',
    'tests/**',
    '**/test/**',
    '**/tests/**',
    '**/fixtures/**',
    '**/*.test.*',
    '**/*.db.test.*',
    '**/*.spec.*',
    '**/*.fixture.*',
    '**/*.bench.*',
    '**/testing/**',
    'cloudflare/api/start.mjs',
    'services/credential-broker/server.mjs',
    'services/credential-broker/src/env.ts',
    'playwright*.config.*',
    'next.config.*',
    'drizzle.config.*',
  ]),
  'no-plan-name-branching': Object.freeze([
    'lib/governance/policy.ts',
    'lib/governance/capabilities.ts',
    'lib/governance/provisioning.ts',
    'lib/billing/catalog.ts',
    'lib/billing/resource-plan.ts',
    'lib/billing/subscription-webhook.ts',
    'scripts/**',
    'tests/**',
    '**/*.test.*',
    '**/*.db.test.*',
    '**/*.spec.*',
  ]),
  'no-hardcoded-model-ids': Object.freeze([
    'scripts/**',
    'tests/**',
    '**/test/**',
    '**/tests/**',
    '**/fixtures/**',
    '**/*.test.*',
    '**/*.db.test.*',
    '**/*.spec.*',
    '**/*.fixture.*',
    '**/*.bench.*',
    '**/testing/**',
  ]),
  'no-hardcoded-hosts': Object.freeze([
    'lib/env/**',
    'scripts/**',
    'tests/**',
    '**/test/**',
    '**/tests/**',
    '**/fixtures/**',
    '**/*.test.*',
    '**/*.db.test.*',
    '**/*.spec.*',
    '**/*.fixture.*',
    '**/*.bench.*',
    '**/testing/**',
    'apps/desktop/scripts/**',
    'apps/api/scripts/**',
    'cloudflare/api/ops-alert-forwarder.mjs',
    'playwright*.config.*',
  ]),
  'require-suppression-reason': Object.freeze([]),
  'no-retired-module-import': Object.freeze([
    'app/actions/projects.ts',
    'app/actions/projects.test.ts',
  ]),
  'no-direct-low-level-client': Object.freeze([
    'lib/db/**', 'services/credential-broker/src/db.ts', 'scripts/**', 'tests/**', '**/test/**', '**/tests/**', '**/fixtures/**',
    '**/*.test.*', '**/*.db.test.*', '**/*.spec.*', '**/*.fixture.*', '**/*.bench.*', '**/testing/**',
    'apps/api/scripts/**', 'apps/desktop/scripts/**',
  ]),
  'no-handrolled-primitive-or-shim': Object.freeze([
    'lib/primitives/**', 'scripts/**', 'tests/**', '**/test/**', '**/tests/**', '**/fixtures/**',
    '**/*.test.*', '**/*.db.test.*', '**/*.spec.*', '**/*.fixture.*', '**/*.bench.*', '**/testing/**',
  ]),
  'no-test-timeout-or-unreasoned-skip': Object.freeze([]),
  'no-raw-mcp-registration': Object.freeze([
    'app/api/mcp/route.ts',
    'app/api/runs/mcp/[toolkit]/route.ts',
    'lib/plugins/run-mcp-handler.ts',
    'lib/mcp/tool-lifetime.ts',
    'scripts/**',
    'tests/**',
    '**/test/**',
    '**/tests/**',
    '**/fixtures/**',
    '**/*.test.*',
    '**/*.db.test.*',
    '**/*.spec.*',
    '**/*.fixture.*',
  ]),
})

export const DIRECT_LOW_LEVEL_CLIENT_PACKAGES = Object.freeze([
  'ioredis', 'redis', '@upstash/redis', 'bullmq', 'bull', 'pg-boss', 'graphile-worker', 'unstorage',
])

export const CANONICAL_PRIMITIVE_SYMBOLS = Object.freeze(new Set([
  'defineRoute', 'createRouteGuard', 'workspaceErrorResponse',
  'toMikkaErrorContract', 'isMikkaErrorContract', 'attachErrorContract',
  'jsonbFlagIsTrue', 'jsonbFlagIsNotTrue', 'jsonbFlagIsNotFalse', 'jsonbSafeBool', 'jsonbUnsetOrFalse',
  'jsonbText', 'jsonbSafeInt', 'jsonbSafeBigInt', 'jsonbSafeNumeric', 'jsonbSafeDouble', 'jsonbSafeUuid',
]))

export const UNREGISTERED_SHIM_EXPORT_RE =
  /^(?:(?:legacy|compat|backcompat)[A-Z][A-Za-z0-9_]*|[A-Za-z0-9_]+(?:CompatShim|LegacyShim|Backcompat))$/

export const DEFAULT_COMPAT_LEDGER_PATH = 'scripts/compat-lifecycle-ledger.json'

export function isDirectLowLevelClientPackage(specifier) {
  if (typeof specifier !== 'string' || !specifier) return null
  for (const pkg of DIRECT_LOW_LEVEL_CLIENT_PACKAGES) {
    if (specifier === pkg || specifier.startsWith(`${pkg}/`)) return pkg
  }
  return null
}

export function isCanonicalPrimitiveSymbol(name) {
  return typeof name === 'string' && CANONICAL_PRIMITIVE_SYMBOLS.has(name)
}

export function isUnregisteredShimExportName(name) {
  return typeof name === 'string' && UNREGISTERED_SHIM_EXPORT_RE.test(name)
}

export const RETIRED_MODULE_TARGETS = Object.freeze({
  'lib/run-chain': 'ADR 2026-12-06-1325 (R6): recursive Run Chain inference is retiring in favor of direct Thread ownership (run.thread_id). Do not add new callers.',
  'app/actions/projects': 'ADR 2026-12-06-1325 (R6): legacy Project actions are retiring in favor of Environment (workspace_environments). Do not add new callers.',
  'lib/db/project-schema': 'ADR 2026-12-06-1325 (R6): legacy Project DB schema is retiring in favor of Environment (workspace_environments). Do not add new callers.',
  'lib/db/projects': 'ADR 2026-12-06-1325 (R6): legacy Project DB helpers are retiring in favor of Environment (workspace_environments). Do not add new callers.',
  'lib/db/project-map-schema': 'ADR 2026-12-06-1325 (R6): legacy Project Map DB schema is retiring in favor of Workspace/Environment scope. Do not add new callers.',
  'lib/project-access': 'ADR 2026-12-06-1325 (R6): legacy Project access helpers are retiring in favor of Environment access. Do not add new callers.',
  'lib/project-lifecycle': 'ADR 2026-12-06-1325 (R6): legacy Project lifecycle helpers are retiring in favor of Environment lifecycle. Do not add new callers.',
  'lib/project-input': 'ADR 2026-12-06-1325 (R6): legacy Project input schemas are retiring in favor of Environment schemas. Do not add new callers.',
  'lib/project-map/': 'ADR 2026-12-06-1325 (R6): legacy Project Map modules are retiring in favor of Workspace/Environment scope. Do not add new callers.',
  'lib/resource-access/projects': 'ADR 2026-12-06-1325 (R6): legacy Project resource access is retiring in favor of Environment resource access. Do not add new callers.',
  'lib/resource-access/personal-project-selection': 'ADR 2026-12-06-1325 (R6): legacy personal default Project selection is retiring in favor of Environment scope. Do not add new callers.',
  'lib/resource-access/project-creation-default': 'ADR 2026-12-06-1325 (R6): legacy Project visibility default is retiring in favor of Environment scope. Do not add new callers.',
  'lib/project-resources/device-checkouts': 'ADR 2026-12-06-1325 (R6): legacy Project device checkouts are retiring in favor of Environment/device bindings. Do not add new callers.',
  'lib/billing/budget-project-labels': 'ADR 2026-12-06-1325 (R6): legacy Project budget labels are retiring in favor of Workspace/Environment/Thread budgets. Do not add new callers.',
  'lib/governance/service-project-access': 'ADR 2026-12-06-1325 (R6): legacy service-identity Project grants are retiring in favor of Workspace/Environment scope. Do not add new callers.',
  'lib/live/project-map': 'ADR 2026-12-06-1325 (R6): legacy Project Map live invalidations are retiring. Do not add new callers.',
  'lib/project-decision-prompt': 'ADR 2026-12-06-1325 (R6): legacy Project decision prompt guidance is retiring. Do not add new callers.',
  'lib/project-decision-warnings': 'ADR 2026-12-06-1325 (R6): legacy Project decision warnings are retiring. Do not add new callers.',
  'lib/secrets/project-map-mask': 'ADR 2026-12-06-1325 (R6): legacy Project Map masking is retiring. Do not add new callers.',
  'lib/task-project-options': 'ADR 2026-12-06-1325 (R6): legacy Task Project options are retiring in favor of Environment options. Do not add new callers.',
})

const OXLINT_DISABLE_RE = /\boxlint-disable(?:-next-line|-line)?\b([\s\S]*)/
const TS_SUPPRESSION_RE = /@ts-(?:expect-error|ignore|nocheck)\b([\s\S]*)/

export function suppressionCommentViolation(commentText) {
  const oxlintMatch = OXLINT_DISABLE_RE.exec(commentText)
  if (oxlintMatch) {
    const rest = oxlintMatch[1]
    const dashIndex = rest.indexOf('--')
    const reason = dashIndex >= 0 ? rest.slice(dashIndex + 2).replace(/\s+/g, ' ').trim() : ''
    if (reason.length < 4) {
      return 'oxlint-disable suppression requires an explicit reason after `--` (at least 4 non-whitespace characters).'
    }
    return null
  }
  const tsMatch = TS_SUPPRESSION_RE.exec(commentText)
  if (tsMatch) {
    const reason = tsMatch[1].replace(/^[\s:;-]+/, '').replace(/\s+/g, ' ').trim()
    if (reason.length < 4) {
      return 'TypeScript suppression (@ts-expect-error / @ts-ignore / @ts-nocheck) requires an explicit reason (at least 4 non-whitespace characters).'
    }
  }
  return null
}

const retiredThreadReaders = new Set(['readRunChain', 'readRunChainCheckpoint', 'listIssueRunChains', 'listBotRunRoots', 'resolveStopTargets', 'runChainSql', 'selectedChainSql'])

export function resolveRetiredModuleTarget(specifier, importerRelPath, specifiers = []) {
  if (typeof specifier !== 'string' || !specifier) return null
  let normalized = null
  if (specifier.startsWith('@/')) {
    normalized = path.posix.normalize(specifier.slice(2))
  } else if (specifier.startsWith('.')) {
    const importerDir = importerRelPath ? path.posix.dirname(importerRelPath) : '.'
    normalized = path.posix.normalize(path.posix.join(importerDir, specifier))
  } else {
    return null
  }
  const withoutExt = normalized.replace(/\.(?:[cm]?[jt]sx?)$/, '')
  const withoutIndex = withoutExt.replace(/\/index$/, '')
  if (withoutIndex === 'lib/threads/read' || withoutIndex === 'lib/threads/history-sql') {
    // The canonical reader owns the shared CTE. Opaque imports expose every export.
    if (importerRelPath === 'lib/threads/read.ts' && withoutIndex === 'lib/threads/history-sql') return null
    if (!specifiers || specifiers.some(item => {
      const name = item.imported ?? item.local
      return item.type === 'ImportNamespaceSpecifier' || retiredThreadReaders.has(name?.name ?? name?.value)
    })) return withoutIndex
  }
  if (Object.hasOwn(RETIRED_MODULE_TARGETS, withoutExt)) return withoutExt
  if (Object.hasOwn(RETIRED_MODULE_TARGETS, withoutIndex)) return withoutIndex
  for (const target of Object.keys(RETIRED_MODULE_TARGETS)) {
    if (target.endsWith('/') && (withoutExt === target.slice(0, -1) || withoutExt.startsWith(target))) {
      return target
    }
  }
  return null
}

const GLOBAL_PROCESS_ROOTS = new Set(['globalThis', 'global'])
const PROCESS_IMPORT_SOURCES = new Set(['process', 'node:process'])
const PLAN_LITERAL_SET = new Set(PLAN_NAME_LITERALS)
const PLAN_EDITION_LITERAL_SET = new Set(PLAN_EDITION_LITERALS)
const EQUALITY_OPERATORS = new Set(['===', '!==', '==', '!='])
const STRING_NORMALIZATION_METHODS = new Set([
  'toLowerCase',
  'toUpperCase',
  'trim',
  'trimStart',
  'trimEnd',
  'toLocaleLowerCase',
  'toLocaleUpperCase',
])

const RULE_OPTIONS_SCHEMA = [
  {
    type: 'object',
    properties: {
      baselinePath: { type: 'string' },
      rootDir: { type: 'string' },
      compatLedgerPath: { type: 'string' },
    },
    additionalProperties: false,
  },
]

const globRegexCache = new Map()
const baselineCache = new Map()
const compatLedgerCache = new Map()

/**
 * Convert a posix glob pattern into a RegExp matching normalized repo-relative paths.
 * Supports `**\/`, `\/**\/`, `\/**`, `**`, `*`, and `?`.
 */
export function globToRegExp(glob) {
  const cached = globRegexCache.get(glob)
  if (cached) return cached

  let source = '^'
  let i = 0
  while (i < glob.length) {
    if (glob.startsWith('**/', i)) {
      source += '(?:.*/)?'
      i += 3
      continue
    }
    if (glob.startsWith('/**', i) && i + 3 === glob.length) {
      source += '/.*'
      i += 3
      continue
    }
    if (glob.startsWith('**', i)) {
      source += '.*'
      i += 2
      continue
    }
    const ch = glob[i]
    if (ch === '*') {
      source += '[^/]*'
    } else if (ch === '?') {
      source += '[^/]'
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      source += `\\${ch}`
    } else {
      source += ch
    }
    i += 1
  }
  source += '$'

  const regex = new RegExp(source)
  globRegexCache.set(glob, regex)
  return regex
}

/**
 * Normalize a linted file path into a posix repo-relative path.
 */
export function normalizeRepoPath(filename, rootDir = process.cwd()) {
  if (!filename || filename === '<input>' || filename === '<text>') return ''
  const resolvedRoot = path.resolve(rootDir)
  const resolvedFile = path.isAbsolute(filename) ? path.normalize(filename) : path.resolve(resolvedRoot, filename)
  const rel = path.relative(resolvedRoot, resolvedFile).split(path.sep).join('/')
  return rel.replace(/^\.\//, '')
}

/**
 * Returns true if `relPath` matches any allowlist glob pattern.
 */
export function isAllowedPath(relPath, patterns) {
  if (!relPath) return false
  const normalized = relPath.split(path.sep).join('/').replace(/^\.\//, '')
  return patterns.some(pattern => globToRegExp(pattern).test(normalized))
}

export function clearBaselineCache() {
  baselineCache.clear()
  compatLedgerCache.clear()
}

export function loadCompatLedgerPaths(ledgerPath) {
  let stat
  try { stat = fs.statSync(ledgerPath) } catch (error) {
    if (error?.code === 'ENOENT') { compatLedgerCache.delete(ledgerPath); return { paths: new Set(), error: null } }
    return { paths: new Set(), error: `Failed to stat compat ledger ${ledgerPath}: ${error.message}` }
  }
  const cached = compatLedgerCache.get(ledgerPath)
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.result

  let parsed
  try { parsed = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) } catch (error) {
    const result = { paths: new Set(), error: `Invalid compat ledger JSON at ${ledgerPath}: ${error.message}` }
    compatLedgerCache.set(ledgerPath, { mtimeMs: stat.mtimeMs, size: stat.size, result })
    return result
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.shims)) {
    const result = { paths: new Set(), error: `Compat ledger at ${ledgerPath} must contain a "shims" array` }
    compatLedgerCache.set(ledgerPath, { mtimeMs: stat.mtimeMs, size: stat.size, result })
    return result
  }
  const paths = new Set()
  for (const shim of parsed.shims) {
    if (typeof shim?.path === 'string' && shim.path.trim()) {
      paths.add(shim.path.split(path.sep).join('/').replace(/^\.\//, ''))
    }
  }
  const result = { paths, error: null }
  compatLedgerCache.set(ledgerPath, { mtimeMs: stat.mtimeMs, size: stat.size, result })
  return result
}

/**
 * Load an optional ratchet baseline file.
 * Supports either flat `{ "path/to/file.ts": maxCount }` or wrapped `{ "files": { "path/to/file.ts": maxCount } }`.
 */
export function loadBaselineMap(baselinePath) {
  let stat
  try {
    stat = fs.statSync(baselinePath)
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      baselineCache.delete(baselinePath)
      return { exists: false, counts: {}, error: null }
    }
    return { exists: true, counts: {}, error: `Failed to stat baseline ${baselinePath}: ${error.message}` }
  }

  const cached = baselineCache.get(baselinePath)
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.result
  }

  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(baselinePath, 'utf8'))
  } catch (error) {
    const result = { exists: true, counts: {}, error: `Invalid baseline JSON at ${baselinePath}: ${error.message}` }
    baselineCache.set(baselinePath, { mtimeMs: stat.mtimeMs, size: stat.size, result })
    return result
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const result = { exists: true, counts: {}, error: `Baseline at ${baselinePath} must be a JSON object` }
    baselineCache.set(baselinePath, { mtimeMs: stat.mtimeMs, size: stat.size, result })
    return result
  }

  const rawMap = parsed.files && typeof parsed.files === 'object' && !Array.isArray(parsed.files)
    ? parsed.files
    : parsed

  const counts = Object.create(null)
  for (const [key, value] of Object.entries(rawMap)) {
    if (key === 'version' || key === 'rule' || key === 'description' || key === '$schema') continue
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
      const result = {
        exists: true,
        counts: {},
        error: `Baseline at ${baselinePath} has invalid non-integer count for "${key}"`,
      }
      baselineCache.set(baselinePath, { mtimeMs: stat.mtimeMs, size: stat.size, result })
      return result
    }
    const normalizedKey = key.split(path.sep).join('/').replace(/^\.\//, '')
    counts[normalizedKey] = value
  }

  const result = { exists: true, counts, error: null }
  baselineCache.set(baselinePath, { mtimeMs: stat.mtimeMs, size: stat.size, result })
  return result
}

export function getBaselineLimit(ruleName, relPath, options = {}) {
  const rootDir = options.rootDir ? path.resolve(options.rootDir) : process.cwd()
  const baselinePath = options.baselinePath
    ? path.resolve(rootDir, options.baselinePath)
    : path.join(rootDir, BASELINE_DIR, `${ruleName}.json`)
  const loaded = loadBaselineMap(baselinePath)
  if (loaded.error) return { allowedCount: 0, error: loaded.error, exists: loaded.exists, baselinePath }
  if (!loaded.exists) return { allowedCount: 0, error: null, exists: false, baselinePath }
  const normalized = relPath.split(path.sep).join('/').replace(/^\.\//, '')
  const allowedCount = Object.hasOwn(loaded.counts, normalized) ? loaded.counts[normalized] : 0
  return { allowedCount, error: null, exists: true, baselinePath }
}

function unwrapExpr(node) {
  let current = node
  while (current) {
    if (
      current.type === 'ParenthesizedExpression'
      || current.type === 'TSAsExpression'
      || current.type === 'TSSatisfiesExpression'
      || current.type === 'TSNonNullExpression'
      || current.type === 'TSTypeAssertion'
      || current.type === 'ChainExpression'
    ) {
      current = current.expression
      continue
    }
    if (
      current.type === 'CallExpression'
      && (current.arguments?.length ?? 0) === 1
      && current.arguments[0]?.type !== 'SpreadElement'
    ) {
      const callee = unwrapExpr(current.callee)
      if (
        callee?.type === 'MemberExpression'
        && getStaticPropertyName(callee) === 'freeze'
      ) {
        const obj = unwrapExpr(callee.object)
        if (obj?.type === 'Identifier' && obj.name === 'Object') {
          current = current.arguments[0]
          continue
        }
      }
    }
    break
  }
  return current
}

function getStaticStringValue(node) {
  const expr = unwrapExpr(node)
  if (!expr) return null
  if (expr.type === 'Literal' && typeof expr.value === 'string') return expr.value
  if (expr.type === 'TemplateLiteral' && expr.expressions.length === 0 && expr.quasis.length === 1) {
    return expr.quasis[0].value.cooked ?? expr.quasis[0].value.raw
  }
  return null
}

function getStaticPropertyName(node) {
  if (!node || node.type !== 'MemberExpression') return null
  if (!node.computed) {
    return node.property?.type === 'Identifier' ? node.property.name : null
  }
  return getStaticStringValue(node.property)
}

function getObjectPropertyKeyName(prop) {
  if (!prop || prop.type !== 'Property') return null
  if (!prop.computed) {
    if (prop.key?.type === 'Identifier') return prop.key.name
    return getStaticStringValue(prop.key)
  }
  return getStaticStringValue(prop.key)
}

function isProcessObject(node) {
  const obj = unwrapExpr(node)
  if (!obj) return false
  if (obj.type === 'Identifier' && obj.name === 'process') return true
  if (obj.type === 'MemberExpression' && getStaticPropertyName(obj) === 'process') {
    const root = unwrapExpr(obj.object)
    return root?.type === 'Identifier' && GLOBAL_PROCESS_ROOTS.has(root.name)
  }
  return false
}

function isProcessEnvMember(node) {
  if (!node || node.type !== 'MemberExpression') return false
  if (getStaticPropertyName(node) !== 'env') return false
  return isProcessObject(node.object)
}

function unwrapNormalizedStringExpr(node) {
  let current = unwrapExpr(node)
  while (current) {
    if (current.type === 'CallExpression' && (current.arguments?.length ?? 0) === 0) {
      const callee = unwrapExpr(current.callee)
      if (callee?.type === 'MemberExpression') {
        const method = getStaticPropertyName(callee)
        if (method && STRING_NORMALIZATION_METHODS.has(method)) {
          current = unwrapExpr(callee.object)
          continue
        }
      }
    }
    break
  }
  return current
}

function matchesIdentifierPattern(node, pattern) {
  const expr = unwrapNormalizedStringExpr(node)
  if (!expr) return false
  if (expr.type === 'Identifier') return pattern.test(expr.name)
  if (expr.type === 'MemberExpression') {
    const prop = getStaticPropertyName(expr)
    return prop !== null && pattern.test(prop)
  }
  if (expr.type === 'LogicalExpression' && (expr.operator === '??' || expr.operator === '||')) {
    return matchesIdentifierPattern(expr.left, pattern)
  }
  return false
}

function isPlanReference(node) {
  return matchesIdentifierPattern(node, PLAN_IDENTIFIER_PATTERN)
}

function isEditionReference(node) {
  return matchesIdentifierPattern(node, EDITION_IDENTIFIER_PATTERN)
}

function getLiteralInSet(node, set) {
  const value = getStaticStringValue(node)
  if (value !== null && set.has(value)) return value
  return null
}

function getPlanNameLiteral(node) {
  return getLiteralInSet(node, PLAN_LITERAL_SET)
}

function getPlanEditionLiteral(node) {
  return getLiteralInSet(node, PLAN_EDITION_LITERAL_SET)
}

function arrayContainsLiteralInSet(node, set) {
  const expr = unwrapExpr(node)
  if (!expr || expr.type !== 'ArrayExpression') return false
  return expr.elements.some(el => el && el.type !== 'SpreadElement' && getLiteralInSet(el, set) !== null)
}

function arrayHasOnlyLiteralsInSet(node, set) {
  const expr = unwrapExpr(node)
  if (!expr || expr.type !== 'ArrayExpression' || expr.elements.length === 0) return false
  return expr.elements.every(el => el && el.type !== 'SpreadElement' && getLiteralInSet(el, set) !== null)
}

function isLiteralSetExpression(node, set) {
  const expr = unwrapExpr(node)
  if (!expr || expr.type !== 'NewExpression') return false
  const callee = unwrapExpr(expr.callee)
  if (!callee || callee.type !== 'Identifier' || callee.name !== 'Set') return false
  return expr.arguments.length >= 1 && arrayContainsLiteralInSet(expr.arguments[0], set)
}

function isObjectWithMinKeys(node, set, minKeys = 2) {
  const expr = unwrapExpr(node)
  if (!expr || expr.type !== 'ObjectExpression') return false
  const matched = new Set()
  for (const prop of expr.properties ?? []) {
    const key = getObjectPropertyKeyName(prop)
    if (key !== null && set.has(key)) matched.add(key)
  }
  return matched.size >= minKeys
}

function createModuleSpecifierTracker() {
  const specifiers = new WeakSet()
  const markSource = node => {
    if (node?.source) specifiers.add(node.source)
  }
  return {
    specifiers,
    visitors: {
      ImportDeclaration: markSource,
      ExportNamedDeclaration: markSource,
      ExportAllDeclaration: markSource,
      ImportExpression: markSource,
      CallExpression(node) {
        const callee = unwrapExpr(node.callee)
        if (callee?.type === 'Identifier' && callee.name === 'require' && node.arguments?.[0]) {
          specifiers.add(node.arguments[0])
        }
      },
    },
  }
}

function createRatchetedRule({ ruleName, allowlist, meta, createVisitors }) {
  return {
    meta: {
      type: 'problem',
      schema: RULE_OPTIONS_SCHEMA,
      ...meta,
    },
    create(context) {
      const option = context.options?.[0] ?? {}
      const baseCwd = context.cwd ?? process.cwd()
      const rootDir = option.rootDir ? path.resolve(baseCwd, option.rootDir) : baseCwd
      const rawFilename = context.filename ?? (typeof context.getFilename === 'function' ? context.getFilename() : '')
      const relPath = normalizeRepoPath(rawFilename, rootDir)

      if (isAllowedPath(relPath, allowlist)) {
        return {}
      }

      const baseline = getBaselineLimit(ruleName, relPath, {
        rootDir,
        baselinePath: option.baselinePath,
      })

      const violations = []
      const record = (node, message, loc = null) => {
        violations.push({ node, message, loc })
      }

      const innerVisitors = createVisitors(record, context, relPath)
      let programNode = null

      return {
        ...innerVisitors,
        Program(node) {
          programNode = node
          if (typeof innerVisitors.Program === 'function') innerVisitors.Program(node)
        },
        'Program:exit'(node) {
          if (typeof innerVisitors['Program:exit'] === 'function') innerVisitors['Program:exit'](node)
          if (baseline.error) {
            context.report({ node: programNode ?? node, message: baseline.error })
            return
          }
          if (violations.length <= baseline.allowedCount) return
          for (const violation of violations) {
            const suffix = baseline.allowedCount > 0
              ? ` (${violations.length} found in ${relPath}, exceeding baseline max ${baseline.allowedCount})`
              : ''
            if (violation.loc) {
              context.report({ loc: violation.loc, message: `${violation.message}${suffix}` })
            } else {
              context.report({ node: violation.node, message: `${violation.message}${suffix}` })
            }
          }
        },
      }
    },
  }
}

const noRawProcessEnvRule = createRatchetedRule({
  ruleName: 'no-raw-process-env',
  allowlist: RULE_ALLOWLISTS['no-raw-process-env'],
  meta: {
    docs: {
      description: 'Disallow direct process.env, globalThis/global.process.env, destructuring env from process, or importing env from process/node:process outside lib/env/**.',
    },
  },
  createVisitors(record) {
    return {
      MemberExpression(node) {
        if (isProcessEnvMember(node)) {
          record(
            node,
            'Direct process.env access is disallowed outside lib/env/**; read typed configuration through lib/env/** instead.',
          )
        }
      },
      VariableDeclarator(node) {
        if (node.id?.type !== 'ObjectPattern' || !node.init) return
        if (!isProcessObject(node.init)) return
        for (const prop of node.id.properties ?? []) {
          if (getObjectPropertyKeyName(prop) === 'env') {
            record(
              prop,
              'Destructuring env from process is disallowed outside lib/env/**; read typed configuration through lib/env/** instead.',
            )
          }
        }
      },
      ImportDeclaration(node) {
        if (node.importKind === 'type') return
        const source = getStaticStringValue(node.source)
        if (!source || !PROCESS_IMPORT_SOURCES.has(source)) return
        for (const specifier of node.specifiers ?? []) {
          if (specifier.type !== 'ImportSpecifier' || specifier.importKind === 'type') continue
          const importedName = specifier.imported?.type === 'Identifier'
            ? specifier.imported.name
            : getStaticStringValue(specifier.imported)
          if (importedName === 'env') {
            record(
              specifier,
              `Importing "env" from "${source}" is disallowed outside lib/env/**; read typed configuration through lib/env/** instead.`,
            )
          }
        }
      },
    }
  },
})

const noPlanNameBranchingRule = createRatchetedRule({
  ruleName: 'no-plan-name-branching',
  allowlist: RULE_ALLOWLISTS['no-plan-name-branching'],
  meta: {
    docs: {
      description: 'Disallow branching on plan name or plan-derived edition strings outside governance/billing policy modules.',
    },
  },
  createVisitors(record) {
    const planArrayVars = new Set()
    const planSetVars = new Set()
    const planObjectVars = new Set()
    const editionArrayVars = new Set()
    const editionSetVars = new Set()
    const editionObjectVars = new Set()
    const deferredIdentifierChecks = []

    return {
      VariableDeclarator(node) {
        if (node.id?.type !== 'Identifier' || !node.init) return
        if (arrayHasOnlyLiteralsInSet(node.init, PLAN_LITERAL_SET)) planArrayVars.add(node.id.name)
        if (isLiteralSetExpression(node.init, PLAN_LITERAL_SET)) planSetVars.add(node.id.name)
        if (isObjectWithMinKeys(node.init, PLAN_LITERAL_SET, 2)) planObjectVars.add(node.id.name)

        if (arrayHasOnlyLiteralsInSet(node.init, PLAN_EDITION_LITERAL_SET)) editionArrayVars.add(node.id.name)
        if (isLiteralSetExpression(node.init, PLAN_EDITION_LITERAL_SET)) editionSetVars.add(node.id.name)
        if (isObjectWithMinKeys(node.init, PLAN_EDITION_LITERAL_SET, 2)) editionObjectVars.add(node.id.name)
      },
      BinaryExpression(node) {
        if (!EQUALITY_OPERATORS.has(node.operator)) return
        const leftIsPlan = isPlanReference(node.left)
        const rightIsPlan = isPlanReference(node.right)
        const matchedPlanLiteral = leftIsPlan
          ? getPlanNameLiteral(node.right)
          : rightIsPlan
            ? getPlanNameLiteral(node.left)
            : null
        if (matchedPlanLiteral !== null) {
          record(
            node,
            `Do not branch on plan name literal "${matchedPlanLiteral}"; check explicit workspace capabilities from lib/governance/capabilities.ts instead.`,
          )
          return
        }

        const leftIsEdition = isEditionReference(node.left)
        const rightIsEdition = isEditionReference(node.right)
        const matchedEditionLiteral = leftIsEdition
          ? getPlanEditionLiteral(node.right)
          : rightIsEdition
            ? getPlanEditionLiteral(node.left)
            : null
        if (matchedEditionLiteral !== null) {
          record(
            node,
            `Do not branch on plan-derived edition literal "${matchedEditionLiteral}"; check explicit workspace capabilities from lib/governance/capabilities.ts instead.`,
          )
        }
      },
      CallExpression(node) {
        const callee = unwrapExpr(node.callee)
        if (!callee || callee.type !== 'MemberExpression') return
        if (!node.arguments?.length) return
        const arg = node.arguments[0]
        const method = getStaticPropertyName(callee)
        const target = unwrapExpr(callee.object)

        if (isPlanReference(arg)) {
          if (method === 'includes') {
            if (arrayContainsLiteralInSet(target, PLAN_LITERAL_SET)) {
              record(
                node,
                'Do not branch on plan name arrays with .includes(); check explicit workspace capabilities from lib/governance/capabilities.ts instead.',
              )
            } else if (target?.type === 'Identifier') {
              deferredIdentifierChecks.push({
                kind: 'planArray',
                name: target.name,
                node,
                message: 'Do not branch on plan name arrays with .includes(); check explicit workspace capabilities from lib/governance/capabilities.ts instead.',
              })
            }
          } else if (method === 'has') {
            if (isLiteralSetExpression(target, PLAN_LITERAL_SET)) {
              record(
                node,
                'Do not branch on plan name sets with .has(); check explicit workspace capabilities from lib/governance/capabilities.ts instead.',
              )
            } else if (target?.type === 'Identifier') {
              deferredIdentifierChecks.push({
                kind: 'planSet',
                name: target.name,
                node,
                message: 'Do not branch on plan name sets with .has(); check explicit workspace capabilities from lib/governance/capabilities.ts instead.',
              })
            }
          }
          return
        }

        if (isEditionReference(arg)) {
          if (method === 'includes') {
            if (arrayContainsLiteralInSet(target, PLAN_EDITION_LITERAL_SET)) {
              record(
                node,
                'Do not branch on plan-derived edition arrays with .includes(); check explicit workspace capabilities from lib/governance/capabilities.ts instead.',
              )
            } else if (target?.type === 'Identifier') {
              deferredIdentifierChecks.push({
                kind: 'editionArray',
                name: target.name,
                node,
                message: 'Do not branch on plan-derived edition arrays with .includes(); check explicit workspace capabilities from lib/governance/capabilities.ts instead.',
              })
            }
          } else if (method === 'has') {
            if (isLiteralSetExpression(target, PLAN_EDITION_LITERAL_SET)) {
              record(
                node,
                'Do not branch on plan-derived edition sets with .has(); check explicit workspace capabilities from lib/governance/capabilities.ts instead.',
              )
            } else if (target?.type === 'Identifier') {
              deferredIdentifierChecks.push({
                kind: 'editionSet',
                name: target.name,
                node,
                message: 'Do not branch on plan-derived edition sets with .has(); check explicit workspace capabilities from lib/governance/capabilities.ts instead.',
              })
            }
          }
        }
      },
      SwitchStatement(node) {
        if (isPlanReference(node.discriminant)) {
          for (const switchCase of node.cases ?? []) {
            const literal = switchCase.test ? getPlanNameLiteral(switchCase.test) : null
            if (literal !== null) {
              record(
                switchCase,
                `Do not switch on plan name literal "${literal}"; check explicit workspace capabilities from lib/governance/capabilities.ts instead.`,
              )
            }
          }
          return
        }

        if (isEditionReference(node.discriminant)) {
          for (const switchCase of node.cases ?? []) {
            const literal = switchCase.test ? getPlanEditionLiteral(switchCase.test) : null
            if (literal !== null) {
              record(
                switchCase,
                `Do not switch on plan-derived edition literal "${literal}"; check explicit workspace capabilities from lib/governance/capabilities.ts instead.`,
              )
            }
          }
        }
      },
      MemberExpression(node) {
        if (!node.computed) return
        const target = unwrapExpr(node.object)
        if (isPlanReference(node.property)) {
          if (isObjectWithMinKeys(target, PLAN_LITERAL_SET, 2)) {
            record(
              node,
              'Do not branch via plan-keyed object lookup; read explicit limits or capabilities from lib/governance/capabilities.ts instead.',
            )
          } else if (target?.type === 'Identifier') {
            deferredIdentifierChecks.push({
              kind: 'planObject',
              name: target.name,
              node,
              message: 'Do not branch via plan-keyed object lookup; read explicit limits or capabilities from lib/governance/capabilities.ts instead.',
            })
          }
          return
        }

        if (isEditionReference(node.property)) {
          if (isObjectWithMinKeys(target, PLAN_EDITION_LITERAL_SET, 2)) {
            record(
              node,
              'Do not branch via plan-derived edition object lookup; read explicit limits or capabilities from lib/governance/capabilities.ts instead.',
            )
          } else if (target?.type === 'Identifier') {
            deferredIdentifierChecks.push({
              kind: 'editionObject',
              name: target.name,
              node,
              message: 'Do not branch via plan-derived edition object lookup; read explicit limits or capabilities from lib/governance/capabilities.ts instead.',
            })
          }
        }
      },
      'Program:exit'() {
        for (const check of deferredIdentifierChecks) {
          const matched = (check.kind === 'planArray' && planArrayVars.has(check.name))
            || (check.kind === 'planSet' && planSetVars.has(check.name))
            || (check.kind === 'planObject' && planObjectVars.has(check.name))
            || (check.kind === 'editionArray' && editionArrayVars.has(check.name))
            || (check.kind === 'editionSet' && editionSetVars.has(check.name))
            || (check.kind === 'editionObject' && editionObjectVars.has(check.name))
          if (matched) record(check.node, check.message)
        }
      },
    }
  },
})

const noHardcodedModelIdsRule = createRatchetedRule({
  ruleName: 'no-hardcoded-model-ids',
  allowlist: RULE_ALLOWLISTS['no-hardcoded-model-ids'],
  meta: {
    docs: {
      description: 'Disallow hardcoded upstream model IDs (claude-*, gpt-*, gemini-*) in strings, templates, and regexes in runtime code.',
    },
  },
  createVisitors(record, _context, relPath) {
    const tracker = createModuleSpecifierTracker()
    return {
      ...tracker.visitors,
      Literal(node) {
        if (node.regex) {
          if (HARDCODED_MODEL_ID_REGEX_PATTERN.test(node.regex.pattern)) {
            record(
              node,
              `Hardcoded model ID regex /${node.regex.pattern}/${node.regex.flags ?? ''} is disallowed. Use a remote offer or a semantic alias.`,
            )
          }
          return
        }
        if (typeof node.value !== 'string') return
        if (tracker.specifiers.has(node)) return
        // The persisted decision receipt can be read, but never selected for new calls.
        if (relPath === 'lib/model-catalog-metadata.ts' && node.value === 'openai/gpt-6-luna-decisions'
          && node.parent?.parent?.id?.name === 'LEGACY_DECISION_MODEL') return
        if (HARDCODED_MODEL_ID_PATTERN.test(node.value)) {
          record(
            node,
            `Hardcoded model ID "${node.value}" is disallowed. Use a remote offer or a semantic alias.`,
          )
        }
      },
      TemplateElement(node) {
        const text = node.value?.cooked ?? node.value?.raw ?? ''
        if (HARDCODED_MODEL_ID_PATTERN.test(text)) {
          record(
            node,
            `Hardcoded model ID in template literal ("${text.trim()}") is disallowed. Use a remote offer or a semantic alias.`,
          )
        }
      },
    }
  },
})

const noHardcodedHostsRule = createRatchetedRule({
  ruleName: 'no-hardcoded-hosts',
  allowlist: RULE_ALLOWLISTS['no-hardcoded-hosts'],
  meta: {
    docs: {
      description: 'Disallow hardcoded 127.0.0.1, ::1, [::1], localhost, or product.internal literals outside lib/env/**.',
    },
  },
  createVisitors(record) {
    const tracker = createModuleSpecifierTracker()
    return {
      ...tracker.visitors,
      Literal(node) {
        if (node.regex) {
          if (HARDCODED_HOST_REGEX_PATTERN.test(node.regex.pattern)) {
            record(
              node,
              `Hardcoded host regex /${node.regex.pattern}/${node.regex.flags ?? ''} is disallowed outside lib/env/**; centralize host helpers in lib/env/** instead.`,
            )
          }
          return
        }
        if (typeof node.value !== 'string') return
        if (tracker.specifiers.has(node)) return
        if (HARDCODED_HOST_PATTERN.test(node.value)) {
          record(
            node,
            `Hardcoded host literal "${node.value}" is disallowed outside lib/env/**; resolve hosts through lib/env/** instead.`,
          )
        }
      },
      TemplateElement(node) {
        const text = node.value?.cooked ?? node.value?.raw ?? ''
        if (HARDCODED_HOST_PATTERN.test(text)) {
          record(
            node,
            `Hardcoded host in template literal ("${text.trim()}") is disallowed outside lib/env/**; resolve hosts through lib/env/** instead.`,
          )
        }
      },
    }
  },
})

const TEST_RUNNER_IDENTIFIERS = new Set(['test', 'it', 'describe', 'suite'])
const TEST_FILE_PATTERNS = Object.freeze([
  '**/*.test.*',
  '**/*.db.test.*',
  '**/*.spec.*',
  'tests/**',
])
export const MAX_UNREASONED_TEST_TIMEOUT_MS = 60_000

function isFunctionExpr(node) {
  const expr = unwrapExpr(node)
  return expr?.type === 'ArrowFunctionExpression' || expr?.type === 'FunctionExpression'
}

function getStaticNumberValue(node) {
  const expr = unwrapExpr(node)
  if (!expr) return null
  if (expr.type === 'Literal' && typeof expr.value === 'number' && Number.isFinite(expr.value)) {
    return expr.value
  }
  if (expr.type === 'BinaryExpression') {
    const left = getStaticNumberValue(expr.left)
    const right = getStaticNumberValue(expr.right)
    if (left === null || right === null) return null
    if (expr.operator === '*') return left * right
    if (expr.operator === '+') return left + right
    if (expr.operator === '-') return left - right
    if (expr.operator === '/' && right !== 0) return left / right
  }
  return null
}

function stripLeadingStars(value) {
  let index = 0
  while (index < value.length && value[index] === '*') index++
  return value.slice(index)
}

function hasJustificationComment(context, node) {
  const text = context.sourceCode?.text
  const line = node?.loc?.start?.line
  if (typeof text !== 'string' || typeof line !== 'number' || line < 1) return false
  const lines = text.split(/\r?\n/)
  const current = lines[line - 1] ?? ''
  const lineCommentAt = current.indexOf('//')
  if (lineCommentAt >= 0 && current.slice(lineCommentAt + 2).trim().length >= 2) return true
  const blockStart = current.indexOf('/*')
  if (blockStart >= 0) {
    const blockEnd = current.indexOf('*/', blockStart + 2)
    const raw = blockEnd >= 0 ? current.slice(blockStart + 2, blockEnd) : current.slice(blockStart + 2)
    if (stripLeadingStars(raw).trim().length >= 2) return true
  }
  if (line >= 2) {
    const prev = (lines[line - 2] ?? '').trim()
    if (prev.startsWith('//') || prev.startsWith('/*') || prev.startsWith('*')) {
      const stripped = prev.startsWith('//') ? prev.slice(2) : prev.startsWith('/*') ? prev.slice(2) : prev.slice(1)
      const withoutEnd = stripped.endsWith('*/') ? stripped.slice(0, -2) : stripped
      if (stripLeadingStars(withoutEnd).trim().length >= 2) return true
    }
  }
  return false
}

function isTestRunnerCallee(node) {
  const expr = unwrapExpr(node)
  if (!expr) return false
  if (expr.type === 'Identifier') return TEST_RUNNER_IDENTIFIERS.has(expr.name)
  if (expr.type === 'MemberExpression') {
    const prop = getStaticPropertyName(expr)
    if (prop === 'describe' || prop === 'concurrent' || prop === 'serial') {
      return isTestRunnerCallee(expr.object)
    }
  }
  return false
}

const noTestTimeoutOrUnreasonedSkipRule = createRatchetedRule({
  ruleName: 'no-test-timeout-or-unreasoned-skip',
  allowlist: RULE_ALLOWLISTS['no-test-timeout-or-unreasoned-skip'],
  meta: {
    docs: {
      description: 'Disallow .only, unreasoned .skip, and unreasoned oversized test timeouts (> 60s) in test files.',
    },
  },
  createVisitors(record, context) {
    const relPath = normalizeRepoPath(context.filename ?? context.getFilename?.() ?? '')
    if (relPath && !isAllowedPath(relPath, TEST_FILE_PATTERNS)) {
      return {}
    }

    return {
      CallExpression(node) {
        const callee = unwrapExpr(node.callee)
        if (!callee) return

        // 1. Disallow test.only / it.only / describe.only / suite.only (zero baseline)
        if (callee.type === 'MemberExpression') {
          const prop = getStaticPropertyName(callee)
          if (prop === 'only' && isTestRunnerCallee(callee.object)) {
            context.report({
              node,
              message: 'Focused tests (.only) must not be committed; remove .only before merging.',
            })
            return
          }

          // 2. Disallow unreasoned .skip (zero baseline)
          if (prop === 'skip') {
            const obj = unwrapExpr(callee.object)
            const isContextSkip = obj?.type === 'Identifier' && obj.name === 't'
            const isRunnerSkip = isTestRunnerCallee(obj)
            if (isContextSkip || isRunnerSkip) {
              const args = node.arguments ?? []
              if (args.length === 0) {
                context.report({
                  node,
                  message: 'Unreasoned .skip() is disallowed; pass a non-empty reason explaining why this test is skipped.',
                })
                return
              }
              if (args.length === 1) {
                const str = getStaticStringValue(args[0])
                if (str !== null && str.trim().length === 0) {
                  context.report({
                    node,
                    message: 'Unreasoned .skip("") is disallowed; pass a non-empty reason explaining why this test is skipped.',
                  })
                }
                return
              }
              if (isRunnerSkip && isFunctionExpr(args[args.length - 1])) {
                if (!hasJustificationComment(context, node)) {
                  context.report({
                    node,
                    message: 'Unconditional skipped test (.skip) requires a justification comment on the same or preceding line.',
                  })
                }
                return
              }
              if (args.length === 2) {
                const reason = getStaticStringValue(args[1])
                if (reason !== null && reason.trim().length === 0) {
                  context.report({
                    node,
                    message: 'Conditional .skip(condition, "") requires a non-empty reason string.',
                  })
                }
                return
              }
            }
          }

          // 3. Disallow unreasoned oversized test.setTimeout(N) / jest.setTimeout(N)
          if (prop === 'setTimeout') {
            const obj = unwrapExpr(callee.object)
            if (obj?.type === 'Identifier' && (obj.name === 'test' || obj.name === 'jest')) {
              const timeoutMs = getStaticNumberValue(node.arguments?.[0])
              if (timeoutMs !== null && timeoutMs > MAX_UNREASONED_TEST_TIMEOUT_MS && !hasJustificationComment(context, node)) {
                record(
                  node,
                  `Test timeout ${timeoutMs}ms exceeds ${MAX_UNREASONED_TEST_TIMEOUT_MS}ms without a justification comment on the same or preceding line.`,
                )
              }
              return
            }
          }

          // 4. Disallow unreasoned vi.setConfig({ testTimeout: N })
          if (prop === 'setConfig') {
            const obj = unwrapExpr(callee.object)
            if (obj?.type === 'Identifier' && obj.name === 'vi') {
              const firstArg = unwrapExpr(node.arguments?.[0])
              if (firstArg?.type === 'ObjectExpression') {
                for (const p of firstArg.properties ?? []) {
                  if (getObjectPropertyKeyName(p) === 'testTimeout') {
                    const timeoutMs = getStaticNumberValue(p.value)
                    if (timeoutMs !== null && timeoutMs > MAX_UNREASONED_TEST_TIMEOUT_MS && !hasJustificationComment(context, node)) {
                      record(
                        p,
                        `Vitest testTimeout ${timeoutMs}ms exceeds ${MAX_UNREASONED_TEST_TIMEOUT_MS}ms without a justification comment on the same or preceding line.`,
                      )
                    }
                  }
                }
              }
              return
            }
          }
        }

        // 5. Inspect test('name', options, fn) or it('name', fn, timeout)
        if (isTestRunnerCallee(callee)) {
          const args = node.arguments ?? []
          if (args.length >= 2) {
            const secondArg = unwrapExpr(args[1])
            if (secondArg?.type === 'ObjectExpression') {
              for (const p of secondArg.properties ?? []) {
                const key = getObjectPropertyKeyName(p)
                if (key === 'skip') {
                  const val = unwrapExpr(p.value)
                  if (val?.type === 'Literal' && val.value === true && !hasJustificationComment(context, node)) {
                    context.report({
                      node: p,
                      message: 'Boolean { skip: true } is disallowed without a reason; pass a descriptive string or add a justification comment.',
                    })
                  }
                } else if (key === 'timeout') {
                  const timeoutMs = getStaticNumberValue(p.value)
                  if (timeoutMs !== null && timeoutMs > MAX_UNREASONED_TEST_TIMEOUT_MS && !hasJustificationComment(context, node)) {
                    record(
                      p,
                      `Test timeout ${timeoutMs}ms exceeds ${MAX_UNREASONED_TEST_TIMEOUT_MS}ms without a justification comment on the same or preceding line.`,
                    )
                  }
                }
              }
            }
          }
          if (args.length >= 3 && isFunctionExpr(args[1])) {
            const timeoutMs = getStaticNumberValue(args[2])
            if (timeoutMs !== null && timeoutMs > MAX_UNREASONED_TEST_TIMEOUT_MS && !hasJustificationComment(context, node)) {
              record(
                args[2],
                `Test timeout ${timeoutMs}ms exceeds ${MAX_UNREASONED_TEST_TIMEOUT_MS}ms without a justification comment on the same or preceding line.`,
              )
            }
          }
        }
      },
    }
  },
})

const requireSuppressionReasonRule = createRatchetedRule({
  ruleName: 'require-suppression-reason',
  allowlist: RULE_ALLOWLISTS['require-suppression-reason'],
  meta: {
    docs: {
      description: 'Require an explicit reason on every oxlint-disable, @ts-expect-error, @ts-ignore, and @ts-nocheck suppression comment.',
    },
  },
  createVisitors(record, context) {
    return {
      Program(node) {
        const sourceCode = context.sourceCode ?? (typeof context.getSourceCode === 'function' ? context.getSourceCode() : null)
        const comments = typeof sourceCode?.getAllComments === 'function' ? sourceCode.getAllComments() : []
        for (const comment of comments) {
          const message = suppressionCommentViolation(comment.value ?? '')
          if (message) record(node, message, comment.loc ?? null)
        }
      },
    }
  },
})

const noRawMcpRegistrationRule = createRatchetedRule({
  ruleName: 'no-raw-mcp-registration',
  allowlist: RULE_ALLOWLISTS['no-raw-mcp-registration'],
  meta: {
    docs: {
      description: 'Disallow bypassing unified MCP registration entrypoints with raw McpServer, createMcpHandler, or registerTool calls.',
    },
  },
  createVisitors(record) {
    const mcpServerAliases = new Set(['McpServer'])
    return {
      ImportDeclaration(node) {
        if (node.importKind === 'type') return
        const source = getStaticStringValue(node.source)
        if (!source || !source.startsWith('@modelcontextprotocol/')) return
        for (const spec of node.specifiers ?? []) {
          if (spec.type === 'ImportSpecifier' && spec.importKind !== 'type') {
            const importedName = spec.imported?.type === 'Identifier'
              ? spec.imported.name
              : getStaticStringValue(spec.imported)
            if (importedName === 'McpServer' || importedName === 'Server') {
              if (spec.local?.name) mcpServerAliases.add(spec.local.name)
            }
          }
        }
      },
      NewExpression(node) {
        const callee = unwrapExpr(node.callee)
        if (callee?.type === 'Identifier' && mcpServerAliases.has(callee.name)) {
          record(
            node,
            `Raw \`new ${callee.name}(...)\` is disallowed outside canonical MCP entrypoints (app/api/mcp/route.ts, app/api/runs/mcp/[toolkit]/route.ts, lib/plugins/run-mcp-handler.ts); route MCP servers through the unified registration entrypoint instead.`,
          )
        }
      },
      CallExpression(node) {
        const callee = unwrapExpr(node.callee)
        if (!callee) return
        if (callee.type === 'Identifier' && callee.name === 'createMcpHandler') {
          record(
            node,
            'Raw createMcpHandler(...) is disallowed outside canonical MCP entrypoints (app/api/mcp/route.ts, app/api/runs/mcp/[toolkit]/route.ts, lib/plugins/run-mcp-handler.ts).',
          )
          return
        }
        if (callee.type === 'MemberExpression' && getStaticPropertyName(callee) === 'registerTool') {
          record(
            node,
            'Raw server.registerTool(...) is disallowed outside canonical MCP entrypoints (app/api/mcp/route.ts, app/api/runs/mcp/[toolkit]/route.ts, lib/plugins/run-mcp-handler.ts, lib/mcp/tool-lifetime.ts).',
          )
        }
      },
    }
  },
})

const noRetiredModuleImportRule = createRatchetedRule({
  ruleName: 'no-retired-module-import',
  allowlist: [],
  meta: {
    docs: {
      description: 'Disallow new imports of retired legacy modules (R6: lib/run-chain, app/actions/projects).',
    },
  },
  createVisitors(record, context, relPath) {
    let historyCaller = false
    const checkSourceNode = (sourceNode, specifiers = null) => {
      const target = resolveRetiredModuleTarget(getStaticStringValue(sourceNode), relPath, specifiers)
      if (!target) return
      if (target === 'lib/run-chain') {
        context.report({ node: sourceNode, message: RETIRED_MODULE_TARGETS[target] })
      } else if (target.startsWith('lib/threads/')) {
        // A lifecycle caller can need both the history reader and its SQL predicate.
        if (!historyCaller) record(sourceNode, RETIRED_MODULE_TARGETS['lib/run-chain'])
        historyCaller = true
      } else if (!isAllowedPath(relPath, RULE_ALLOWLISTS['no-retired-module-import'])) {
        record(sourceNode, `Import of retired module "${target}" is disallowed — ${RETIRED_MODULE_TARGETS[target]}`)
      }
    }
    return {
      ImportDeclaration(node) { checkSourceNode(node.source, node.specifiers) },
      ExportNamedDeclaration(node) { checkSourceNode(node.source, node.specifiers) },
      ExportAllDeclaration(node) { checkSourceNode(node.source) },
      ImportExpression(node) { checkSourceNode(node.source) },
      CallExpression(node) {
        const callee = unwrapExpr(node.callee)
        if (callee?.type === 'Identifier' && callee.name === 'require' && node.arguments?.[0]) {
          checkSourceNode(node.arguments[0])
        }
      },
    }
  },
})

const PG_CLIENT_CTORS = new Set(['Pool', 'Client'])

function isRequireOf(node, targetPkg) {
  const expr = unwrapExpr(node)
  if (!expr || expr.type !== 'CallExpression') return false
  const callee = unwrapExpr(expr.callee)
  if (callee?.type !== 'Identifier' || callee.name !== 'require') return false
  return getStaticStringValue(expr.arguments?.[0]) === targetPkg
}

const noDirectLowLevelClientRule = createRatchetedRule({
  ruleName: 'no-direct-low-level-client',
  allowlist: RULE_ALLOWLISTS['no-direct-low-level-client'],
  meta: {
    docs: {
      description: 'Disallow direct low-level DB (pg Pool/Client) or Redis/queue/storage client instantiation outside canonical domain adapters (L5 shrink-only ratchet).',
    },
  },
  createVisitors(record) {
    const pgDirectCtors = new Set()
    const pgNamespaces = new Set()

    const checkLowLevelPkg = (sourceNode, isTypeOnly = false) => {
      if (isTypeOnly) return
      const spec = getStaticStringValue(sourceNode)
      if (!spec) return
      const pkg = isDirectLowLevelClientPackage(spec)
      if (!pkg) return
      record(
        sourceNode,
        `Direct low-level client import "${pkg}" is disallowed outside canonical adapters; route cache/queue/storage access through a canonical Mikka adapter.`,
      )
    }

    return {
      ImportDeclaration(node) {
        if (node.importKind === 'type') return
        const spec = getStaticStringValue(node.source)
        if (!spec) return
        checkLowLevelPkg(node.source, false)
        if (spec !== 'pg') return
        for (const specifier of node.specifiers ?? []) {
          if (specifier.type === 'ImportSpecifier') {
            if (specifier.importKind === 'type') continue
            const importedName = specifier.imported?.type === 'Identifier'
              ? specifier.imported.name
              : getStaticStringValue(specifier.imported)
            if (importedName && PG_CLIENT_CTORS.has(importedName) && specifier.local?.name) {
              pgDirectCtors.add(specifier.local.name)
            }
          } else if (
            (specifier.type === 'ImportDefaultSpecifier' || specifier.type === 'ImportNamespaceSpecifier')
            && specifier.local?.name
          ) {
            pgNamespaces.add(specifier.local.name)
          }
        }
      },
      ExportNamedDeclaration(node) {
        if (node.source) checkLowLevelPkg(node.source, node.exportKind === 'type')
      },
      ExportAllDeclaration(node) {
        if (node.source) checkLowLevelPkg(node.source, node.exportKind === 'type')
      },
      ImportExpression(node) {
        checkLowLevelPkg(node.source, false)
      },
      VariableDeclarator(node) {
        if (!node.init || !isRequireOf(node.init, 'pg')) return
        if (node.id?.type === 'Identifier') {
          pgNamespaces.add(node.id.name)
        } else if (node.id?.type === 'ObjectPattern') {
          for (const prop of node.id.properties ?? []) {
            const key = getObjectPropertyKeyName(prop)
            if (key && PG_CLIENT_CTORS.has(key) && prop.value?.type === 'Identifier') {
              pgDirectCtors.add(prop.value.name)
            }
          }
        }
      },
      CallExpression(node) {
        const callee = unwrapExpr(node.callee)
        if (callee?.type === 'Identifier' && callee.name === 'require' && node.arguments?.[0]) {
          checkLowLevelPkg(node.arguments[0], false)
        }
      },
      NewExpression(node) {
        const callee = unwrapExpr(node.callee)
        if (!callee) return
        if (callee.type === 'Identifier' && pgDirectCtors.has(callee.name)) {
          record(
            node,
            `Direct Postgres client instantiation (new ${callee.name}() from "pg") is disallowed outside lib/db/**; route database access through lib/db/** adapters.`,
          )
          return
        }
        if (callee.type === 'MemberExpression') {
          const prop = getStaticPropertyName(callee)
          if (!prop || !PG_CLIENT_CTORS.has(prop)) return
          const obj = unwrapExpr(callee.object)
          if ((obj?.type === 'Identifier' && pgNamespaces.has(obj.name)) || isRequireOf(obj, 'pg')) {
            record(
              node,
              `Direct Postgres client instantiation (new pg.${prop}()) is disallowed outside lib/db/**; route database access through lib/db/** adapters.`,
            )
          }
        }
      },
    }
  },
})

const noHandrolledPrimitiveOrShimRule = createRatchetedRule({
  ruleName: 'no-handrolled-primitive-or-shim',
  allowlist: RULE_ALLOWLISTS['no-handrolled-primitive-or-shim'],
  meta: {
    docs: {
      description: 'Disallow hand-rolling canonical Mikka primitives outside lib/primitives/** or exporting compatibility shims unregistered in scripts/compat-lifecycle-ledger.json (L5 shrink-only ratchet).',
    },
  },
  createVisitors(record, context, relPath) {
    const option = context.options?.[0] ?? {}
    const baseCwd = context.cwd ?? process.cwd()
    const rootDir = option.rootDir ? path.resolve(baseCwd, option.rootDir) : baseCwd
    const ledgerPath = path.resolve(rootDir, option.compatLedgerPath ?? DEFAULT_COMPAT_LEDGER_PATH)
    const ledger = loadCompatLedgerPaths(ledgerPath)
    const isRegisteredShimFile = !ledger.error && ledger.paths.has(relPath)

    const checkPrimitiveDecl = (idNode) => {
      if (!idNode || idNode.type !== 'Identifier') return
      if (isCanonicalPrimitiveSymbol(idNode.name)) {
        record(
          idNode,
          `Hand-rolling canonical primitive "${idNode.name}" is disallowed outside lib/primitives/**; import the single source of truth from lib/primitives/** instead.`,
        )
      }
    }

    const checkExportedShim = (idNode) => {
      if (isRegisteredShimFile || !idNode || idNode.type !== 'Identifier') return
      if (isUnregisteredShimExportName(idNode.name)) {
        record(
          idNode,
          `Exported compatibility shim "${idNode.name}" is not registered in ${DEFAULT_COMPAT_LEDGER_PATH} (R4). Register owner, retireCondition, verifyDeleteBy, and canonicalReplacement, or remove the shim.`,
        )
      }
    }

    const inspectDeclaration = (decl, { exported }) => {
      if (!decl) return
      if (decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') {
        checkPrimitiveDecl(decl.id)
        if (exported) checkExportedShim(decl.id)
      } else if (decl.type === 'VariableDeclaration') {
        for (const d of decl.declarations ?? []) {
          checkPrimitiveDecl(d.id)
          if (exported) checkExportedShim(d.id)
        }
      }
    }

    return {
      Program(node) {
        if (ledger.error) {
          record(node, ledger.error)
          return
        }
        for (const stmt of node.body ?? []) {
          if (stmt.type === 'ExportNamedDeclaration') {
            if (stmt.exportKind === 'type') continue
            inspectDeclaration(stmt.declaration, { exported: true })
          } else if (
            stmt.type === 'FunctionDeclaration'
            || stmt.type === 'ClassDeclaration'
            || stmt.type === 'VariableDeclaration'
          ) {
            inspectDeclaration(stmt, { exported: false })
          }
        }
      },
    }
  },
})

export const rules = {
  'no-raw-process-env': noRawProcessEnvRule,
  'no-plan-name-branching': noPlanNameBranchingRule,
  'no-hardcoded-model-ids': noHardcodedModelIdsRule,
  'no-hardcoded-hosts': noHardcodedHostsRule,
  'require-suppression-reason': requireSuppressionReasonRule,
  'no-retired-module-import': noRetiredModuleImportRule,
  'no-direct-low-level-client': noDirectLowLevelClientRule,
  'no-handrolled-primitive-or-shim': noHandrolledPrimitiveOrShimRule,
  'no-test-timeout-or-unreasoned-skip': noTestTimeoutOrUnreasonedSkipRule,
  'no-raw-mcp-registration': noRawMcpRegistrationRule,
}

const plugin = {
  meta: { name: PLUGIN_NAME },
  rules,
}

export default plugin

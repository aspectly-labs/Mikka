import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import test from 'node:test'
import ts from 'typescript'

const ROOT = new URL('..', import.meta.url).pathname
const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])

function walkRoutes(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkRoutes(full))
    else if (entry.isFile() && entry.name === 'route.ts') out.push(relative(ROOT, full).replaceAll('\\', '/'))
  }
  return out.sort()
}

function unwrapExpr(node) {
  let cur = node
  while (
    cur
    && (ts.isAsExpression(cur) || ts.isSatisfiesExpression(cur) || ts.isParenthesizedExpression(cur) || ts.isNonNullExpression(cur))
  ) {
    cur = cur.expression
  }
  return cur
}

function resolveObjectExpr(node, decls, seen = new Set()) {
  const expr = unwrapExpr(node)
  if (!expr) return null
  if (ts.isObjectLiteralExpression(expr)) return expr
  if (ts.isIdentifier(expr) && !seen.has(expr.text)) {
    const next = new Set(seen)
    next.add(expr.text)
    return resolveObjectExpr(decls.get(expr.text), decls, next)
  }
  return null
}

function assertEveryHttpMethodDeclaresLegacyProjectDeprecation(file, source) {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const decls = new Map()
  const exportedHandlers = []

  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue
    const isExported = Boolean(stmt.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword))
    for (const decl of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || !decl.initializer) continue
      decls.set(decl.name.text, decl.initializer)
      if (isExported && HTTP_METHODS.has(decl.name.text)) {
        exportedHandlers.push({ method: decl.name.text, init: decl.initializer })
      }
    }
  }

  assert.ok(exportedHandlers.length > 0, `${file} must export at least one HTTP method handler`)
  for (const { method, init } of exportedHandlers) {
    const call = unwrapExpr(init)
    assert.ok(
      call && ts.isCallExpression(call) && ts.isIdentifier(call.expression) && call.expression.text === 'defineRoute',
      `${file}:${method} must wrap its handler in defineRoute(...)`,
    )
    const specObj = resolveObjectExpr(call.arguments[0], decls)
    assert.ok(specObj, `${file}:${method} defineRoute spec must resolve to an object literal`)
    const depProp = specObj.properties.find(
      p => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === 'deprecated',
    )
    assert.ok(
      depProp && ts.isPropertyAssignment(depProp) && ts.isIdentifier(unwrapExpr(depProp.initializer)) && unwrapExpr(depProp.initializer).text === 'LEGACY_PROJECT_API_DEPRECATION',
      `${file}:${method} must declare deprecated: LEGACY_PROJECT_API_DEPRECATION on its defineRoute spec`,
    )
  }
}

/**
 * Exact shrink-only set of remaining legacy `/api/**` project compatibility bridge routes
 * (reduced from 18 -> 11 in Wave 2 Phase-1 retirement, 11 -> 6 in Wave 8 after retiring
 * dead `/api/projects/[projectId]/map/**` read routes, 6 -> 2 in Wave 12 after retiring
 * dead personal-default-project and service-identity Project routes, and 2 -> 1 in Wave 2
 * Legacy Retirement after retiring dead `/api/projects/[projectId]/decisions/from-message`
 * and `POST /api/projects/[projectId]/decisions`; ADR 2026-12-06-1325, sunset 2027-03-01).
 */
const ALLOWED_LEGACY_PROJECT_ROUTES = [
  'app/api/projects/[projectId]/decisions/route.ts',
]

test('Legacy /api/**/project* routes stay strictly bounded to the 1 remaining GET-only compatibility bridge and EVERY exported HTTP method emits Stripe deprecation headers', () => {
  const actual = walkRoutes(join(ROOT, 'app/api')).filter(file => /project/i.test(file))
  const unexpected = actual.filter(file => !ALLOWED_LEGACY_PROJECT_ROUTES.includes(file))
  assert.deepEqual(
    unexpected,
    [],
    `Unexpected legacy project API route(s) found (shrink-only retirement gate): ${unexpected.join(', ')}`,
  )
  assert.ok(actual.length <= ALLOWED_LEGACY_PROJECT_ROUTES.length)

  for (const file of actual) {
    const source = readFileSync(join(ROOT, file), 'utf8')
    assertEveryHttpMethodDeclaresLegacyProjectDeprecation(file, source)
  }

  const decisionsRoute = readFileSync(join(ROOT, 'app/api/projects/[projectId]/decisions/route.ts'), 'utf8')
  assert.doesNotMatch(decisionsRoute, /\bexport\s+const\s+POST\b/, 'retired POST /api/projects/[projectId]/decisions must not return')
})

test('Wave 2, Wave 8 & Wave 12 anti-regression: removed fake stubs, dead shells, and retired legacy project routes cannot return', () => {
  assert.equal(existsSync(join(ROOT, 'lib/plugins/skills-and-mcp-contract.ts')), false)
  assert.equal(existsSync(join(ROOT, 'lib/project-resources/device-checkouts.ts')), false)
  for (const retiredPath of [
    'app/api/projects/[projectId]/decisions/from-message',
    'app/api/projects/[projectId]/decisions/from-message/route.ts',
    'app/api/projects/[projectId]/map',
    'app/api/projects/[projectId]/map/route.ts',
    'app/api/projects/[projectId]/map/path/route.ts',
    'app/api/projects/[projectId]/map/nodes/[nodeId]/route.ts',
    'app/api/projects/[projectId]/map/overview/route.ts',
    'app/api/projects/[projectId]/map/sources/[sourceRef]/route.ts',
    'app/api/workspaces/[workspaceId]/personal-default-project/route.ts',
    'app/api/workspaces/[workspaceId]/service-identities/[identityId]/projects/route.ts',
    'app/api/service-identity/projects/route.ts',
    'app/api/service-identity/projects/[projectId]/route.ts',
    'lib/resource-access/personal-project-selection.ts',
    'lib/governance/service-project-access.ts',
    'lib/project-map/read-http.ts',
    'lib/project-map/graph.ts',
    'lib/secrets/project-map-mask.ts',
    'apps/desktop/src/main/offline.ts',
  ]) {
    assert.equal(existsSync(join(ROOT, retiredPath)), false, `Retired project path must stay deleted: ${retiredPath}`)
  }

  const linearSync = readFileSync(join(ROOT, 'app/actions/linear-sync.ts'), 'utf8')
  const exportedActions = [...linearSync.matchAll(/^export\s+async\s+function\s+(\w+)/gm)].map(m => m[1]).sort()
  assert.deepEqual(exportedActions, ['disconnectLinearAccount', 'startLinearOAuth'])

  const agentProfileDef = readFileSync(join(ROOT, 'lib/factory/agent-profile-definition.ts'), 'utf8')
  assert.doesNotMatch(agentProfileDef, /\bagentProfilePresetSchema\b/)

  const billingCategories = readFileSync(join(ROOT, 'lib/billing/usage-categories.ts'), 'utf8')
  assert.doesNotMatch(billingCategories, /'review'/)
})

test('Wave 2 unified Warp Factory execution entrypoints declare Stripe defineRoute guards, real Idempotency-Key forwarding, and capability-sealing enforcement', () => {
  const guardedRoutes = [
    'app/api/threads/[runId]/side-threads/route.ts',
    'app/api/threads/[runId]/automation/route.ts',
    'app/api/conversations/[id]/messages/route.ts',
    'app/api/bots/[botId]/subagents/route.ts',
    'app/api/webhooks/automations/[key]/route.ts',
  ]
  for (const file of guardedRoutes) {
    const source = readFileSync(join(ROOT, file), 'utf8')
    assert.match(source, /idempotency:\s*'optional'/, `${file} must declare idempotency: 'optional'`)
    assert.match(source, /maxBodyBytes:\s*DEFAULT_MAX_BODY_BYTES/, `${file} must declare maxBodyBytes: DEFAULT_MAX_BODY_BYTES`)
  }

  for (const [file, symbol] of [
    ['lib/thread-lifecycle.ts', 'startFactoryThread'],
    ['lib/coordinator/group-turns.ts', 'buildFactoryExecutionEnvelope'],
    ['lib/coordinator/group-factory.ts', 'buildFactoryExecutionEnvelope'],
    ['lib/schedules/runtime.ts', 'buildFactoryExecutionEnvelope'],
    ['lib/cloud-computer/route.ts', 'buildWebSubagentExecutionEnvelope'],
    ['lib/factory/store.ts', 'enforceSourceFactoryExecution'],
    ['lib/cloud-computer/route.ts', 'createWithReceipt'],
  ]) {
    const source = readFileSync(join(ROOT, file), 'utf8')
    assert.match(source, new RegExp(`\\b${symbol}\\b`), `${file} must wire ${symbol}`)
  }
})

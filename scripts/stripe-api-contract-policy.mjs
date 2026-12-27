#!/usr/bin/env node
// Tier 3 CI gate: Stripe Backend Engineering Standards for HTTP API routes
// (ADR 2026-12-25-0600-unify-warp-factory-and-stripe-standards.md).
//
// Verifies:
// 1. `lib/primitives/define-route.ts` provides and wires all five Stripe API
//    invariants: X-Request-Id, X-Mikka-Api-Version / X-Mikka-Api-Floor,
//    declarative bodySchema + maxBodyBytes, Idempotency-Key validation/echo,
//    and canonical `routeError` single-CTA MikkaErrorContract envelopes.
// 2. Every `app/api/**/route.ts` file uses valid Stripe spec declarations
//    (`idempotency`, bounded positive `maxBodyBytes`, no `bodySchema` on GET/HEAD),
//    never leaks raw `error.stack` in JSON responses, and keeps flagship v1
//    write routes (`app/api/v1/threads/route.ts`) opted into Stripe guards.
//
// Usage: node scripts/stripe-api-contract-policy.mjs
//        node scripts/stripe-api-contract-policy.mjs --json
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'

export const DEFINE_ROUTE_PATH = 'lib/primitives/define-route.ts'
export const FLAGSHIP_STRIPE_WRITE_ROUTE = 'app/api/v1/threads/route.ts'
export const VALID_IDEMPOTENCY = new Set(['required', 'optional'])
export const MAX_ALLOWED_BODY_BYTES = 50 * 1024 * 1024
const BODYLESS_METHODS = new Set(['GET', 'HEAD'])

const REQUIRED_PRIMITIVE_MARKERS = [
  { name: 'X-Request-Id header constant', pattern: /export\s+const\s+REQUEST_ID_HEADER\s*=\s*['"]X-Request-Id['"]/ },
  { name: 'req_<uuid> request ID generation', pattern: /req_\$\{/ },
  { name: 'X-Mikka-Api-Version header constant', pattern: /export\s+const\s+API_VERSION_HEADER\s*=\s*['"]X-Mikka-Api-Version['"]/ },
  { name: 'X-Mikka-Api-Floor header constant', pattern: /export\s+const\s+API_FLOOR_HEADER\s*=\s*['"]X-Mikka-Api-Floor['"]/ },
  { name: 'HOSTED_API_VERSION / HOSTED_API_FLOOR import', pattern: /HOSTED_API_VERSION[\s\S]*HOSTED_API_FLOOR|HOSTED_API_FLOOR[\s\S]*HOSTED_API_VERSION/ },
  { name: 'DEFAULT_MAX_BODY_BYTES (256 KiB)', pattern: /export\s+const\s+DEFAULT_MAX_BODY_BYTES\s*=\s*262_144\b/ },
  { name: 'Idempotency-Key header constant', pattern: /export\s+const\s+IDEMPOTENCY_KEY_HEADER\s*=\s*['"]Idempotency-Key['"]/ },
  { name: 'routeError canonical helper', pattern: /export\s+function\s+routeError\s*\(/ },
  { name: 'MESSAGE_TOO_LONG 413 payload refusal', pattern: /code:\s*['"]MESSAGE_TOO_LONG['"][\s\S]*httpStatus:\s*413/ },
  { name: 'VALIDATION_ERROR 400 validation refusal', pattern: /code:\s*['"]VALIDATION_ERROR['"][\s\S]*httpStatus:\s*400/ },
]

function unwrapExpression(node) {
  let current = node
  while (current) {
    if (
      ts.isParenthesizedExpression(current)
      || ts.isAsExpression(current)
      || ts.isSatisfiesExpression(current)
      || ts.isNonNullExpression(current)
    ) {
      current = current.expression
      continue
    }
    break
  }
  return current
}

function propertyNameText(name) {
  if (!name) return null
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text
  return null
}

function stringLiteralValue(node) {
  const unwrapped = unwrapExpression(node)
  if (!unwrapped) return null
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) return unwrapped.text
  return null
}

function numericExpressionValue(node) {
  const unwrapped = unwrapExpression(node)
  if (!unwrapped) return null
  if (ts.isNumericLiteral(unwrapped)) return Number(unwrapped.text)
  if (ts.isPrefixUnaryExpression(unwrapped) && unwrapped.operator === ts.SyntaxKind.MinusToken) {
    const inner = numericExpressionValue(unwrapped.operand)
    return inner === null ? null : -inner
  }
  if (ts.isBinaryExpression(unwrapped)) {
    const left = numericExpressionValue(unwrapped.left)
    const right = numericExpressionValue(unwrapped.right)
    if (left === null || right === null) return null
    if (unwrapped.operatorToken.kind === ts.SyntaxKind.AsteriskToken) return left * right
    if (unwrapped.operatorToken.kind === ts.SyntaxKind.PlusToken) return left + right
    if (unwrapped.operatorToken.kind === ts.SyntaxKind.MinusToken) return left - right
  }
  return null
}

function lineNumber(tree, node) {
  return tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1
}

function resolveObjectLiteral(node, declarations, seen = new Set()) {
  const unwrapped = unwrapExpression(node)
  if (!unwrapped) return null
  if (ts.isObjectLiteralExpression(unwrapped)) return unwrapped
  if (ts.isIdentifier(unwrapped) && !seen.has(unwrapped.text)) {
    const next = new Set(seen)
    next.add(unwrapped.text)
    return resolveObjectLiteral(declarations.get(unwrapped.text), declarations, next)
  }
  return null
}

function extractProps(obj) {
  const props = new Map()
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const key = propertyNameText(prop.name)
      if (key) props.set(key, prop.initializer)
    } else if (ts.isShorthandPropertyAssignment(prop)) {
      props.set(prop.name.text, prop.name)
    }
  }
  return props
}

function findDefineRouteCall(node, defineRouteNames, declarations, seen = new Set()) {
  const unwrapped = unwrapExpression(node)
  if (!unwrapped) return null
  if (ts.isIdentifier(unwrapped) && !seen.has(unwrapped.text)) {
    const next = new Set(seen)
    next.add(unwrapped.text)
    return findDefineRouteCall(declarations.get(unwrapped.text), defineRouteNames, declarations, next)
  }
  if (ts.isCallExpression(unwrapped)) {
    const callee = unwrapExpression(unwrapped.expression)
    if (ts.isIdentifier(callee) && defineRouteNames.has(callee.text)) return unwrapped
    if (ts.isIdentifier(callee) && callee.text === 'withRequestLog') {
      for (const arg of unwrapped.arguments) {
        const nested = findDefineRouteCall(arg, defineRouteNames, declarations, seen)
        if (nested) return nested
      }
    }
  }
  return null
}

export function auditDefineRoutePrimitiveSource(source, file = DEFINE_ROUTE_PATH) {
  const problems = []
  for (const marker of REQUIRED_PRIMITIVE_MARKERS) {
    if (!marker.pattern.test(source)) {
      problems.push(`${file}: missing required Stripe API primitive invariant (${marker.name})`)
    }
  }
  return problems
}

export function inspectStripeApiRouteSource(file, source) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const problems = []
  const defineRouteNames = new Set()
  const declarations = new Map()
  const exportedMethods = new Map()
  const methodContracts = new Map()

  for (const statement of tree.statements) {
    if (ts.isImportDeclaration(statement) && !statement.importClause?.isTypeOnly && ts.isStringLiteral(statement.moduleSpecifier)) {
      const spec = statement.moduleSpecifier.text
      if (spec.endsWith('primitives/define-route') || spec.endsWith('primitives/define-route.ts')) {
        const bindings = statement.importClause?.namedBindings
        if (bindings && ts.isNamedImports(bindings)) {
          for (const el of bindings.elements) {
            if (el.isTypeOnly) continue
            const imported = (el.propertyName ?? el.name).text
            if (imported === 'defineRoute') defineRouteNames.add(el.name.text)
          }
        }
      }
    }
    if (ts.isVariableStatement(statement)) {
      const isExported = Boolean(statement.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword))
      for (const decl of statement.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) {
          declarations.set(decl.name.text, decl.initializer)
          if (isExported && /^(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/.test(decl.name.text)) {
            exportedMethods.set(decl.name.text, decl.initializer)
          }
        }
      }
    }
  }

  for (const [method, initializer] of exportedMethods.entries()) {
    const call = defineRouteNames.size ? findDefineRouteCall(initializer, defineRouteNames, declarations) : null
    if (!call) continue
    const specObj = resolveObjectLiteral(call.arguments[0], declarations)
    if (!specObj) continue
    const props = extractProps(specObj)
    const line = lineNumber(tree, call)

    const hasIdempotency = props.has('idempotency')
    const hasMaxBodyBytes = props.has('maxBodyBytes')
    const hasBodySchema = props.has('bodySchema')

    const freshSession = props.get('freshSession')?.kind === ts.SyntaxKind.TrueKeyword && !specObj.properties.some(ts.isSpreadAssignment)
    methodContracts.set(method, { hasIdempotency, hasMaxBodyBytes, hasBodySchema, freshSession })

    if (hasIdempotency) {
      const val = stringLiteralValue(props.get('idempotency'))
      if (!val || !VALID_IDEMPOTENCY.has(val)) {
        problems.push(`${file}:${line} ${method} defineRoute \`idempotency\` must be 'required' or 'optional'`)
      }
    }

    if (hasMaxBodyBytes) {
      const expr = unwrapExpression(props.get('maxBodyBytes'))
      const isDefaultConst = expr && ts.isIdentifier(expr) && expr.text === 'DEFAULT_MAX_BODY_BYTES'
      if (!isDefaultConst) {
        const bytes = numericExpressionValue(expr)
        if (bytes === null || !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > MAX_ALLOWED_BODY_BYTES) {
          problems.push(`${file}:${line} ${method} defineRoute \`maxBodyBytes\` must be DEFAULT_MAX_BODY_BYTES or a positive integer <= ${MAX_ALLOWED_BODY_BYTES}`)
        }
      }
    }

    if (hasBodySchema && BODYLESS_METHODS.has(method)) {
      problems.push(`${file}:${line} ${method} route must not declare \`bodySchema\` on a bodyless HTTP method`)
    }
  }

  // Reject leaking raw `.stack` properties directly into JSON responses.
  function visit(node) {
    if (ts.isCallExpression(node)) {
      const callee = unwrapExpression(node.expression)
      const isJsonResponse =
        (ts.isIdentifier(callee) && (callee.text === 'routeJson' || callee.text === 'routeError'))
        || (ts.isPropertyAccessExpression(callee)
          && ts.isIdentifier(callee.expression)
          && callee.expression.text === 'Response'
          && callee.name.text === 'json')
      if (isJsonResponse && node.arguments[0]) {
        const inspectPayload = child => {
          if (ts.isPropertyAccessExpression(child) && child.name.text === 'stack') {
            problems.push(`${file}:${lineNumber(tree, child)} API JSON response must never expose raw .stack traces (use MikkaErrorContract / routeError)`)
          }
          ts.forEachChild(child, inspectPayload)
        }
        inspectPayload(node.arguments[0])
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)

  return { file, methodContracts, problems }
}

export function apiRouteFiles(root = process.cwd()) {
  const files = execFileSync(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  ).split('\0')
  return [...new Set(files)]
    .filter(file => /^app\/api\/(?:.+\/)?route\.ts$/.test(file) && existsSync(resolve(root, file)))
    .sort()
}

export function auditStripeApiContracts(root = process.cwd()) {
  const problems = []
  const defineRouteAbs = resolve(root, DEFINE_ROUTE_PATH)
  if (!existsSync(defineRouteAbs)) {
    problems.push(`${DEFINE_ROUTE_PATH}: missing canonical defineRoute primitive`)
  } else {
    problems.push(...auditDefineRoutePrimitiveSource(readFileSync(defineRouteAbs, 'utf8'), DEFINE_ROUTE_PATH))
  }

  const files = apiRouteFiles(root)
  const routeResults = files.map(file => inspectStripeApiRouteSource(file, readFileSync(resolve(root, file), 'utf8')))
  for (const entry of routeResults) {
    problems.push(...entry.problems)
  }

  const flagship = routeResults.find(entry => entry.file === FLAGSHIP_STRIPE_WRITE_ROUTE)
  if (!flagship) {
    problems.push(`${FLAGSHIP_STRIPE_WRITE_ROUTE}: flagship Stripe write route missing`)
  } else {
    const post = flagship.methodContracts.get('POST')
    if (!post?.hasIdempotency || !post?.hasMaxBodyBytes) {
      problems.push(`${FLAGSHIP_STRIPE_WRITE_ROUTE}: POST handler must declare Stripe \`idempotency\` and \`maxBodyBytes\` guards in defineRoute`)
    }
  }

  return {
    ok: problems.length === 0,
    checkedRoutes: routeResults.length,
    problems,
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const result = auditStripeApiContracts(process.cwd())
  if (process.argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  } else if (!result.ok) {
    process.stderr.write(`[stripe-api-contract-policy] ${result.problems.length} problem(s):\n${result.problems.map(p => `- ${p}`).join('\n')}\n`)
  } else {
    process.stdout.write(`[stripe-api-contract-policy] ok: verified defineRoute Stripe invariants across ${result.checkedRoutes} API routes\n`)
  }
  if (!result.ok) process.exitCode = 1
}

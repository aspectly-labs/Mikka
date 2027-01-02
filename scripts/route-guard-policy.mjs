#!/usr/bin/env node
// Strict API route guard policy: every route under app/api/**/route.ts must
// wrap its exported HTTP handlers in `defineRoute(spec, handler)` from
// `@/lib/primitives/define-route` with explicit `auth`, `origin`, and `workspace`.
// Permanently enforced at strict zero unguarded routes — no baseline file exists.
//
// Usage: node scripts/route-guard-policy.mjs        check; exits 1 on violations
//        node scripts/route-guard-policy.mjs --json print scan + audit JSON
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { posix, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'

export const DEFINE_ROUTE_MODULE = 'lib/primitives/define-route'
export const HTTP_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'])
export const VALID_AUTH = new Set([
  'public',
  'session',
  'human-session-only',
  'cron-secret',
  'webhook-signature',
])
export const VALID_ORIGIN = new Set([
  'any',
  'same-origin-or-desktop',
  'native-mobile-allowed',
])
export const VALID_WORKSPACE = new Set([
  'none',
  'member',
  'admin',
  'pat-scoped',
])
const NON_SESSION_AUTH = new Set(['public', 'cron-secret', 'webhook-signature'])
const TRANSPARENT_WRAPPERS = new Set(['withRequestLog', 'cronJob'])

function isExported(node) {
  return Boolean(node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword))
}

function bindingNames(node) {
  if (ts.isIdentifier(node)) return [node.text]
  if (ts.isObjectBindingPattern(node) || ts.isArrayBindingPattern(node)) {
    return node.elements.flatMap(element => (ts.isBindingElement(element) ? bindingNames(element.name) : []))
  }
  return []
}

function normalizeModuleTarget(file, specifier) {
  if (specifier.startsWith('@/')) {
    return specifier.slice(2).replace(/\.[cm]?[jt]sx?$/, '')
  }
  if (specifier.startsWith('.')) {
    return posix.normalize(posix.join(posix.dirname(file), specifier)).replace(/\.[cm]?[jt]sx?$/, '')
  }
  return specifier
}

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

function validateDefineRouteSpec(file, tree, callNode, declarations) {
  const errors = []
  const line = lineNumber(tree, callNode)
  const specArg = callNode.arguments[0]
  const specObj = resolveObjectLiteral(specArg, declarations)
  if (!specObj) {
    errors.push(`${file}:${line} defineRoute spec must be a static object literal with explicit auth, origin, and workspace`)
    return errors
  }

  const props = new Map()
  for (const prop of specObj.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const key = propertyNameText(prop.name)
      if (key) props.set(key, prop.initializer)
    } else if (ts.isShorthandPropertyAssignment(prop)) {
      props.set(prop.name.text, prop.name)
    } else if (ts.isMethodDeclaration(prop)) {
      const key = propertyNameText(prop.name)
      if (key) props.set(key, prop)
    }
  }

  const auth = stringLiteralValue(props.get('auth'))
  const origin = stringLiteralValue(props.get('origin'))
  const workspace = stringLiteralValue(props.get('workspace'))

  if (!auth || !VALID_AUTH.has(auth)) {
    errors.push(`${file}:${line} defineRoute spec requires explicit valid literal \`auth\` (${[...VALID_AUTH].join(' | ')})`)
  }
  if (!origin || !VALID_ORIGIN.has(origin)) {
    errors.push(`${file}:${line} defineRoute spec requires explicit valid literal \`origin\` (${[...VALID_ORIGIN].join(' | ')})`)
  }
  if (!workspace || !VALID_WORKSPACE.has(workspace)) {
    errors.push(`${file}:${line} defineRoute spec requires explicit valid literal \`workspace\` (${[...VALID_WORKSPACE].join(' | ')})`)
  }
  if (auth && NON_SESSION_AUTH.has(auth) && workspace && workspace !== 'none') {
    errors.push(`${file}:${line} defineRoute auth "${auth}" must use workspace: "none" (got "${workspace}")`)
  }
  if (auth === 'webhook-signature' && !props.has('verifyWebhook')) {
    errors.push(`${file}:${line} defineRoute auth "webhook-signature" must provide \`verifyWebhook\``)
  }

  return errors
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
    if (ts.isIdentifier(callee) && defineRouteNames.has(callee.text)) {
      return unwrapped
    }
    if (ts.isIdentifier(callee) && TRANSPARENT_WRAPPERS.has(callee.text)) {
      for (const arg of unwrapped.arguments) {
        const nested = findDefineRouteCall(arg, defineRouteNames, declarations, seen)
        if (nested) return nested
      }
    }
  }
  return null
}

/**
 * Statically inspects one `app/api/.../route.ts` file.
 * A route is `guarded` only when every exported HTTP method handler is wrapped in
 * `defineRoute(...)` imported from `@/lib/primitives/define-route` with a valid spec.
 */
export function inspectApiRouteSource(file, source) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const defineRouteNames = new Set()
  const declarations = new Map()
  const exportedMethods = new Map()

  for (const statement of tree.statements) {
    if (ts.isImportDeclaration(statement) && !statement.importClause?.isTypeOnly) {
      const moduleSpecifier = ts.isStringLiteral(statement.moduleSpecifier) ? statement.moduleSpecifier.text : ''
      if (normalizeModuleTarget(file, moduleSpecifier) === DEFINE_ROUTE_MODULE) {
        const bindings = statement.importClause?.namedBindings
        if (bindings && ts.isNamedImports(bindings)) {
          for (const element of bindings.elements) {
            if (element.isTypeOnly) continue
            const imported = (element.propertyName ?? element.name).text
            if (imported === 'defineRoute') defineRouteNames.add(element.name.text)
          }
        }
      }
    }
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        for (const name of bindingNames(declaration.name)) {
          declarations.set(name, declaration.initializer)
          if (isExported(statement) && HTTP_METHODS.has(name)) {
            exportedMethods.set(name, declaration.initializer ?? null)
          }
        }
      }
    }
    if (ts.isFunctionDeclaration(statement) && statement.name && isExported(statement) && HTTP_METHODS.has(statement.name.text)) {
      exportedMethods.set(statement.name.text, statement)
    }
  }

  const reexportedMethods = new Map()

  for (const statement of tree.statements) {
    if (!ts.isExportDeclaration(statement) || statement.isTypeOnly) continue
    if (statement.exportClause && ts.isNamedExports(statement.exportClause)) {
      for (const element of statement.exportClause.elements) {
        if (element.isTypeOnly) continue
        const exportedName = element.name.text
        if (!HTTP_METHODS.has(exportedName)) continue
        if (statement.moduleSpecifier) {
          exportedMethods.set(exportedName, null)
          if (ts.isStringLiteral(statement.moduleSpecifier)) {
            const importedName = element.propertyName?.text ?? exportedName
            const normalized = normalizeModuleTarget(file, statement.moduleSpecifier.text)
            const targetFile = `${normalized}.ts`
            if (/^app\/api\/(?:.+\/)?route\.ts$/.test(targetFile)) {
              reexportedMethods.set(exportedName, { targetFile, importedName })
            }
          }
        } else {
          const localName = element.propertyName?.text ?? exportedName
          exportedMethods.set(exportedName, declarations.get(localName) ?? null)
        }
      }
    }
  }

  const methods = [...exportedMethods.keys()].sort()
  const guardedMethods = []
  const unguardedMethods = []
  const specErrors = []

  for (const method of methods) {
    const initializer = exportedMethods.get(method)
    const call = defineRouteNames.size
      ? findDefineRouteCall(initializer, defineRouteNames, declarations)
      : null
    if (!call) {
      unguardedMethods.push(method)
      continue
    }
    const errors = validateDefineRouteSpec(file, tree, call, declarations)
    if (errors.length) {
      specErrors.push(...errors)
    } else {
      guardedMethods.push(method)
    }
  }

  const status = specErrors.length > 0
    ? 'invalid'
    : methods.length > 0 && unguardedMethods.length === 0
      ? 'guarded'
      : 'unguarded'

  return { file, status, methods, guardedMethods, unguardedMethods, specErrors, reexportedMethods }
}

/** Lists all `app/api/.../route.ts` files (tracked and untracked, excluding gitignored paths). */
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

export function scanApiRoutes(root = process.cwd()) {
  const files = apiRouteFiles(root)
  const rawResults = files.map(file => inspectApiRouteSource(file, readFileSync(resolve(root, file), 'utf8')))
  const byFile = new Map(rawResults.map(entry => [entry.file, entry]))

  const isMethodGuarded = (file, method, seen = new Set()) => {
    const key = `${file}#${method}`
    if (seen.has(key)) return false
    seen.add(key)
    const entry = byFile.get(file)
    if (!entry) return false
    if (entry.guardedMethods.includes(method)) return true
    const reexport = entry.reexportedMethods?.get(method)
    if (!reexport) return false
    return isMethodGuarded(reexport.targetFile, reexport.importedName, seen)
  }

  const results = rawResults.map(entry => {
    if (!entry.reexportedMethods?.size || entry.unguardedMethods.length === 0) {
      const { reexportedMethods: _ignored, ...clean } = entry
      return clean
    }
    const guardedMethods = [...entry.guardedMethods]
    const unguardedMethods = []
    for (const method of entry.unguardedMethods) {
      if (isMethodGuarded(entry.file, method)) {
        guardedMethods.push(method)
      } else {
        unguardedMethods.push(method)
      }
    }
    guardedMethods.sort()
    const status = entry.specErrors.length > 0
      ? 'invalid'
      : entry.methods.length > 0 && unguardedMethods.length === 0
        ? 'guarded'
        : 'unguarded'
    return {
      file: entry.file,
      status,
      methods: entry.methods,
      guardedMethods,
      unguardedMethods,
      specErrors: entry.specErrors,
    }
  })

  return {
    total: results.length,
    guarded: results.filter(entry => entry.status === 'guarded'),
    unguarded: results.filter(entry => entry.status === 'unguarded'),
    invalid: results.filter(entry => entry.status === 'invalid'),
    results,
  }
}

export function auditApiRoutes(scan) {
  const problems = []
  for (const entry of scan.invalid) {
    problems.push(...entry.specErrors)
  }
  for (const entry of scan.unguarded) {
    const methods = entry.unguardedMethods.length ? entry.unguardedMethods.join(', ') : 'no HTTP methods'
    problems.push(
      `${entry.file}: unguarded API route (${methods}); wrap exported handlers in defineRoute(...) from @/lib/primitives/define-route`,
    )
  }
  return problems
}

export function runRouteGuardPolicy(root = process.cwd()) {
  const scan = scanApiRoutes(root)
  return { scan, problems: auditApiRoutes(scan) }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const argv = process.argv.slice(2)
  const { scan, problems } = runRouteGuardPolicy(process.cwd())

  if (argv.includes('--json')) {
    process.stdout.write(
      JSON.stringify(
        {
          total: scan.total,
          guarded: scan.guarded.map(entry => ({ file: entry.file, methods: entry.methods })),
          unguarded: scan.unguarded.map(entry => ({ file: entry.file, methods: entry.unguardedMethods })),
          invalid: scan.invalid.map(entry => ({ file: entry.file, errors: entry.specErrors })),
          problems,
        },
        null,
        2,
      ) + '\n',
    )
    process.exit(problems.length ? 1 : 0)
  }

  if (problems.length) {
    process.stderr.write(
      `[route-guard-policy] ${problems.length} problem(s):\n${problems.map(problem => `- ${problem}`).join('\n')}\n`,
    )
    process.exit(1)
  }
  process.stdout.write(`[route-guard-policy] ok: ${scan.guarded.length} guarded, 0 unguarded\n`)
}

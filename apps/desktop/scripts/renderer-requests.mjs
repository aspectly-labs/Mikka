// The API routes the official UI requests, read from its source without
// running it. scripts/ui-api-routes.test.mjs checks that the server serves each
// one (apps/api/generated/routes.json), for the web and desktop builds, and the
// official UI's CI runs the same check against its own commit.
//
// Both targets load apps/web and its workspace packages. Only Web imports
// the browser runtime. The client transport prefixes relative REST paths,
// chooses the platform RPC endpoint and defaults a request with a body to POST.
// The scan also records:
//
// - a request whose URL is written at the call: `fetch('/api/x')`,
//   `fetch(withBasePath(\`/api/x/${id}\`))`, or a request helper called with the
//   URL, wherever that helper is defined (`readJson(url)`, an imported
//   `fetchSettingsData(url)`, `send(url, 'PATCH', body)`);
// - a call to a helper that builds the URL itself from its parameters
//   (`settingsRead('issue-states')` becomes `/api/settings/issue-states`);
// - a SWR key (`useSWR('/api/x', fetcher)`), which its fetcher reads with GET;
// - every other `/api/…` literal in the module (a path returned by a
//   `…Path()` function, an endpoint constant), as a GET unless its call says otherwise. Links and
//   browser hand-offs are left out: they never reach the main process.
//
// It is still a lower bound: a URL assembled at run time from values the source
// does not name cannot be read. The fixture end-to-end capture covers those.
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import ts from 'typescript'

const SERVER_FILE = /^(?:app\/api\/|app\/actions\/|lib\/server-runtime\/|lib\/intl\/i18n-server(?:\.ts|$)|lib\/server-only\.ts$|lib\/(?:auth|db|session)\.ts$|lib\/db\/|lib\/desktop-rpc\/(?:registry|schemas|handler|bootstrap|authentication|session(?:-cache(?:-context)?)?)\.ts$)/
const EXTENSIONS = ['', '.ts', '.tsx', '.mts', '.js', '.mjs', '/index.ts', '/index.tsx', '/index.js']
const METHODS = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD)$/
/** SWR's hooks, whose first argument is the key the fetcher reads (`useSWR`, `useSWRImmutable`, `useSWRInfinite`). */
const SWR_HOOK = /^useSWR(?:Immutable|Infinite)?$/
/** Calls that leave the renderer instead of requesting: links and external browser hand-offs. */
const NAVIGATIONS = new Set(['assign', 'replace', 'open', 'openExternal', 'navigate', 'push', 'pushState', 'replaceState'])
/** Literal holes are written as this character; `*` in the report. */
export const HOLE = '\u0000'

const slash = value => value.split(sep).join('/')

function resolver(repository, overlay) {
  return (specifier, importer) => {
    let candidate
    if (/^@mikka\/(client|patterns|ui)$/.test(specifier)) candidate = join(overlay, 'packages', specifier.slice('@mikka/'.length), 'src/index')
    else if (specifier.startsWith('@/')) candidate = join(repository, specifier.slice(2))
    else if (specifier.startsWith('.')) candidate = resolve(dirname(importer), specifier)
    else return null
    for (const extension of EXTENSIONS) {
      const path = candidate + extension
      if (existsSync(path) && statSync(path).isFile()) return path
    }
    return null
  }
}

function moduleSpecifiers(ast) {
  const found = []
  const visit = node => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      if (!(ts.isImportDeclaration(node) && node.importClause?.isTypeOnly) && !(ts.isExportDeclaration(node) && node.isTypeOnly)) found.push(node.moduleSpecifier.text)
    }
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) found.push(node.arguments[0].text)
    ts.forEachChild(node, visit)
  }
  visit(ast)
  return found
}

const parse = (path, source) => ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, /\.[jt]sx$/.test(path) ? ts.ScriptKind.TSX : ts.ScriptKind.TS)

/** Parse the shared application and target-specific runtime without executing checkout code. */
export function rendererModules(repository, { overlay = join(repository, '.hosted-ui'), target = 'desktop' } = {}) {
  if (!['desktop', 'web'].includes(target)) throw new Error('FRONTEND_TARGET_INVALID')
  const resolveModule = resolver(repository, overlay)
  const root = realpathSync(repository) + sep
  const pending = [join(overlay, 'apps/web/src/main.tsx')]
  if (target === 'web') pending.push(join(repository, 'apps/frontend/src/web/runtime.ts'))
  const modules = new Map()
  while (pending.length) {
    const path = pending.pop()
    const name = slash(relative(repository, path))
    if (modules.has(name) || SERVER_FILE.test(name) || !/\.[cm]?[jt]sx?$/.test(path) || path.includes(`${sep}node_modules${sep}`)) continue
    if (!realpathSync(path).startsWith(root)) throw new Error('FRONTEND_MODULE_OUTSIDE_REPOSITORY')
    const source = readFileSync(path, 'utf8')
    const ast = parse(path, source)
    const imports = new Map()
    modules.set(name, { name, path, source, ast, imports, target })
    for (const specifier of moduleSpecifiers(ast)) {
      const target = resolveModule(specifier, path)
      if (!target) continue
      imports.set(specifier, slash(relative(repository, target)))
      pending.push(target)
    }
  }
  return modules
}

/** `withBasePath`, assertions and parentheses unwrapped down to the URL expression. */
function unwrap(node) {
  if (!node) return null
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node)) return unwrap(node.expression)
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'withBasePath') return unwrap(node.arguments[0])
  return node
}

/**
 * The module's `const x = …` initializers, resolved by scope: an identifier
 * reads the declaration in the innermost block that encloses it, so two
 * functions' own `const url` never mix.
 */
function constants(ast) {
  const declarations = new Map()
  const visit = node => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isVariableDeclarationList(node.parent) && node.parent.flags & ts.NodeFlags.Const) {
      const list = declarations.get(node.name.text) ?? []
      list.push(node)
      declarations.set(node.name.text, list)
    }
    ts.forEachChild(node, visit)
  }
  visit(ast)
  const scope = node => {
    let at = node.parent
    while (at && !ts.isBlock(at) && !ts.isSourceFile(at) && !ts.isModuleBlock(at) && !ts.isCaseClause(at) && !ts.isFunctionLike(at)) at = at.parent
    return at ?? ast
  }
  const depth = node => { let count = 0; for (let at = node; at; at = at.parent) count++; return count }
  const resolve = identifier => {
    let best, bestDepth = -1
    for (const declaration of declarations.get(identifier.text) ?? []) {
      const block = scope(declaration)
      if (block.pos > identifier.pos || identifier.end > block.end) continue
      const level = depth(block)
      if (level > bestDepth) { best = declaration; bestDepth = level }
    }
    return best?.initializer
  }
  return { has: identifier => resolve(identifier) !== undefined, get: identifier => resolve(identifier) }
}

/** A query-string suffix such as `params.size ? \`?${params}\` : ''`: never part of the route. */
function queryOnly(node, values, depth = 0) {
  node = unwrap(node)
  if (!node || depth > 4) return false
  if (ts.isIdentifier(node)) return values.has(node) && queryOnly(values.get(node), values, depth + 1)
  if (ts.isStringLiteralLike(node)) return node.text === '' || node.text.startsWith('?')
  if (ts.isTemplateExpression(node)) return node.head.text.startsWith('?')
  if (ts.isConditionalExpression(node)) return queryOnly(node.whenTrue, values, depth + 1) && queryOnly(node.whenFalse, values, depth + 1)
  return false
}

/**
 * The paths a URL expression names, with `${…}` holes written as HOLE: both
 * branches of a conditional, a constant's value. `bind` substitutes a helper's
 * literal arguments for its parameters; a hole that only adds a query string is
 * dropped.
 */
function pathsOf(node, values, bind = new Map(), depth = 0) {
  node = unwrap(node)
  if (!node || depth > 10) return []
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
    const fn = values.get(node.expression)
    if (fn && ts.isArrowFunction(fn) && !ts.isBlock(fn.body)) return pathsOf(fn.body, values, bind, depth + 1)
  }
  if (ts.isIdentifier(node)) {
    if (bind.has(node.text)) return [bind.get(node.text)]
    return values.has(node) ? pathsOf(values.get(node), values, bind, depth + 1) : []
  }
  if (ts.isConditionalExpression(node)) return [...pathsOf(node.whenTrue, values, bind, depth + 1), ...pathsOf(node.whenFalse, values, bind, depth + 1)]
  if (ts.isBinaryExpression(node) && (node.operatorToken.kind === ts.SyntaxKind.BarBarToken || node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)) return [...pathsOf(node.left, values, bind, depth + 1), ...pathsOf(node.right, values, bind, depth + 1)]
  if (ts.isStringLiteralLike(node)) return [node.text]
  // `'/api/workspaces/' + encodeURIComponent(id) + '/x'`: a piece that is not a literal is a hole.
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const piece = operand => {
      const found = pathsOf(operand, values, bind, depth + 1)
      return found.length ? found : [queryOnly(operand, values) ? '' : HOLE]
    }
    return piece(node.left).flatMap(left => piece(node.right).map(right => left + right))
  }
  if (!ts.isTemplateExpression(node)) return []
  let text = node.head.text
  for (const span of node.templateSpans) {
    const expression = unwrap(span.expression)
    if (expression && ts.isIdentifier(expression) && bind.has(expression.text)) text += bind.get(expression.text)
    else if (!queryOnly(span.expression, values)) text += HOLE
    text += span.literal.text
  }
  return [text]
}

/** The HTTP method a request declares — `fetch(url, { method })` or `send(url, 'POST', body)` — defaulting to GET. */
function methodOf(call, bind = new Map()) {
  for (const init of call.arguments.slice(1)) {
    if (ts.isStringLiteralLike(init) && METHODS.test(init.text)) return init.text
    if (ts.isIdentifier(init) && bind.has(init.text) && METHODS.test(bind.get(init.text))) return bind.get(init.text)
    if (!ts.isObjectLiteralExpression(init)) continue
    for (const property of init.properties) {
      const named = (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) && ts.isIdentifier(property.name) && property.name.text === 'method'
      if (!named) continue
      const value = ts.isPropertyAssignment(property) ? property.initializer : property.name
      if (ts.isStringLiteralLike(value)) return value.text.toUpperCase()
      if (ts.isIdentifier(value) && bind.has(value.text)) return bind.get(value.text).toUpperCase()
    }
  }
  return null
}

/** Links, `location` writes and external-browser hand-offs leave the renderer: the main process never sees them. */
function navigates(node) {
  for (let at = node.parent; at; at = at.parent) {
    if (ts.isJsxAttribute(at) || ts.isJsxOpeningElement(at) || ts.isJsxSelfClosingElement(at)) return true
    if (ts.isPropertyAccessExpression(at) && at.name.text === 'href') return true
    if (ts.isBinaryExpression(at) && at.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(at.left) && ['href', 'location', 'src', 'action'].includes(at.left.name.text)) return true
    if (ts.isPropertyAssignment(at) && ts.isIdentifier(at.name) && ['href', 'src', 'action'].includes(at.name.text)) return true
    if (ts.isCallExpression(at)) {
      const callee = at.expression
      const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : ''
      if (NAVIGATIONS.has(name)) return true
    }
    if (ts.isStatement(at) || ts.isFunctionLike(at)) return false
  }
  return false
}

const calleeName = call => ts.isIdentifier(call.expression) ? call.expression.text : ts.isPropertyAccessExpression(call.expression) ? call.expression.name.text : ''

/** Function-like declarations of a module, by local name. */
function functions(ast) {
  const found = new Map()
  const visit = node => {
    if (ts.isFunctionDeclaration(node) && node.name) found.set(node.name.text, node)
    else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) found.set(node.name.text, node.initializer)
    else if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name) && !found.has(node.name.text)) found.set(node.name.text, node)
    ts.forEachChild(node, visit)
  }
  visit(ast)
  return found
}

const parameterNames = fn => fn.parameters.map(parameter => (ts.isIdentifier(parameter.name) ? parameter.name.text : null))

/** Local import bindings: local name → [resolved module, exported name]. */
function importBindings(module) {
  const bindings = new Map()
  for (const statement of module.ast.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue
    const target = module.imports.get(statement.moduleSpecifier.text)
    const named = statement.importClause?.namedBindings
    if (!target || !named || !ts.isNamedImports(named)) continue
    for (const element of named.elements) bindings.set(element.name.text, [target, (element.propertyName ?? element.name).text])
  }
  return bindings
}

/** Names a module re-exports from another: exported name → [module, name there]. */
function reexports(module) {
  const found = new Map()
  for (const statement of module.ast.statements) {
    if (!ts.isExportDeclaration(statement) || !statement.moduleSpecifier || !ts.isStringLiteral(statement.moduleSpecifier)) continue
    const target = module.imports.get(statement.moduleSpecifier.text)
    if (!target || !statement.exportClause || !ts.isNamedExports(statement.exportClause)) continue
    for (const element of statement.exportClause.elements) found.set(element.name.text, [target, (element.propertyName ?? element.name).text])
  }
  return found
}

/**
 * The API requests a renderer makes: path (holes as HOLE, no query string) →
 * { methods, files }. A path seen only as a bare literal carries GET.
 */
export function rendererRequests(modules) {
  const info = new Map()
  for (const module of modules.values()) {
    info.set(module.name, { module, values: constants(module.ast), functions: functions(module.ast), bindings: importBindings(module), reexports: reexports(module) })
  }
  /** A function's declaration, following imports and re-exports. */
  const lookup = (moduleName, name, depth = 0) => {
    const entry = info.get(moduleName)
    if (!entry || depth > 8) return null
    if (entry.functions.has(name)) return { entry, fn: entry.functions.get(name) }
    const next = entry.bindings.get(name) ?? entry.reexports.get(name)
    return next ? lookup(next[0], next[1], depth + 1) : null
  }
  // A request helper reaches `fetch` itself or through another helper; found to a fixed point.
  const helpers = new Map()
  const key = (entry, fn) => `${entry.module.name}:${fn.pos}`
  const isRequest = (entry, call) => {
    const name = calleeName(call)
    if (name === 'fetch' && (ts.isIdentifier(call.expression) || (ts.isPropertyAccessExpression(call.expression) && ['window', 'globalThis', 'self'].includes(call.expression.expression.getText())))) return true
    if (!ts.isIdentifier(call.expression)) return false
    const found = lookup(entry.module.name, name)
    return Boolean(found && helpers.has(key(found.entry, found.fn)))
  }
  for (let changed = true, pass = 0; changed && pass < 8; pass++) {
    changed = false
    for (const entry of info.values()) {
      for (const fn of entry.functions.values()) {
        const id = key(entry, fn)
        if (helpers.has(id) || !fn.body) continue
        let calls = null
        const visit = node => {
          if (calls) return
          if (ts.isCallExpression(node) && isRequest(entry, node)) calls = node
          else ts.forEachChild(node, visit)
        }
        visit(fn.body)
        if (calls) { helpers.set(id, { entry, fn, call: calls }); changed = true }
      }
    }
  }

  const sites = new Map()
  const record = (path, method, file) => {
    if (!path?.startsWith('/api/') && !path?.startsWith('/mikka/api/')) return
    const route = path.replace(/^\/mikka/, '').split(/[?#]/, 1)[0]
    if (route === '/api/') return
    const site = sites.get(route) ?? { path: route, methods: new Set(), files: new Set(), bare: true }
    if (method) { site.methods.add(method); site.bare = false }
    site.files.add(file)
    sites.set(route, site)
  }
  // Resolve the actual transport declaration, including renamed imports. The
  // schema is the first argument of rest/restOrNull, before the relative path.
  const transport = [...info.values()].find(entry => entry.module.name.endsWith('/packages/client/src/transport.ts'))
  const fetchApi = transport?.functions.get('fetchApi')
  const fetchCall = fetchApi && helpers.get(key(transport, fetchApi))?.call
  const clientCall = (entry, call, bind = new Map()) => {
    if (!ts.isIdentifier(call.expression)) return null
    const found = lookup(entry.module.name, call.expression.text)
    if (!found || found.entry !== transport) return null
    const name = found.fn.name?.text
    if (!['fetchApi', 'request', 'rest', 'restOrNull'].includes(name)) return null
    const index = name.startsWith('rest') ? 1 : 0
    const options = unwrap(call.arguments[index + 1])
    const body = options && ts.isObjectLiteralExpression(options) && options.properties.some(property => property.name?.text === 'body')
    const method = methodOf(call, bind) ?? (body ? 'POST' : 'GET')
    const paths = pathsOf(call.arguments[index], entry.values, bind).map(path => {
      // fetchApi's native RPC branch precedes the ordinary relative path.
      // Read both from the fetch expression so a changed prefix or IPC path is visible.
      if (!fetchCall) throw new Error('FRONTEND_CLIENT_FETCH_REQUIRED')
      const choices = pathsOf(fetchCall.arguments[0], transport.values, new Map([[parameterNames(fetchApi)[0], path]]))
      const endpoint = path === 'rpc' && entry.module.target === 'desktop' ? choices[0] : choices.at(-1)
      if (!endpoint?.startsWith('/mikka/api/')) throw new Error('FRONTEND_CLIENT_API_PREFIX_REQUIRED')
      return endpoint
    })
    return { paths, method }
  }
  const consumed = new Set()
  /** The literal a request names, through the constants it is read from, is that request's, not a bare GET. */
  const consume = (node, values, depth = 0) => {
    node = unwrap(node)
    if (!node || depth > 4) return
    if (ts.isIdentifier(node)) { if (values.has(node)) consume(values.get(node), values, depth + 1) }
    else if (ts.isConditionalExpression(node)) { consume(node.whenTrue, values, depth + 1); consume(node.whenFalse, values, depth + 1) }
    else consumed.add(node)
  }
  for (const entry of info.values()) {
    const file = entry.module.name
    const visit = node => {
      if (ts.isCallExpression(node) && !navigates(node)) {
        const url = node.arguments[0]
        const client = clientCall(entry, node)
        if (client) {
          for (const path of client.paths) record(path, client.method, file)
        } else if (url && isRequest(entry, node) && node !== fetchCall) {
          const paths = pathsOf(url, entry.values).filter(path => path.includes('/api/'))
          for (const path of paths) record(path, methodOf(node) ?? 'GET', file)
          if (paths.length) consume(url, entry.values)
        } else if (url && SWR_HOOK.test(calleeName(node) ?? '')) {
          // A SWR key is the URL its fetcher reads: a GET, whatever the fetcher is.
          const paths = pathsOf(url, entry.values).filter(path => path.includes('/api/'))
          for (const path of paths) record(path, 'GET', file)
          if (paths.length) consume(url, entry.values)
        }
        // A helper that builds its URL from its parameters, called with literals.
        const found = ts.isIdentifier(node.expression) ? lookup(file, node.expression.text) : null
        const helper = found && helpers.get(key(found.entry, found.fn))
        if (helper && !client) {
          const names = parameterNames(helper.fn)
          const bind = new Map()
          names.forEach((name, index) => {
            const argument = unwrap(node.arguments[index])
            if (name && argument && ts.isStringLiteralLike(argument)) bind.set(name, argument.text)
          })
          const marked = new Map([...bind.keys()].map(name => [name, '\u0001']))
          const clientHelper = clientCall(helper.entry, helper.call, marked)
          if (clientHelper?.paths.some(path => path.includes('\u0001'))) {
            const bound = clientCall(helper.entry, helper.call, bind)
            for (const path of bound.paths) record(path, bound.method, file)
          }
          const usesParameter = !clientHelper && bind.size > 0 && pathsOf(helper.call.arguments[0], helper.entry.values, marked).some(path => path.includes('\u0001'))
          if (usesParameter) {
            for (const path of pathsOf(helper.call.arguments[0], helper.entry.values, bind)) {
              if (path.includes('/api/')) record(path, methodOf(helper.call, bind) ?? methodOf(node) ?? 'GET', file)
            }
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(entry.module.ast)
  }
  // Every other `/api/…` literal: a SWR key, a path a `…Path()` helper returns.
  for (const entry of info.values()) {
    const file = entry.module.name
    const visit = node => {
      if ((ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) && !consumed.has(node)) {
        const text = ts.isTemplateExpression(node) ? pathsOf(node, entry.values)[0] : node.text
        if ((text?.startsWith('/api/') || text?.startsWith('/mikka/api/')) && !navigates(node) && !ts.isImportDeclaration(node.parent) && !ts.isExportDeclaration(node.parent) && !(ts.isCallExpression(node.parent) && node.parent.expression.kind === ts.SyntaxKind.ImportKeyword)) {
          record(text, null, file)
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(entry.module.ast)
  }
  for (const site of sites.values()) if (!site.methods.size) site.methods.add('GET')
  return sites
}

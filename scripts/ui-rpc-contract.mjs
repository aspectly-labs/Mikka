// AST-based cross-repo RPC action & argument-arity verification between the
// official UI checkout (.hosted-ui) and Mikka's Desktop RPC contract
// (lib/desktop-rpc/schemas.ts + lib/desktop-rpc/registry.ts).
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import ts from 'typescript'
import { tsImport } from 'tsx/esm/api'

const RPC_HELPERS = new Set(['rpc', 'mutateRpc'])

function unwrap(node) {
  let current = node
  while (
    current &&
    (ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isNonNullExpression(current) ||
      ts.isSatisfiesExpression(current))
  ) {
    current = current.expression
  }
  return current ?? null
}

function propKey(name) {
  return ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : null
}

function resolveTsFile(repository, fromFile, specifier) {
  const base = specifier.startsWith('@/') ? join(repository, specifier.slice(2)) : resolve(dirname(fromFile), specifier)
  for (const ext of ['', '.ts', '.tsx', '/index.ts', '/index.tsx']) {
    const candidate = base + ext
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  }
  return null
}

function exportedSymbols(repository, filePath, cache = new Map()) {
  if (cache.has(filePath)) return cache.get(filePath)
  const names = new Set()
  cache.set(filePath, names)
  const ast = ts.createSourceFile(filePath, readFileSync(filePath, 'utf8'), ts.ScriptTarget.Latest, true)
  const hasExport = node => node.modifiers?.some(mod => mod.kind === ts.SyntaxKind.ExportKeyword)
  for (const stmt of ast.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name && hasExport(stmt)) names.add(stmt.name.text)
    else if (ts.isVariableStatement(stmt) && hasExport(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) names.add(decl.name.text)
      }
    } else if (ts.isExportDeclaration(stmt) && !stmt.isTypeOnly) {
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) if (!el.isTypeOnly) names.add(el.name.text)
      } else if (!stmt.exportClause && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const target = resolveTsFile(repository, filePath, stmt.moduleSpecifier.text)
        if (target) for (const name of exportedSymbols(repository, target, cache)) names.add(name)
      }
    }
  }
  return names
}

function collectNamespaceImports(repository, registryFile, ast) {
  const namespaceImports = new Map()
  for (const stmt of ast.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
    const bindings = stmt.importClause?.namedBindings
    if (!bindings || !ts.isNamespaceImport(bindings)) continue
    const target = resolveTsFile(repository, registryFile, stmt.moduleSpecifier.text)
    if (target) namespaceImports.set(bindings.name.text, target)
  }
  return namespaceImports
}

function findModulesObject(ast) {
  let found = null
  const visit = node => {
    if (found) return
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'modules' && node.initializer) {
      const init = unwrap(node.initializer)
      if (init && ts.isObjectLiteralExpression(init)) {
        found = init
        return
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(ast)
  return found
}

function modulePropertyEntry(prop) {
  if (ts.isShorthandPropertyAssignment(prop)) return { group: prop.name.text, value: prop.name }
  if (ts.isPropertyAssignment(prop)) {
    const group = propKey(prop.name)
    return group ? { group, value: unwrap(prop.initializer) } : null
  }
  return null
}

function addNamespaceExports(repository, namespaceImports, exportCache, actions, group, ident) {
  const target = namespaceImports.get(ident)
  if (!target) return
  for (const name of exportedSymbols(repository, target, exportCache)) actions.add(`${group}.${name}`)
}

function addInlineMethods(group, obj, addNamespace, actions) {
  for (const sub of obj.properties) {
    if (ts.isSpreadAssignment(sub) && ts.isIdentifier(sub.expression)) {
      addNamespace(group, sub.expression.text)
    } else if (ts.isShorthandPropertyAssignment(sub)) {
      actions.add(`${group}.${sub.name.text}`)
    } else if (ts.isPropertyAssignment(sub)) {
      const method = propKey(sub.name)
      if (method) actions.add(`${group}.${method}`)
    }
  }
}

/** Static AST inspection of `lib/desktop-rpc/registry.ts` (avoids server-only/DB imports). */
export function readRegistryActions(repository) {
  const registryFile = join(repository, 'lib/desktop-rpc/registry.ts')
  const ast = ts.createSourceFile(registryFile, readFileSync(registryFile, 'utf8'), ts.ScriptTarget.Latest, true)
  const namespaceImports = collectNamespaceImports(repository, registryFile, ast)
  const modulesObject = findModulesObject(ast)
  const actions = new Set()
  if (!modulesObject) return actions
  const exportCache = new Map()
  const addNamespace = (group, ident) => addNamespaceExports(repository, namespaceImports, exportCache, actions, group, ident)
  for (const prop of modulesObject.properties) {
    const entry = modulePropertyEntry(prop)
    if (!entry?.value) continue
    if (ts.isIdentifier(entry.value)) addNamespace(entry.group, entry.value.text)
    else if (ts.isObjectLiteralExpression(entry.value)) addInlineMethods(entry.group, entry.value, addNamespace, actions)
  }
  return actions
}

export async function loadDesktopRpcContract(repository) {
  const { desktopActionSchemas } = await tsImport(join(repository, 'lib/desktop-rpc/schemas.ts'), import.meta.url)
  return { schemas: desktopActionSchemas, registryActions: readRegistryActions(repository) }
}

function isOptionalSchema(schema) {
  const def = schema?._zod?.def
  if (!def) return false
  if (def.type === 'optional' || def.type === 'default' || def.type === 'prefault' || def.type === 'catch') return true
  if (def.type === 'pipe') return isOptionalSchema(def.in)
  if (def.type === 'readonly') return isOptionalSchema(def.innerType)
  if (def.type === 'union') return def.options.some(isOptionalSchema)
  return false
}

/** Accepted argument-count ranges `[{ min, max }]` for a Zod v4 RPC tuple/union schema. */
function acceptedArities(schema) {
  const def = schema?._zod?.def
  if (!def) return []
  if (def.type === 'pipe') return acceptedArities(def.in)
  if (def.type === 'readonly') return acceptedArities(def.innerType)
  if (def.type === 'union') return def.options.flatMap(acceptedArities)
  if (def.type === 'tuple') {
    const items = def.items ?? []
    let min = items.length
    while (min > 0 && isOptionalSchema(items[min - 1])) min--
    return [{ min, max: def.rest ? Infinity : items.length }]
  }
  return []
}

function acceptsArity(schema, count) {
  return acceptedArities(schema).some(({ min, max }) => count >= min && count <= max)
}

function formatRange({ min, max }) {
  if (min === max) return String(min)
  if (max === Infinity) return `${min}+`
  return `${min}..${max}`
}

function formatArities(ranges) {
  return ranges.map(formatRange).join(' | ')
}

function bindingBindsName(binding, name) {
  if (!binding) return false
  if (ts.isIdentifier(binding)) return binding.text === name
  if (ts.isObjectBindingPattern(binding)) return binding.elements.some(el => bindingBindsName(el.name, name))
  if (ts.isArrayBindingPattern(binding)) {
    return binding.elements.some(el => ts.isBindingElement(el) && bindingBindsName(el.name, name))
  }
  return false
}

function importBindsName(stmt, name) {
  const clause = stmt.importClause
  if (!clause || clause.isTypeOnly) return false
  if (clause.name?.text === name) return true
  const bindings = clause.namedBindings
  if (!bindings) return false
  if (ts.isNamespaceImport(bindings)) return bindings.name.text === name
  return bindings.elements.some(el => !el.isTypeOnly && el.name.text === name)
}

function isStatementScope(node) {
  return ts.isBlock(node) || ts.isSourceFile(node) || ts.isCaseClause(node) || ts.isDefaultClause(node)
}

function lookupInStatementList(statements, name, atPos) {
  let matched = null
  for (const stmt of statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === name) return { shadowed: true, initializer: null }
    if (ts.isClassDeclaration(stmt) && stmt.name?.text === name) return { shadowed: true, initializer: null }
    if (ts.isImportDeclaration(stmt) && importBindsName(stmt, name)) return { shadowed: true, initializer: null }
    if (!ts.isVariableStatement(stmt)) continue
    const isConst = Boolean(stmt.declarationList.flags & ts.NodeFlags.Const)
    for (const decl of stmt.declarationList.declarations) {
      if (!bindingBindsName(decl.name, name)) continue
      if (isConst && ts.isIdentifier(decl.name) && decl.initializer && decl.pos < atPos) {
        matched = decl.initializer
      } else {
        return { shadowed: true, initializer: null }
      }
    }
  }
  return matched ? { shadowed: false, initializer: matched } : null
}

function scopeShadowsName(scope, name) {
  if (ts.isFunctionLike(scope)) {
    return scope.parameters.some(param => bindingBindsName(param.name, name))
  }
  if (ts.isCatchClause(scope)) {
    return bindingBindsName(scope.variableDeclaration?.name, name)
  }
  if (ts.isForStatement(scope) || ts.isForOfStatement(scope) || ts.isForInStatement(scope)) {
    if (scope.initializer && ts.isVariableDeclarationList(scope.initializer)) {
      return scope.initializer.declarations.some(decl => bindingBindsName(decl.name, name))
    }
  }
  return false
}

/** Resolve a `const` identifier strictly within enclosing lexical scopes, stopping on any shadowing binding. */
function resolveConst(name, atNode) {
  for (let scope = atNode.parent; scope; scope = scope.parent) {
    if (scopeShadowsName(scope, name)) return null
    if (!isStatementScope(scope)) continue
    const hit = lookupInStatementList(scope.statements, name, atNode.pos)
    if (!hit) continue
    return hit.shadowed ? null : hit.initializer
  }
  return null
}

function resolveActionNames(node, seen = new Set()) {
  const current = unwrap(node)
  if (!current) return null
  if (ts.isStringLiteralLike(current)) return [current.text]
  if (ts.isConditionalExpression(current)) {
    const left = resolveActionNames(current.whenTrue, new Set(seen))
    const right = resolveActionNames(current.whenFalse, new Set(seen))
    return left && right ? [...left, ...right] : null
  }
  if (ts.isIdentifier(current) && !seen.has(current.text)) {
    const init = resolveConst(current.text, current)
    if (init) return resolveActionNames(init, new Set(seen).add(current.text))
  }
  return null
}

function resolveArrayNodes(node, seen = new Set()) {
  const current = unwrap(node)
  if (!current) return []
  if (ts.isArrayLiteralExpression(current)) return [current]
  if (ts.isConditionalExpression(current)) {
    return [
      ...resolveArrayNodes(current.whenTrue, new Set(seen)),
      ...resolveArrayNodes(current.whenFalse, new Set(seen)),
    ]
  }
  if (ts.isIdentifier(current) && !seen.has(current.text)) {
    const init = resolveConst(current.text, current)
    if (init) return resolveArrayNodes(init, new Set(seen).add(current.text))
  }
  return []
}

function resolveTupleArities(node) {
  const arrays = resolveArrayNodes(node)
  if (!arrays.length) return null
  const arities = []
  for (const array of arrays) {
    if (!array.elements.some(el => ts.isSpreadElement(el))) arities.push(array.elements.length)
  }
  return arities.length ? arities : null
}

function transportRpcBindings(mod) {
  const direct = new Set()
  const namespaces = new Set()
  for (const stmt of mod.ast.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier) || !stmt.importClause?.namedBindings) continue
    const target = mod.imports?.get(stmt.moduleSpecifier.text) ?? stmt.moduleSpecifier.text
    if (!/(?:^|\/)transport(?:\.ts)?$/.test(target)) continue
    const bindings = stmt.importClause.namedBindings
    if (ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text)
    else if (ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        const exported = el.propertyName?.text ?? el.name.text
        if (RPC_HELPERS.has(exported)) direct.add(el.name.text)
      }
    }
  }
  return { direct, namespaces }
}

function isRpcInvocation(node, bindings) {
  if (!ts.isCallExpression(node)) return false
  if (ts.isIdentifier(node.expression)) return bindings.direct.has(node.expression.text)
  if (ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression)) {
    return bindings.namespaces.has(node.expression.expression.text) && RPC_HELPERS.has(node.expression.name.text)
  }
  return false
}

function readBatchEntryFields(obj) {
  let actionExpr = null
  let nestedArgsExpr = null
  for (const prop of obj.properties) {
    if (ts.isShorthandPropertyAssignment(prop)) {
      if (prop.name.text === 'action') actionExpr = prop.name
      else if (prop.name.text === 'args') nestedArgsExpr = prop.name
    } else if (ts.isPropertyAssignment(prop)) {
      const key = propKey(prop.name)
      if (key === 'action') actionExpr = prop.initializer
      else if (key === 'args') nestedArgsExpr = prop.initializer
    }
  }
  return { actionExpr, nestedArgsExpr }
}

function extractReadBatchEntries(argsArg, mod, calls) {
  for (const outer of resolveArrayNodes(argsArg)) {
    if (outer.elements.length !== 1 || ts.isSpreadElement(outer.elements[0])) continue
    for (const batch of resolveArrayNodes(outer.elements[0])) {
      for (const entry of batch.elements) {
        const obj = unwrap(entry)
        if (!obj || !ts.isObjectLiteralExpression(obj)) continue
        const { actionExpr, nestedArgsExpr } = readBatchEntryFields(obj)
        if (!actionExpr) continue
        const line = mod.ast.getLineAndCharacterOfPosition(obj.getStart(mod.ast)).line + 1
        const actions = resolveActionNames(actionExpr)
        const arities = nestedArgsExpr ? resolveTupleArities(nestedArgsExpr) : null
        calls.push({ file: mod.name, line, actions, arities })
      }
    }
  }
}

/** Extract every UI RPC call site (action name(s) + static tuple arities) from parsed renderer modules. */
export function scanRendererRpcCalls(graph) {
  const calls = []
  for (const mod of graph.values()) {
    if (mod.name.endsWith('packages/client/src/transport.ts')) continue
    const bindings = transportRpcBindings(mod)
    if (!bindings.direct.size && !bindings.namespaces.size) continue
    const visit = node => {
      if (isRpcInvocation(node, bindings)) {
        const [, actionArg, argsArg] = node.arguments
        const line = mod.ast.getLineAndCharacterOfPosition(node.getStart(mod.ast)).line + 1
        const actions = resolveActionNames(actionArg)
        const arities = resolveTupleArities(argsArg)
        calls.push({ file: mod.name, line, actions, arities })
        if (actions?.includes('desktop.readBatch') && argsArg) {
          extractReadBatchEntries(argsArg, mod, calls)
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(mod.ast)
  }
  return calls
}

/** Validate extracted UI RPC calls against `desktopActionSchemas` and `lib/desktop-rpc/registry.ts`. */
export function unmatchedRpcCalls(calls, { schemas, registryActions }) {
  const failures = []
  for (const call of calls) {
    const where = `${call.file}:${call.line}`
    if (!call.actions?.length) {
      failures.push(`${where}: RPC action name could not be resolved statically`)
      continue
    }
    for (const action of call.actions) {
      const schema = Object.hasOwn(schemas, action) ? schemas[action] : null
      if (!schema) {
        failures.push(`${where}: unknown RPC action '${action}' (missing from lib/desktop-rpc/schemas.ts)`)
        continue
      }
      if (!registryActions.has(action)) {
        failures.push(`${where}: unregistered RPC action '${action}' (missing handler in lib/desktop-rpc/registry.ts)`)
        continue
      }
      if (!call.arities) continue
      const ranges = acceptedArities(schema)
      for (const arity of call.arities) {
        if (!acceptsArity(schema, arity)) {
          failures.push(`${where}: RPC action '${action}' called with ${arity} arg(s); schema accepts ${formatArities(ranges)}`)
        }
      }
    }
  }
  return failures
}

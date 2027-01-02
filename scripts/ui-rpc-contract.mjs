// AST-based cross-repo RPC action & argument-arity verification between the
// official UI checkout (.hosted-ui) and Mikka's Desktop RPC contract
// (lib/desktop-rpc/schemas.ts + lib/desktop-rpc/registry.ts).
import { existsSync, readFileSync } from 'node:fs'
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
    if (existsSync(base + ext)) return base + ext
  }
  return null
}

function exportedSymbols(repository, filePath, cache = new Map()) {
  if (cache.has(filePath)) return cache.get(filePath)
  const names = new Set()
  cache.set(filePath, names)
  const source = readFileSync(filePath, 'utf8')
  const ast = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true)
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

/** Static AST inspection of `lib/desktop-rpc/registry.ts` (avoids server-only/DB imports). */
function readRegistryActions(repository) {
  const registryFile = join(repository, 'lib/desktop-rpc/registry.ts')
  const ast = ts.createSourceFile(registryFile, readFileSync(registryFile, 'utf8'), ts.ScriptTarget.Latest, true)
  const namespaceImports = new Map()
  for (const stmt of ast.statements) {
    if (
      ts.isImportDeclaration(stmt) &&
      stmt.importClause?.namedBindings &&
      ts.isNamespaceImport(stmt.importClause.namedBindings) &&
      ts.isStringLiteral(stmt.moduleSpecifier)
    ) {
      const target = resolveTsFile(repository, registryFile, stmt.moduleSpecifier.text)
      if (target) namespaceImports.set(stmt.importClause.namedBindings.name.text, target)
    }
  }
  const exportCache = new Map()
  const actions = new Set()
  const addNamespace = (group, ident) => {
    const target = namespaceImports.get(ident)
    if (!target) return
    for (const name of exportedSymbols(repository, target, exportCache)) actions.add(`${group}.${name}`)
  }
  const visit = node => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'modules' && node.initializer) {
      const init = unwrap(node.initializer)
      if (init && ts.isObjectLiteralExpression(init)) {
        for (const prop of init.properties) {
          const group = ts.isShorthandPropertyAssignment(prop)
            ? prop.name.text
            : ts.isPropertyAssignment(prop)
              ? propKey(prop.name)
              : null
          const value = ts.isShorthandPropertyAssignment(prop)
            ? prop.name
            : ts.isPropertyAssignment(prop)
              ? unwrap(prop.initializer)
              : null
          if (!group || !value) continue
          if (ts.isIdentifier(value)) addNamespace(group, value.text)
          else if (ts.isObjectLiteralExpression(value)) {
            for (const sub of value.properties) {
              if (ts.isSpreadAssignment(sub) && ts.isIdentifier(sub.expression)) addNamespace(group, sub.expression.text)
              else if (ts.isShorthandPropertyAssignment(sub)) actions.add(`${group}.${sub.name.text}`)
              else if (ts.isPropertyAssignment(sub)) {
                const method = propKey(sub.name)
                if (method) actions.add(`${group}.${method}`)
              }
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(ast)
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
  if (def.type === 'union') return def.options.some(isOptionalSchema)
  return false
}

/** Accepted argument-count ranges `[{ min, max }]` for a Zod v4 RPC tuple/union schema. */
function acceptedArities(schema) {
  const def = schema?._zod?.def
  if (!def) return []
  if (def.type === 'pipe') return acceptedArities(def.in)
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

function formatArities(ranges) {
  return ranges.map(({ min, max }) => (min === max ? String(min) : max === Infinity ? `${min}+` : `${min}..${max}`)).join(' | ')
}

function collectConsts(ast) {
  const decls = new Map()
  const visit = node => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      ts.isVariableDeclarationList(node.parent) &&
      node.parent.flags & ts.NodeFlags.Const
    ) {
      const list = decls.get(node.name.text) ?? []
      list.push(node)
      decls.set(node.name.text, list)
    }
    ts.forEachChild(node, visit)
  }
  visit(ast)
  return decls
}

function resolveConst(name, atNode, decls) {
  const candidates = decls.get(name)
  if (!candidates?.length) return null
  for (let scope = atNode.parent; scope; scope = scope.parent) {
    const scoped = candidates.filter(decl => decl.parent?.parent?.parent === scope && decl.pos < atNode.pos)
    if (scoped.length) return scoped.at(-1).initializer
  }
  return candidates.filter(decl => decl.pos < atNode.pos).at(-1)?.initializer ?? null
}

function resolveActionNames(node, decls, seen = new Set()) {
  const current = unwrap(node)
  if (!current) return null
  if (ts.isStringLiteralLike(current)) return [current.text]
  if (ts.isConditionalExpression(current)) {
    const left = resolveActionNames(current.whenTrue, decls, new Set(seen))
    const right = resolveActionNames(current.whenFalse, decls, new Set(seen))
    return left && right ? [...left, ...right] : null
  }
  if (ts.isIdentifier(current) && !seen.has(current.text)) {
    const init = resolveConst(current.text, current, decls)
    if (init) return resolveActionNames(init, decls, new Set(seen).add(current.text))
  }
  return null
}

function resolveArrayNodes(node, decls, seen = new Set()) {
  const current = unwrap(node)
  if (!current) return []
  if (ts.isArrayLiteralExpression(current)) return [current]
  if (ts.isConditionalExpression(current)) {
    return [
      ...resolveArrayNodes(current.whenTrue, decls, new Set(seen)),
      ...resolveArrayNodes(current.whenFalse, decls, new Set(seen)),
    ]
  }
  if (ts.isIdentifier(current) && !seen.has(current.text)) {
    const init = resolveConst(current.text, current, decls)
    if (init) return resolveArrayNodes(init, decls, new Set(seen).add(current.text))
  }
  return []
}

function resolveTupleArities(node, decls) {
  const arrays = resolveArrayNodes(node, decls)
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

function extractReadBatchEntries(argsArg, decls, mod, calls) {
  for (const outer of resolveArrayNodes(argsArg, decls)) {
    if (outer.elements.length !== 1 || ts.isSpreadElement(outer.elements[0])) continue
    for (const batch of resolveArrayNodes(outer.elements[0], decls)) {
      for (const entry of batch.elements) {
        const obj = unwrap(entry)
        if (!obj || !ts.isObjectLiteralExpression(obj)) continue
        let actionExpr = null
        let nestedArgsExpr = null
        for (const prop of obj.properties) {
          if (!ts.isPropertyAssignment(prop)) continue
          const key = propKey(prop.name)
          if (key === 'action') actionExpr = prop.initializer
          else if (key === 'args') nestedArgsExpr = prop.initializer
        }
        if (!actionExpr) continue
        const line = mod.ast.getLineAndCharacterOfPosition(obj.getStart(mod.ast)).line + 1
        const actions = resolveActionNames(actionExpr, decls)
        const arities = nestedArgsExpr ? resolveTupleArities(nestedArgsExpr, decls) : null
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
    const decls = collectConsts(mod.ast)
    const visit = node => {
      if (isRpcInvocation(node, bindings)) {
        const [, actionArg, argsArg] = node.arguments
        const line = mod.ast.getLineAndCharacterOfPosition(node.getStart(mod.ast)).line + 1
        const actions = resolveActionNames(actionArg, decls)
        const arities = resolveTupleArities(argsArg, decls)
        calls.push({ file: mod.name, line, actions, arities })
        if (actions?.includes('desktop.readBatch') && argsArg) {
          extractReadBatchEntries(argsArg, decls, mod, calls)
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

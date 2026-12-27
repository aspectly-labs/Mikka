// Shared TypeScript AST import/require scanner used by architecture ownership
// gates and CI dependency selection. It deliberately treats createRequire
// factories as require visibility, never as a bypass.
import { posix } from 'node:path'
import ts from 'typescript'

const scriptKind = file => file.endsWith('.tsx') ? ts.ScriptKind.TSX : file.endsWith('.jsx') ? ts.ScriptKind.JSX : file.endsWith('.js') || file.endsWith('.mjs') || file.endsWith('.cjs') ? ts.ScriptKind.JS : ts.ScriptKind.TS

export function requireBaseDirectory(baseFile) {
  if (!baseFile) return null
  if (!baseFile.endsWith('/')) return posix.dirname(baseFile)
  return posix.normalize(baseFile.replace(/\/+$/, '') || '/')
}

export function importSpecifierScan(file, source) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKind(file))
  const found = []
  const computed = []
  // A require factory can be rooted outside this file's package (for example in
  // node_modules). `null` therefore means a real require call whose relative
  // resolution base is unknown, not proof of a missing in-repo file.
  const requireAliases = new Map([['require', file]])
  const createRequireExpression = expression => {
    const text = expression.getText(tree)
    return text === 'createRequire' || text.endsWith('.createRequire')
  }
  const createRequireBase = call => {
    const first = call.arguments[0]
    if (!first) return null
    if (first.getText(tree) === 'import.meta.url') return file
    if (ts.isNewExpression(first) && first.expression.getText(tree) === 'URL'
        && first.arguments?.length === 2 && ts.isStringLiteralLike(first.arguments[0])
        && first.arguments[1].getText(tree) === 'import.meta.url') {
      const literal = first.arguments[0].text
      if (posix.isAbsolute(literal) || /^[a-z][a-z0-9+.-]*:/i.test(literal)) return null
      const resolved = posix.normalize(posix.join(posix.dirname(file), literal))
      const directory = literal === '.' || literal === './' || literal.endsWith('/') || literal.endsWith('/.') || literal.endsWith('/./')
      return directory ? `${resolved.replace(/\/+$/, '')}/` : resolved
    }
    return null
  }
  const position = node => ({
    line: source.slice(0, node.getStart(tree)).split('\n').length,
    column: node.getStart(tree) - source.lastIndexOf('\n', node.getStart(tree)),
  })
  const add = (node, spec, kind, typeOnly = false, baseFile = undefined) => found.push({ spec, kind, typeOnly, ...(baseFile === undefined ? {} : { baseFile }), ...position(node) })
  function collectRequireAliases(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer
        && ts.isCallExpression(node.initializer) && createRequireExpression(node.initializer.expression)) {
      requireAliases.set(node.name.text, createRequireBase(node.initializer))
    }
    ts.forEachChild(node, collectRequireAliases)
  }
  function visit(node) {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      add(node.moduleSpecifier, node.moduleSpecifier.text, ts.isImportDeclaration(node) ? 'import' : 'export', ts.isImportDeclaration(node) ? !!node.importClause?.isTypeOnly : !!node.isTypeOnly)
    }
    if (ts.isCallExpression(node)) {
      const dynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword
      const aliasRequire = ts.isIdentifier(node.expression) && requireAliases.has(node.expression.text)
      const directRequireFactory = ts.isCallExpression(node.expression) && createRequireExpression(node.expression.expression)
      if (dynamicImport || aliasRequire || directRequireFactory) {
        const kind = dynamicImport ? 'dynamic-import' : 'require'
        const baseFile = dynamicImport ? undefined : aliasRequire ? requireAliases.get(node.expression.text) ?? null : createRequireBase(node.expression)
        if (node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) add(node.arguments[0], node.arguments[0].text, kind, false, baseFile)
        else computed.push({ kind, ...position(node) })
      }
    }
    ts.forEachChild(node, visit)
  }
  collectRequireAliases(tree)
  visit(tree)
  return { specifiers: found, computed }
}

export function importSpecifiers(file, source) {
  return importSpecifierScan(file, source).specifiers
}

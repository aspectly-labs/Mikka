import { existsSync, readFileSync } from 'node:fs'
import { posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

export const PURE_BUILD_SCRIPTS = ['build:app', 'build:server', 'build:installation']
export const SIDE_EFFECT_TOKENS = ['scripts/migrate.mjs', 'db:migrate', 'drizzle-kit migrate']
export const SOURCE_SIDE_EFFECT_TOKENS = [...SIDE_EFFECT_TOKENS, 'migrate.mjs']
export const BUILD_ENTRYPOINTS = [
  'scripts/build-application.mjs',
  'scripts/build-installation.mjs',
  'scripts/build-subscription-worker.mjs',
  'scripts/build-eve.mjs',
  'apps/frontend/scripts/build.mjs',
  'apps/api/scripts/build.mjs',
  'apps/api/scripts/generate-routes.mjs',
  'apps/api/nitro.config.ts',
  'scripts/package-eve.mjs',
]

function normalize(path) {
  return posix.normalize(path).replace(/^\.\//, '')
}

function importSpecifiers(file, source) {
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const specifiers = []
  let computed = false
  function visit(node) {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) specifiers.push(node.moduleSpecifier.text)
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText(ast) === 'require')) {
      if (node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) specifiers.push(node.arguments[0].text)
      else computed = true
    }
    ts.forEachChild(node, visit)
  }
  visit(ast)
  return { specifiers, computed }
}

function resolveLocalImport(file, spec, sources) {
  if (!spec.startsWith('.')) return null
  const base = normalize(posix.join(posix.dirname(file), spec))
  for (const candidate of [base, `${base}.mjs`, `${base}.js`, `${base}.ts`, `${base}.tsx`, `${base}/index.mjs`, `${base}/index.js`, `${base}/index.ts`]) {
    if (Object.hasOwn(sources, candidate)) return candidate
  }
  return normalize(base)
}

export function buildClosure(entrypoints, sources) {
  const closure = new Map()
  const unresolved = []
  const computed = []
  const visit = file => {
    if (closure.has(file)) return
    const source = sources[file]
    if (source == null) { unresolved.push(file); return }
    closure.set(file, source)
    const imports = importSpecifiers(file, source)
    if (imports.computed) computed.push(file)
    for (const spec of imports.specifiers) {
      const resolved = resolveLocalImport(file, spec, sources)
      if (resolved) visit(resolved)
    }
  }
  for (const entry of entrypoints) visit(entry)
  return { closure, unresolved, computed }
}

export function buildBoundaryViolations(packageJson, buildSources) {
  const scripts = packageJson.scripts ?? {}
  const violations = []
  if (!scripts.build?.includes('scripts/migrate.mjs')) violations.push('build must explicitly compose the migration side effect')
  for (const key of PURE_BUILD_SCRIPTS) {
    const command = scripts[key] ?? ''
    if (!command) violations.push(`${key} is missing`)
    const migrationAliases = Object.entries(scripts).filter(([, value]) => typeof value === 'string' && value.includes('scripts/migrate.mjs')).map(([name]) => name)
    const forbidden = [...SIDE_EFFECT_TOKENS, ...migrationAliases.flatMap(name => [`pnpm ${name}`, `pnpm run ${name}`])]
    for (const token of forbidden) if (command.includes(token)) violations.push(`${key} must not invoke ${token}`)
  }
  if ((scripts['build:app'] ?? '') !== 'node scripts/build-application.mjs') violations.push('build:app must be the direct pure application build entrypoint')
  if ((scripts['build:server'] ?? '') !== 'node scripts/build-application.mjs') violations.push('build:server must share the pure application build entrypoint')
  const { closure, unresolved } = buildClosure(BUILD_ENTRYPOINTS, buildSources)
  for (const file of unresolved) violations.push(`${file} is an unresolved relative import in the pure build closure`)
  for (const [path, source] of closure) {
    for (const token of SOURCE_SIDE_EFFECT_TOKENS) if (source.includes(token)) violations.push(`${path} must not invoke ${token}`)
    if (/process\.env\.[A-Z0-9_]*DATABASE_URL|DATABASE_URL\s*=\s*process\.env|(?:envValue|envTrimmed|readEnv)\(\s*['"][A-Z0-9_]*DATABASE_URL['"]/.test(source)) violations.push(`${path} must not require a database connection`)
  }
  return violations
}

function repoFile(path) {
  return fileURLToPath(new URL(`../${path}`, import.meta.url))
}

export function readBuildSources() {
  const sources = {}
  const read = file => {
    if (Object.hasOwn(sources, file)) return
    const disk = repoFile(file)
    if (!existsSync(disk)) return
    sources[file] = readFileSync(disk, 'utf8')
    for (const spec of importSpecifiers(file, sources[file]).specifiers) {
      const base = spec.startsWith('.') ? normalize(posix.join(posix.dirname(file), spec)) : null
      if (!base) continue
      for (const candidate of [base, `${base}.mjs`, `${base}.js`, `${base}.ts`, `${base}.tsx`, `${base}/index.mjs`, `${base}/index.js`, `${base}/index.ts`]) {
        if (existsSync(repoFile(candidate))) { read(candidate); break }
      }
    }
  }
  for (const path of BUILD_ENTRYPOINTS) read(path)
  return sources
}

export function checkBuildBoundaries() {
  const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  return buildBoundaryViolations(packageJson, readBuildSources())
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const violations = checkBuildBoundaries()
  if (violations.length) {
    console.error(violations.map(v => `- ${v}`).join('\n'))
    process.exit(1)
  }
  console.log('build task boundaries OK')
}

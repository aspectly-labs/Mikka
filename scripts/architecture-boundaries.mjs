// Architecture boundary gate for the modular monolith and its workspace packages.
// Uses TypeScript AST imports plus package.json exports; string matching alone is
// deliberately not enough for aliases, re-exports, dynamic imports and require().
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { posix, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { importSpecifiers, requireBaseDirectory } from './import-specifiers.mjs'

export const ARCHITECTURE_BASELINE_PATH = 'scripts/architecture-boundary-baseline.json'
export const architectureBoundaryMessage = 'Cross-package source must flow through the owning package manifest exports and declared dependencies. Do not bypass a package public interface with relative paths or aliases; extract a shared contract or use the exported API instead.'

const CODE = /\.(?:[cm]?[jt]sx?)$/
const GENERATED_OR_FIXTURE = /(?:^|\/)(?:node_modules|\.next|dist|out|build|coverage)(?:\/|$)|(?:^|\/)scripts\/(?:ci|e2b)\/fixtures\/|(?:^|\/)packages\/daemon\/test\/fixtures\//
const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']
const ROOT_IMPLEMENTATION = /^(?:app|apps|lib|scripts|tests)\//

function ownershipZone(root, targetPath = null, deploymentEntrypoints = new Set()) {
  if (targetPath && deploymentEntrypoints.has(targetPath)) return 'deployment-unit'
  if (!root || root === '<root>') return 'application-core'
  if (root.startsWith('packages/')) return 'shared-package'
  if (root.startsWith('apps/')) return 'application-unit'
  if (/^(?:cloudflare|services)\//.test(root)) return 'deployment-unit'
  return 'application-core'
}

export function gitFiles(root = process.cwd(), patterns = []) {
  return execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', ...patterns], {
    cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  }).split('\0').filter(Boolean).sort()
}

export function discoverPackages(root = process.cwd()) {
  const manifested = gitFiles(root, ['**/package.json'])
    .filter(file => file !== 'package.json' && !GENERATED_OR_FIXTURE.test(file))
    .map(file => {
      const manifest = JSON.parse(readFileSync(resolve(root, file), 'utf8'))
      return { name: manifest.name ?? posix.dirname(file), manifest, manifestPath: file, root: posix.dirname(file) }
    })
    .filter(pkg => pkg.name)
  const workerFiles = gitFiles(root, ['cloudflare/*/wrangler.jsonc', 'cloudflare/web/*.mjs'])
  const syntheticRoots = [...new Set(workerFiles.map(file => posix.dirname(file)))]
  for (const workerRoot of syntheticRoots) {
    if (ownerFor(workerRoot, manifested) || manifested.some(pkg => pkg.root === workerRoot)) continue
    manifested.push({
      name: workerRoot,
      manifest: { name: workerRoot, private: true },
      manifestPath: null,
      root: workerRoot,
    })
  }
  return manifested.sort((a, b) => b.root.length - a.root.length)
}

export function sourceFiles(root = process.cwd()) {
  return gitFiles(root).filter(file => CODE.test(file) && !GENERATED_OR_FIXTURE.test(file) && existsSync(resolve(root, file)))
}

export function ownerFor(file, packages) {
  return packages.find(pkg => file === pkg.root || file.startsWith(`${pkg.root}/`)) ?? null
}

function stripJsoncComments(text) {
  let result = ''
  let quote = null
  let escaped = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (quote) {
      result += char
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      result += char
      continue
    }
    if (char === '/' && text[index + 1] === '/') {
      while (index < text.length && text[index] !== '\n') index += 1
      if (index < text.length) result += '\n'
      continue
    }
    if (char === '/' && text[index + 1] === '*') {
      index += 2
      while (index < text.length && !(text[index] === '*' && text[index + 1] === '/')) {
        if (text[index] === '\n') result += '\n'
        index += 1
      }
      index += 1
      continue
    }
    result += char
  }
  return result
}

function stripJsoncTrailingCommas(text) {
  let result = ''
  let quote = null
  let escaped = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (quote) {
      result += char
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      result += char
      continue
    }
    if (char === ',') {
      let next = index + 1
      while (/\s/.test(text[next] ?? '')) next += 1
      if (text[next] === '}' || text[next] === ']') continue
    }
    result += char
  }
  return result
}

function parseJsonc(text) {
  return JSON.parse(stripJsoncTrailingCommas(stripJsoncComments(text)))
}

function deploymentEntrypointPaths(root, packages) {
  const paths = new Set()
  for (const pkg of packages) {
    const configPath = posix.join(pkg.root, 'wrangler.jsonc')
    if (!existsSync(resolve(root, configPath))) continue
    const config = parseJsonc(readFileSync(resolve(root, configPath), 'utf8'))
    if (typeof config.main === 'string') paths.add(posix.normalize(posix.join(pkg.root, config.main)))
  }
  return paths
}

export { importSpecifiers }

function exportTarget(value, typeOnly = false) {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(item => exportTarget(item, typeOnly)).find(Boolean) ?? null
  if (value && typeof value === 'object') {
    const keys = typeOnly ? ['types', 'import', 'require', 'default'] : ['import', 'require', 'default']
    for (const key of keys) {
      const resolved = exportTarget(value[key], typeOnly)
      if (resolved) return resolved
    }
  }
  return null
}

function exportEntries(exports) {
  if (typeof exports === 'string') return [['.', exports]]
  if (!exports || typeof exports !== 'object') return []
  return Object.entries(exports)
}

function wildcardMatch(pattern, subpath) {
  if (!pattern.includes('*')) return pattern === subpath
  const [prefix, suffix] = pattern.split('*')
  return subpath.startsWith(prefix) && subpath.endsWith(suffix)
}

function resolveWildcardTarget(target, pattern, subpath) {
  if (!target?.includes('*')) return target
  const [prefix, suffix] = pattern.split('*')
  return target.replaceAll('*', subpath.slice(prefix.length, subpath.length - suffix.length))
}

export function resolvePackageExport(pkg, spec, { typeOnly = false } = {}) {
  const subpath = spec === pkg.name ? '.' : `./${spec.slice(pkg.name.length + 1)}`
  if (!pkg.manifest.exports) {
    if (subpath === '.' && typeof pkg.manifest.main === 'string') {
      return { subpath, target: pkg.manifest.main, targetPath: posix.normalize(posix.join(pkg.root, pkg.manifest.main)) }
    }
    return { subpath, error: 'package has no exports map' }
  }
  for (const [key, value] of exportEntries(pkg.manifest.exports)) {
    if (!wildcardMatch(key, subpath)) continue
    const raw = exportTarget(value, typeOnly)
    if (!raw) return { subpath, error: `export ${key} has no string target` }
    const target = resolveWildcardTarget(raw, key, subpath)
    return { subpath, target, targetPath: posix.normalize(posix.join(pkg.root, target)) }
  }
  return { subpath, error: 'subpath is not declared in package exports' }
}

function exportTargetStrings(value, found = []) {
  if (typeof value === 'string') found.push(value)
  else if (Array.isArray(value)) for (const item of value) exportTargetStrings(item, found)
  else if (value && typeof value === 'object') for (const item of Object.values(value)) exportTargetStrings(item, found)
  return found
}

function manifestLine(root, manifestPath, key) {
  const source = readFileSync(resolve(root, manifestPath), 'utf8')
  const index = source.indexOf(JSON.stringify(key))
  return index < 0 ? 1 : source.slice(0, index).split('\n').length
}

function exportTargetPath(pkg, target) {
  return posix.normalize(posix.join(pkg.root, target.replaceAll('*', '__wildcard__')))
}

/** Package exports are the monorepo's visibility boundary, so every concrete
 * public target must stay inside its owning package and resolve to a real file. */
export function packageExportSurfaceFindings(root, packages) {
  const findings = []
  for (const pkg of packages) {
    if (!pkg.manifestPath || !pkg.manifest.exports) continue
    for (const [key, value] of exportEntries(pkg.manifest.exports)) {
      for (const target of exportTargetStrings(value)) {
        const line = manifestLine(root, pkg.manifestPath, key)
        if (posix.isAbsolute(target)) {
          findings.push({ file: pkg.manifestPath, line, column: 1, package: pkg.name, key, target, reason: 'package export target must be package-relative, not absolute' })
          continue
        }
        if (!target.startsWith('./')) {
          findings.push({ file: pkg.manifestPath, line, column: 1, package: pkg.name, key, target, reason: 'package export target must be a valid relative target starting with ./' })
          continue
        }
        const targetPath = exportTargetPath(pkg, target)
        if (targetPath !== pkg.root && !targetPath.startsWith(`${pkg.root}/`)) {
          findings.push({ file: pkg.manifestPath, line, column: 1, package: pkg.name, key, target, reason: 'package export target escapes the owning package boundary' })
          continue
        }
        if (target.includes('*')) continue
        const exactPath = posix.normalize(posix.join(pkg.root, target))
        let isFile = false
        try { isFile = statSync(resolve(root, exactPath)).isFile() } catch { isFile = false }
        if (!isFile) findings.push({ file: pkg.manifestPath, line, column: 1, package: pkg.name, key, target, reason: `package export target missing or not a file: ${target}` })
      }
    }
  }
  return findings
}

function declaredDependency(pkg, name) {
  return DEPENDENCY_FIELDS.some(field => pkg.manifest[field]?.[name])
}

function entryKey(entry) {
  return [entry.file, entry.importer, entry.target, entry.spec].join('\0')
}

function edgeKey(edge) {
  return [edge.importer, edge.target, edge.file, edge.spec].join('\0')
}

export function analyzeArchitectureBoundaries(root = process.cwd()) {
  const packages = discoverPackages(root)
  const rootManifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
  const rootOwner = { name: rootManifest.name ?? '<root>', manifest: rootManifest, manifestPath: 'package.json', root: '<root>' }
  const byName = new Map(packages.map(pkg => [pkg.name, pkg]))
  if (!byName.has(rootOwner.name)) byName.set(rootOwner.name, rootOwner)
  const packageNames = [...byName.keys()].sort((a, b) => b.length - a.length)
  const deploymentEntrypoints = deploymentEntrypointPaths(root, packages)
  const files = sourceFiles(root)
  const exportSurface = packageExportSurfaceFindings(root, packages)
  const relative = [], missingDependency = [], invalidExport = [], forbiddenDirection = [], serverBoundary = []
  const edges = []

  for (const file of files) {
    const importerPackage = ownerFor(file, packages)
    const importer = importerPackage?.root ?? '<root>'
    const importerManifestOwner = importerPackage ?? rootOwner
    const source = readFileSync(resolve(root, file), 'utf8')
    for (const item of importSpecifiers(file, source)) {
      let targetPackage = null
      let access = null
      let resolvedPath = null
      let exported = null
      if (item.spec.startsWith('.')) {
        if (item.kind === 'require' && item.baseFile === null) continue
        resolvedPath = posix.normalize(posix.join(requireBaseDirectory(item.baseFile ?? file), item.spec))
        targetPackage = ownerFor(resolvedPath, packages)
        access = 'relative'
      } else if (item.spec.startsWith('@/')) {
        resolvedPath = posix.normalize(item.spec.slice(2))
        targetPackage = ownerFor(resolvedPath, packages)
        access = 'alias'
      } else {
        const name = packageNames.find(candidate => item.spec === candidate || item.spec.startsWith(`${candidate}/`))
        if (!name) {
          if (importerPackage?.root === 'apps/frontend' && file.startsWith('apps/frontend/src/') && /^(?:node:)?(?:fs|path|crypto|os|child_process|http|https|net|dns)(?:\/|$)/.test(item.spec)) {
            serverBoundary.push({ file, line: item.line, column: item.column, importer, target: '<node-builtin>', spec: item.spec, reason: 'browser application source must not import Node server builtins' })
          }
          continue
        }
        targetPackage = byName.get(name)
        access = 'package'
        if (targetPackage !== importerPackage && !declaredDependency(importerManifestOwner, name)) {
          missingDependency.push({ file, line: item.line, column: item.column, importer, target: targetPackage.root, package: name, spec: item.spec })
        }
        exported = resolvePackageExport(targetPackage, item.spec, { typeOnly: item.typeOnly })
        if (exported.error || !existsSync(resolve(root, exported.targetPath ?? ''))) {
          invalidExport.push({ file, line: item.line, column: item.column, importer, target: targetPackage.root, package: name, spec: item.spec, reason: exported.error ?? `export target missing: ${exported.target}` })
        }
      }
      if (access !== 'package' && /^(?:packages|cloudflare|services)\//.test(importerPackage?.root ?? '') && resolvedPath && !targetPackage && ROOT_IMPLEMENTATION.test(resolvedPath) && !resolvedPath.startsWith(`${importerPackage.root}/`)) {
        forbiddenDirection.push({ file, line: item.line, column: item.column, importer, target: '<root>', spec: item.spec, access, reason: 'shared packages and independent deployment units must not reverse-depend on application, script or test implementation outside their package boundary' })
        edges.push({ importer, target: '<root>', file, line: item.line, column: item.column, spec: item.spec, access, kind: item.kind, typeOnly: item.typeOnly })
      }
      if (!targetPackage || targetPackage === importerPackage) continue
      const edge = { importer, target: targetPackage.root, file, line: item.line, column: item.column, spec: item.spec, access, kind: item.kind, typeOnly: item.typeOnly }
      edges.push(edge)
      if (access !== 'package') {
        relative.push({ file, line: item.line, column: item.column, importer, target: targetPackage.root, spec: item.spec, access })
      }
      if ((importerPackage?.root === 'packages/protocol' || importerPackage?.root === 'packages/config') && targetPackage.root !== importerPackage.root) {
        forbiddenDirection.push({ file, line: item.line, column: item.column, importer, target: targetPackage.root, spec: item.spec, access, reason: 'base protocol/config packages must not depend on another package' })
      }
      const importerZone = ownershipZone(importerPackage?.root)
      const targetZone = ownershipZone(targetPackage.root, access === 'package' ? exported?.targetPath : null, deploymentEntrypoints)
      if (importerZone === 'shared-package' && ['application-core', 'application-unit', 'deployment-unit'].includes(targetZone)) {
        forbiddenDirection.push({ file, line: item.line, column: item.column, importer, target: targetPackage.root, spec: item.spec, access, reason: 'shared packages must not depend on application or independent deployment units' })
      }
      if (access === 'package' && importerZone === 'deployment-unit' && ['application-core', 'application-unit', 'deployment-unit'].includes(targetZone)) {
        forbiddenDirection.push({ file, line: item.line, column: item.column, importer, target: targetPackage.root, spec: item.spec, access, reason: 'independent deployment units must not depend on application units or other deployment units through package exports' })
      }
    }
  }

  const cyclicEdges = cyclicPackageEdges(edges)
  return { packages, files, exportSurface, relative, missingDependency, invalidExport, forbiddenDirection, serverBoundary, cyclicEdges, edges }
}

function cyclicPackageEdges(edges) {
  const names = [...new Set(edges.flatMap(edge => [edge.importer, edge.target]))].filter(name => name !== '<root>')
  const outgoing = new Map(names.map(name => [name, new Set()]))
  for (const edge of edges) if (edge.importer !== '<root>' && edge.target !== '<root>') outgoing.get(edge.importer)?.add(edge.target)
  const index = new Map(), low = new Map(), stack = [], onStack = new Set(), components = []
  let next = 0
  function strongconnect(node) {
    index.set(node, next); low.set(node, next); next += 1
    stack.push(node); onStack.add(node)
    for (const target of outgoing.get(node) ?? []) {
      if (!index.has(target)) {
        strongconnect(target)
        low.set(node, Math.min(low.get(node), low.get(target)))
      } else if (onStack.has(target)) low.set(node, Math.min(low.get(node), index.get(target)))
    }
    if (low.get(node) === index.get(node)) {
      const component = []
      for (;;) {
        const item = stack.pop(); onStack.delete(item); component.push(item)
        if (item === node) break
      }
      if (component.length > 1) components.push(new Set(component))
    }
  }
  for (const name of names) if (!index.has(name)) strongconnect(name)
  const cyclic = []
  for (const edge of edges) {
    if (edge.importer === '<root>' || edge.target === '<root>') continue
    if (components.some(component => component.has(edge.importer) && component.has(edge.target))) cyclic.push(edge)
  }
  return cyclic
}

export function loadArchitectureBaseline(root = process.cwd()) {
  const file = resolve(root, ARCHITECTURE_BASELINE_PATH)
  if (!existsSync(file)) return { version: 1, relativePackageBoundary: [], forbiddenDependencyDirection: [], cyclicPackageEdges: [] }
  const parsed = JSON.parse(readFileSync(file, 'utf8'))
  return { relativePackageBoundary: [], forbiddenDependencyDirection: [], cyclicPackageEdges: [], ...parsed }
}

function gitOk(root, args) {
  try {
    execFileSync('git', args, { cwd: root, stdio: 'ignore' })
    return true
  } catch { return false }
}

export function loadTargetArchitectureBaseline(root = process.cwd(), refs = targetBaselineRefs()) {
  for (const ref of refs) {
    if (!gitOk(root, ['rev-parse', '--verify', '--quiet', ref])) continue
    try {
      const text = execFileSync('git', ['show', `${ref}:${ARCHITECTURE_BASELINE_PATH}`], { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] })
      const parsed = JSON.parse(text)
      return { relativePackageBoundary: [], forbiddenDependencyDirection: [], cyclicPackageEdges: [], ...parsed }
    } catch {
      return null
    }
  }
  return undefined
}

function targetBaselineRefs(env = process.env) {
  const refs = []
  if (env.ARCHITECTURE_BASELINE_REF) refs.push(env.ARCHITECTURE_BASELINE_REF)
  if (env.GITHUB_BASE_REF) refs.push(`origin/${env.GITHUB_BASE_REF}`)
  refs.push('origin/main')
  return [...new Set(refs)]
}

function baselineGrowth(baseline, targetBaseline) {
  if (targetBaseline === null || targetBaseline === undefined) return []
  const growth = []
  const sections = [
    ['relativePackageBoundary', entryKey, 'relative package boundary'],
    ['forbiddenDependencyDirection', entryKey, 'forbidden dependency direction'],
    ['cyclicPackageEdges', edgeKey, 'package cycle'],
  ]
  for (const [section, keyOf, label] of sections) {
    const allowed = baselineMap(targetBaseline[section], keyOf)
    const actual = baselineMap(baseline[section], keyOf)
    for (const [key, count] of actual) {
      if (count > (allowed.get(key) ?? 0)) growth.push(`${label} ledger entries may only shrink relative to the target branch; remove the added or expanded entry instead of baselining new debt`)
    }
  }
  return growth
}

function baselineMap(entries, keyOf = entryKey) {
  const map = new Map()
  for (const entry of entries ?? []) {
    const key = keyOf(entry)
    map.set(key, (map.get(key) ?? 0) + (entry.count ?? 1))
  }
  return map
}

export function auditArchitectureBoundaries(root = process.cwd(), baseline = loadArchitectureBaseline(root), { targetBaseline = loadTargetArchitectureBaseline(root) } = {}) {
  const analysis = analyzeArchitectureBoundaries(root)
  const findings = []
  for (const message of baselineGrowth(baseline, targetBaseline)) findings.push({ file: ARCHITECTURE_BASELINE_PATH, line: 1, column: 1, rule: 'architecture/baseline-growth', message })
  for (const item of analysis.exportSurface) {
    const rule = item.reason.includes('valid relative')
      ? 'architecture/export-target-invalid'
      : item.reason.includes('escapes') || item.reason.includes('absolute')
        ? 'architecture/export-target-escapes-package'
        : 'architecture/export-target-missing'
    findings.push({ ...item, rule, message: `${item.package} export ${item.key}: ${item.reason}` })
  }
  for (const item of analysis.missingDependency) findings.push({ ...item, rule: 'architecture/missing-workspace-dependency', message: `${item.importer} imports ${item.package} without declaring it in ${item.importer === '<root>' ? 'package.json' : `${item.importer}/package.json`}.` })
  for (const item of analysis.invalidExport) findings.push({ ...item, rule: 'architecture/undeclared-package-export', message: `${item.spec} does not resolve through the owning package exports (${item.reason}).` })
  for (const item of analysis.serverBoundary) findings.push({ ...item, rule: 'architecture/server-code-in-browser-package', message: item.reason })

  const allowedDirection = baselineMap(baseline.forbiddenDependencyDirection)
  const actualDirection = baselineMap(analysis.forbiddenDirection)
  for (const [key, count] of actualDirection) {
    if (count > (allowedDirection.get(key) ?? 0)) {
      const item = analysis.forbiddenDirection.find(candidate => entryKey(candidate) === key)
      findings.push({ ...item, rule: 'architecture/forbidden-dependency-direction', message: item.reason })
    }
  }

  const allowedRelative = baselineMap(baseline.relativePackageBoundary)
  const actualRelative = baselineMap(analysis.relative)
  for (const [key, count] of actualRelative) {
    const allowed = allowedRelative.get(key) ?? 0
    if (count > allowed) {
      const item = analysis.relative.find(candidate => entryKey(candidate) === key)
      findings.push({ ...item, rule: 'architecture/relative-package-boundary', message: architectureBoundaryMessage })
    }
  }
  const stale = []
  for (const [key, count] of allowedDirection) {
    const actual = actualDirection.get(key) ?? 0
    if (actual < count) {
      const entry = baseline.forbiddenDependencyDirection.find(candidate => entryKey(candidate) === key)
      stale.push(`stale forbidden-direction baseline entry; shrink the ledger after removing reverse dependency debt: ${entry.file} -> ${entry.spec}`)
    }
  }
  for (const [key, count] of allowedRelative) {
    const actual = actualRelative.get(key) ?? 0
    if (actual < count) {
      const entry = baseline.relativePackageBoundary.find(candidate => entryKey(candidate) === key)
      stale.push(`stale relative-package boundary baseline entry; shrink the ledger after removing debt: ${entry.file} -> ${entry.spec}`)
    }
  }

  const cyclicKeys = new Set(analysis.cyclicEdges.map(edgeKey))
  const allowedCycleKeys = new Set((baseline.cyclicPackageEdges ?? []).map(edgeKey))
  for (const edge of analysis.cyclicEdges) {
    if (!allowedCycleKeys.has(edgeKey(edge))) findings.push({ ...edge, line: 1, column: 1, rule: 'architecture/package-cycle', message: `Package dependency cycle ${edge.importer} ↔ ${edge.target}; remove the edge or move the shared contract downward.` })
  }
  for (const key of allowedCycleKeys) {
    if (!cyclicKeys.has(key)) {
      const edge = baseline.cyclicPackageEdges.find(candidate => edgeKey(candidate) === key)
      stale.push(`stale package-cycle baseline edge; shrink the ledger after breaking the cycle: ${edge.importer} -> ${edge.target}`)
    }
  }
  return { analysis, findings, stale }
}

function shrinkCountedEntries(entries, actualItems, keyOf = entryKey) {
  const remaining = baselineMap(actualItems, keyOf)
  const next = []
  for (const entry of entries ?? []) {
    const key = keyOf(entry)
    const available = remaining.get(key) ?? 0
    const nextCount = Math.min(entry.count ?? 1, available)
    if (nextCount <= 0) continue
    remaining.set(key, available - nextCount)
    next.push({ ...entry, count: nextCount })
  }
  return next
}

export function buildShrunkArchitectureBaseline(analysis, baseline) {
  const cyclicKeys = new Set(analysis.cyclicEdges.map(edgeKey))
  return {
    ...baseline,
    relativePackageBoundary: shrinkCountedEntries(baseline.relativePackageBoundary, analysis.relative, entryKey),
    forbiddenDependencyDirection: shrinkCountedEntries(baseline.forbiddenDependencyDirection, analysis.forbiddenDirection, entryKey),
    cyclicPackageEdges: (baseline.cyclicPackageEdges ?? []).filter(edge => cyclicKeys.has(edgeKey(edge))),
  }
}

function parseBaseArg(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--base') return argv[i + 1] ?? ''
    if (argv[i].startsWith('--base=')) return argv[i].slice('--base='.length)
  }
  return ''
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const argv = process.argv.slice(2)
  const root = process.cwd()
  const baseRef = parseBaseArg(argv)
  const strictRatchet = argv.includes('--strict-ratchet')
  const writeBaseline = argv.includes('--write-baseline')

  if (baseRef && !gitOk(root, ['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`])) {
    console.error(`${ARCHITECTURE_BASELINE_PATH}: cannot resolve --base ref "${baseRef}"`)
    process.exit(1)
  }

  const currentBaseline = loadArchitectureBaseline(root)
  const auditOptions = baseRef ? { targetBaseline: loadTargetArchitectureBaseline(root, [baseRef]) } : {}
  const result = auditArchitectureBoundaries(root, currentBaseline, auditOptions)

  if (writeBaseline) {
    if (result.findings.length) {
      for (const finding of result.findings) console.error(`${finding.file}:${finding.line}:${finding.column} ${finding.rule}: ${finding.message}`)
      console.error(`architecture boundaries: refusing --write-baseline due to ${result.findings.length} violation(s)`)
      process.exit(1)
    }
    const nextBaseline = buildShrunkArchitectureBaseline(result.analysis, currentBaseline)
    writeFileSync(resolve(root, ARCHITECTURE_BASELINE_PATH), `${JSON.stringify(nextBaseline, null, 2)}\n`, 'utf8')
    console.log(
      `architecture boundaries: wrote ${ARCHITECTURE_BASELINE_PATH} `
      + `(${nextBaseline.relativePackageBoundary.length} relative, `
      + `${nextBaseline.forbiddenDependencyDirection.length} direction, `
      + `${nextBaseline.cyclicPackageEdges.length} cycle entries)`,
    )
    process.exit(0)
  }

  for (const finding of result.findings) console.error(`${finding.file}:${finding.line}:${finding.column} ${finding.rule}: ${finding.message}`)
  if (strictRatchet) {
    for (const stale of result.stale) console.error(stale)
    if (result.findings.length || result.stale.length) process.exitCode = 1
    else console.log('architecture boundaries: package exports, dependency declarations, direction and cycles pass')
  } else if (result.findings.length) {
    process.exitCode = 1
  } else {
    const ratchetableNote = result.stale.length > 0 ? ` (${result.stale.length} ratchetable via --write-baseline)` : ''
    console.log(`architecture boundaries: package exports, dependency declarations, direction and cycles pass${ratchetableNote}`)
  }
}

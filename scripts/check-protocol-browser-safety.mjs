import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export const PACKAGE_PATH = 'packages/protocol/package.json'
export const MANIFEST_PATH = 'packages/protocol/browser-safe-exports.json'

const VALID_EXCLUSION_REASONS = new Set([
  'node-only',
  'dependency-review',
  'test-or-dev-only',
  'desktop-or-server-only',
])

const NODE_BUILTINS = new Set(builtinModules.flatMap(name => [name, name.replace(/^node:/, '')]))

const FORBIDDEN_RUNTIME_MODULES = new Set([
  'server-only',
  'pg',
  'drizzle-orm',
  'next/headers',
  'next/server',
  'electron',
])

const FORBIDDEN_BROWSER_SUBPATH_PATTERNS = [
  { pattern: /^\.$/, reason: 'package root export is forbidden in browser-safe allowlist' },
  { pattern: /(?:^|\/)test-fixtures(?:\/|$)/, reason: 'test-fixtures subpaths are forbidden in browser-safe allowlist' },
  { pattern: /\.(?:test|spec)(?:\.|$)/, reason: 'test subpaths are forbidden in browser-safe allowlist' },
  { pattern: /(?:^|\/)local-test-mode$/, reason: 'development/test helper subpaths are forbidden in browser-safe allowlist' },
  { pattern: /(?:^|\/)node-/, reason: 'node-* subpaths are forbidden in browser-safe allowlist' },
]

const FORBIDDEN_CLOSURE_FILE_PATTERNS = [
  /(?:^|\/)test-fixtures\//,
  /\.(?:test|spec)\.(?:[cm]?[jt]sx?)$/,
]

const NODE_GLOBAL_CHECKS = [
  { name: 'Buffer', pattern: /\bBuffer\b/ },
  { name: 'process.env', pattern: /\bprocess\.env\b/ },
  { name: 'process.platform', pattern: /\bprocess\.platform\b/ },
  { name: 'process.cwd', pattern: /\bprocess\.cwd\b/ },
  { name: 'process.versions', pattern: /\bprocess\.versions\b/ },
  { name: 'process.nextTick', pattern: /\bprocess\.nextTick\b/ },
  { name: '__dirname', pattern: /\b__dirname\b/ },
  { name: '__filename', pattern: /\b__filename\b/ },
]

const FROM_IMPORT_RE = /\b(?:import|export)\s+(?:type\s+)?[^;'"]+?\s+from\s+['"]([^'"]+)['"]/g
const SIDE_EFFECT_IMPORT_RE = /\bimport\s+['"]([^'"]+)['"]/g
const ANY_DYNAMIC_IMPORT_RE = /\bimport\s*\(([^)]*)\)/g
const TS_TYPE_IMPORT_SUFFIX_RE = /^\s*\.[A-Z_$][A-Za-z0-9_$]*/
const REQUIRE_RE = /\brequire\s*\(\s*([^)]+)\s*\)/g

function toPosix(filePath) {
  return filePath.replaceAll('\\', '/')
}

function isInsideDir(realDir, realFile) {
  return realFile === realDir || realFile.startsWith(`${realDir}${sep}`)
}

/** Comment-aware stripper that preserves string and template literals so URLs
 * like "https://..." are never mistaken for line comments. */
function stripComments(source) {
  let out = ''
  let i = 0
  const len = source.length
  while (i < len) {
    const ch = source[i]
    const next = source[i + 1]
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch
      out += ch
      i++
      while (i < len) {
        const c = source[i]
        out += c
        i++
        if (c === '\\' && i < len) {
          out += source[i]
          i++
          continue
        }
        if (c === quote) break
      }
      continue
    }
    if (ch === '/' && next === '/') {
      i += 2
      while (i < len && source[i] !== '\n') i++
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n'
        i++
      }
      i += 2
      continue
    }
    out += ch
    i++
  }
  return out
}

function isSortedUnique(values) {
  for (let index = 1; index < values.length; index++) {
    if (values[index - 1].localeCompare(values[index]) >= 0) return false
  }
  return true
}

function barePackageName(specifier) {
  if (specifier.startsWith('@')) {
    const [scope, name] = specifier.split('/')
    return name ? `${scope}/${name}` : specifier
  }
  return specifier.split('/')[0]
}

function isNodeBuiltin(specifier) {
  return specifier.startsWith('node:') || NODE_BUILTINS.has(specifier) || NODE_BUILTINS.has(specifier.split('/')[0])
}

function resolveLocalImport(protocolRoot, exportsMap, fromFile, specifier) {
  let target
  if (specifier === '@mikka/protocol') {
    if (!exportsMap['.']) return null
    target = resolve(protocolRoot, exportsMap['.'])
  } else if (specifier.startsWith('@mikka/protocol/')) {
    const subpath = `./${specifier.slice('@mikka/protocol/'.length)}`
    if (!exportsMap[subpath]) return null
    target = resolve(protocolRoot, exportsMap[subpath])
  } else if (specifier.startsWith('.')) {
    target = resolve(dirname(fromFile), specifier)
  } else {
    return null
  }
  const candidates = [
    target,
    `${target}.ts`,
    `${target}.mts`,
    `${target}.mjs`,
    `${target}.js`,
    join(target, 'index.ts'),
    join(target, 'index.mjs'),
    join(target, 'index.js'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  }
  return null
}

function collectSpecifiers(strippedSource) {
  const staticSpecs = []
  const dynamicSpecs = []
  const requireSpecs = []
  for (const match of strippedSource.matchAll(FROM_IMPORT_RE)) {
    if (match[1]) staticSpecs.push(match[1])
  }
  for (const match of strippedSource.matchAll(SIDE_EFFECT_IMPORT_RE)) {
    if (match[1]) staticSpecs.push(match[1])
  }
  for (const match of strippedSource.matchAll(ANY_DYNAMIC_IMPORT_RE)) {
    const arg = (match[1] ?? '').trim()
    const after = strippedSource.slice(match.index + match[0].length)
    // Allow TypeScript type-only `import('./foo').TypeName` references while
    // rejecting runtime `import('./foo').then(...)`, `import(expr)`, etc.
    const isQuoted = /^['"][^'"]+['"]$/.test(arg)
    if (isQuoted && TS_TYPE_IMPORT_SUFFIX_RE.test(after)) continue
    dynamicSpecs.push(arg.replace(/^['"]|['"]$/g, '') || '<dynamic>')
  }
  for (const match of strippedSource.matchAll(REQUIRE_RE)) {
    const arg = (match[1] ?? '').trim().replace(/^['"]|['"]$/g, '')
    if (arg) requireSpecs.push(arg)
  }
  return { staticSpecs, dynamicSpecs, requireSpecs }
}

export function analyzeProtocolBrowserSafety(root = fileURLToPath(new URL('..', import.meta.url))) {
  const resolvedRoot = resolve(root)
  const protocolRoot = join(resolvedRoot, 'packages/protocol')
  const protocolSrcRoot = join(protocolRoot, 'src')
  const realProtocolSrcRoot = existsSync(protocolSrcRoot) ? realpathSync(protocolSrcRoot) : protocolSrcRoot
  const pkg = JSON.parse(readFileSync(join(resolvedRoot, PACKAGE_PATH), 'utf8'))
  const manifest = JSON.parse(readFileSync(join(resolvedRoot, MANIFEST_PATH), 'utf8'))
  const violations = []

  if (manifest.manifestVersion !== 1) violations.push(`manifestVersion must be 1, got ${String(manifest.manifestVersion)}`)
  if (manifest.packageName !== pkg.name) violations.push(`manifest packageName (${manifest.packageName}) does not match ${PACKAGE_PATH} (${pkg.name})`)
  if (manifest.license !== pkg.license) violations.push(`manifest license (${manifest.license}) does not match ${PACKAGE_PATH} (${pkg.license})`)
  if (!Array.isArray(manifest.allowedExternalDependencies)) violations.push('allowedExternalDependencies must be an array')
  if (!Array.isArray(manifest.browserSafeExports)) violations.push('browserSafeExports must be an array')
  if (!manifest.excludedExports || typeof manifest.excludedExports !== 'object' || Array.isArray(manifest.excludedExports)) {
    violations.push('excludedExports must be a map of subpath to exclusion reason')
  }
  if (violations.length) return { violations, provenance: null, closureFiles: [], manifest, pkg }

  const allowedDeps = new Set(manifest.allowedExternalDependencies)
  const browserSafe = manifest.browserSafeExports
  const excluded = manifest.excludedExports
  const excludedKeys = Object.keys(excluded)
  const pkgExports = pkg.exports ?? {}
  const pkgExportKeys = Object.keys(pkgExports)

  if (!isSortedUnique(browserSafe)) violations.push('browserSafeExports must be strictly sorted with no duplicates')
  if (!isSortedUnique(excludedKeys)) violations.push('excludedExports keys must be strictly sorted')

  const browserSafeSet = new Set(browserSafe)
  const excludedSet = new Set(excludedKeys)
  const pkgExportSet = new Set(pkgExportKeys)

  for (const subpath of pkgExportKeys) {
    const inSafe = browserSafeSet.has(subpath)
    const inExcluded = excludedSet.has(subpath)
    if (!inSafe && !inExcluded) {
      violations.push(`${subpath} in ${PACKAGE_PATH} is unclassified in ${MANIFEST_PATH}`)
    }
    if (inSafe && inExcluded) {
      violations.push(`${subpath} cannot appear in both browserSafeExports and excludedExports`)
    }
  }

  for (const subpath of browserSafe) {
    if (!pkgExportSet.has(subpath)) violations.push(`${subpath} in browserSafeExports does not exist in ${PACKAGE_PATH}`)
    for (const rule of FORBIDDEN_BROWSER_SUBPATH_PATTERNS) {
      if (rule.pattern.test(subpath)) violations.push(`${subpath}: ${rule.reason}`)
    }
  }

  for (const [subpath, reason] of Object.entries(excluded)) {
    if (!pkgExportSet.has(subpath)) violations.push(`${subpath} in excludedExports does not exist in ${PACKAGE_PATH}`)
    if (!VALID_EXCLUSION_REASONS.has(reason)) violations.push(`${subpath} has invalid exclusion reason "${String(reason)}"`)
  }

  const allClosureFiles = new Map()
  const detectedExternalDeps = new Set()

  for (const subpath of browserSafe) {
    const relEntry = pkgExports[subpath]
    if (typeof relEntry !== 'string') continue
    const entryFile = resolve(protocolRoot, relEntry)
    if (!existsSync(entryFile) || !statSync(entryFile).isFile()) {
      violations.push(`${subpath}: entry file ${relEntry} does not exist`)
      continue
    }
    const realEntryFile = realpathSync(entryFile)
    if (!isInsideDir(realProtocolSrcRoot, realEntryFile)) {
      violations.push(`${subpath}: entry file ${relEntry} escapes packages/protocol/src`)
      continue
    }

    const visited = new Set()
    const queue = [entryFile]
    while (queue.length) {
      const current = queue.shift()
      if (visited.has(current)) continue
      visited.add(current)

      const repoRel = toPosix(relative(resolvedRoot, current))
      for (const pattern of FORBIDDEN_CLOSURE_FILE_PATTERNS) {
        if (pattern.test(repoRel)) {
          violations.push(`${subpath}: browser-safe closure reaches forbidden test file ${repoRel}`)
        }
      }

      const source = readFileSync(current, 'utf8')
      allClosureFiles.set(repoRel, source)
      const stripped = stripComments(source)

      for (const globalCheck of NODE_GLOBAL_CHECKS) {
        if (globalCheck.pattern.test(stripped)) {
          violations.push(`${subpath}: ${repoRel} uses Node runtime global ${globalCheck.name}`)
        }
      }

      const { staticSpecs, dynamicSpecs, requireSpecs } = collectSpecifiers(stripped)
      for (const spec of dynamicSpecs) {
        violations.push(`${subpath}: ${repoRel} uses dynamic import("${spec}") inside browser-safe closure`)
      }
      for (const spec of requireSpecs) {
        violations.push(`${subpath}: ${repoRel} uses require("${spec}") inside browser-safe closure`)
      }

      for (const spec of staticSpecs) {
        if (isNodeBuiltin(spec)) {
          violations.push(`${subpath}: ${repoRel} imports Node builtin "${spec}"`)
          continue
        }
        if (FORBIDDEN_RUNTIME_MODULES.has(spec) || FORBIDDEN_RUNTIME_MODULES.has(barePackageName(spec))) {
          violations.push(`${subpath}: ${repoRel} imports forbidden server/desktop runtime module "${spec}"`)
          continue
        }
        if (spec.startsWith('.') || spec === '@mikka/protocol' || spec.startsWith('@mikka/protocol/')) {
          if (spec === '@mikka/protocol') {
            violations.push(`${subpath}: ${repoRel} imports forbidden root "@mikka/protocol"`)
            continue
          }
          if (spec.startsWith('@mikka/protocol/')) {
            const targetSubpath = `./${spec.slice('@mikka/protocol/'.length)}`
            if (!browserSafeSet.has(targetSubpath)) {
              violations.push(`${subpath}: ${repoRel} imports non-browser-safe protocol subpath "${spec}"`)
              continue
            }
          }
          const resolvedTarget = resolveLocalImport(protocolRoot, pkgExports, current, spec)
          if (!resolvedTarget) {
            violations.push(`${subpath}: ${repoRel} has unresolved local import "${spec}"`)
            continue
          }
          const realTarget = realpathSync(resolvedTarget)
          if (!isInsideDir(realProtocolSrcRoot, realTarget)) {
            violations.push(`${subpath}: ${repoRel} escapes packages/protocol/src via "${spec}"`)
            continue
          }
          queue.push(resolvedTarget)
          continue
        }

        const pkgName = barePackageName(spec)
        detectedExternalDeps.add(pkgName)
        if (!allowedDeps.has(pkgName)) {
          violations.push(`${subpath}: ${repoRel} imports unapproved external dependency "${spec}"`)
        }
      }
    }
  }

  const sortedClosurePaths = [...allClosureFiles.keys()].sort((a, b) => a.localeCompare(b))
  const depVersions = {}
  for (const dep of [...allowedDeps].sort((a, b) => a.localeCompare(b))) {
    depVersions[dep] = pkg.dependencies?.[dep] ?? null
  }

  const hash = createHash('sha256')
  hash.update(JSON.stringify({
    manifestVersion: manifest.manifestVersion,
    packageName: manifest.packageName,
    license: manifest.license,
    allowedExternalDependencies: depVersions,
    browserSafeExports: browserSafe,
  }))
  hash.update('\n')
  for (const repoRel of sortedClosurePaths) {
    hash.update(`FILE:${repoRel}\n`)
    hash.update(allClosureFiles.get(repoRel).replaceAll('\r\n', '\n'))
    hash.update('\n')
  }

  const provenance = {
    manifestVersion: manifest.manifestVersion,
    packageName: manifest.packageName,
    license: manifest.license,
    allowedExternalDependencies: depVersions,
    detectedExternalDependencies: [...detectedExternalDeps].sort((a, b) => a.localeCompare(b)),
    browserSafeExportCount: browserSafe.length,
    excludedExportCount: excludedKeys.length,
    closureFileCount: sortedClosurePaths.length,
    schemaDigest: hash.digest('hex'),
  }

  return { violations, provenance, closureFiles: sortedClosurePaths, manifest, pkg }
}

export async function verifyBrowserBundle(root = fileURLToPath(new URL('..', import.meta.url)), analysis = analyzeProtocolBrowserSafety(root)) {
  const { build } = await import('esbuild')
  const resolvedRoot = resolve(root)
  const protocolRoot = join(resolvedRoot, 'packages/protocol')
  const violations = []
  const { manifest, pkg } = analysis

  const exportLines = manifest.browserSafeExports.map((subpath, index) => {
    const entryPath = toPosix(resolve(protocolRoot, pkg.exports[subpath]))
    return `export * as export_${index} from ${JSON.stringify(entryPath)};`
  })

  const protocolSelfPlugin = {
    name: 'mikka-protocol-self-resolve',
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /^@mikka\/protocol\/.+$/ }, args => {
        const subpath = `./${args.path.slice('@mikka/protocol/'.length)}`
        const rel = pkg.exports?.[subpath]
        if (!rel) return { errors: [{ text: `Unresolved @mikka/protocol subpath ${args.path}` }] }
        return { path: resolve(protocolRoot, rel) }
      })
    },
  }

  let bundledCode = ''
  try {
    const result = await build({
      stdin: {
        contents: exportLines.join('\n'),
        resolveDir: protocolRoot,
        sourcefile: 'browser-safe-entry.ts',
        loader: 'ts',
      },
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      write: false,
      external: manifest.allowedExternalDependencies,
      plugins: [protocolSelfPlugin],
      logLevel: 'silent',
    })
    if (result.errors.length) {
      violations.push(`browser bundle produced ${result.errors.length} error(s): ${result.errors[0].text}`)
    }
    bundledCode = result.outputFiles.map(file => file.text).join('\n')
  } catch (error) {
    violations.push(`browser bundle failed for browserSafeExports: ${error instanceof Error ? error.message : String(error)}`)
    return { violations, bundleBytes: 0, negativeProbeRejected: false }
  }

  const forbiddenBundlePatterns = [
    { name: 'node: import', pattern: /['"]node:[^'"]+['"]/ },
    { name: 'server-only import', pattern: /['"]server-only['"]/ },
    { name: 'test-fixtures reference', pattern: /test-fixtures/ },
    { name: 'process.env access', pattern: /\bprocess\.env\b/ },
    { name: 'process.platform access', pattern: /\bprocess\.platform\b/ },
    { name: 'process.cwd access', pattern: /\bprocess\.cwd\b/ },
    { name: 'Buffer.from call', pattern: /\bBuffer\.from\b/ },
    { name: 'runtime dynamic import()', pattern: /\bimport\s*\(/ },
  ]
  for (const check of forbiddenBundlePatterns) {
    if (check.pattern.test(bundledCode)) {
      violations.push(`browser bundle output leaked forbidden ${check.name}`)
    }
  }

  // Negative bundle proof: a known leaf node-only export must fail under
  // platform: 'browser' specifically due to an unresolved Node builtin.
  let negativeProbeRejected = false
  const nodeOnlyProbe = Object.entries(manifest.excludedExports).find(([subpath, reason]) => subpath !== '.' && reason === 'node-only' && pkg.exports?.[subpath])?.[0]
  if (nodeOnlyProbe) {
    const probeEntry = toPosix(resolve(protocolRoot, pkg.exports[nodeOnlyProbe]))
    try {
      await build({
        stdin: {
          contents: `export * from ${JSON.stringify(probeEntry)};`,
          resolveDir: protocolRoot,
          sourcefile: 'negative-node-only-probe.ts',
          loader: 'ts',
        },
        bundle: true,
        format: 'esm',
        platform: 'browser',
        target: 'es2022',
        write: false,
        external: manifest.allowedExternalDependencies,
        plugins: [protocolSelfPlugin],
        logLevel: 'silent',
      })
      violations.push(`negative browser-bundle probe unexpectedly succeeded for node-only export ${nodeOnlyProbe}`)
    } catch (error) {
      const messages = Array.isArray(error?.errors) ? error.errors.map(e => e.text).join('\n') : String(error?.message ?? error)
      if (/Could not resolve ["']node:/.test(messages)) {
        negativeProbeRejected = true
      } else {
        violations.push(`negative browser-bundle probe for ${nodeOnlyProbe} failed for an unexpected reason: ${messages}`)
      }
    }
  }

  return { violations, bundleBytes: Buffer.byteLength(bundledCode, 'utf8'), negativeProbeRejected }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = new Set(process.argv.slice(2))
  const analysis = analyzeProtocolBrowserSafety()
  const violations = [...analysis.violations]
  let bundleSummary = null

  if (args.has('--bundle') && violations.length === 0) {
    bundleSummary = await verifyBrowserBundle(undefined, analysis)
    violations.push(...bundleSummary.violations)
  }

  if (violations.length) {
    console.error(violations.map(violation => `- ${violation}`).join('\n'))
    process.exit(1)
  }

  if (args.has('--print-provenance')) {
    console.log(JSON.stringify({ ...analysis.provenance, ...(bundleSummary ? { bundleBytes: bundleSummary.bundleBytes, negativeProbeRejected: bundleSummary.negativeProbeRejected } : {}) }, null, 2))
  } else {
    const suffix = bundleSummary ? `, bundle=${bundleSummary.bundleBytes}B, negativeProbe=rejected` : ''
    console.log(`protocol browser-safety OK (${analysis.provenance.browserSafeExportCount} browser-safe, ${analysis.provenance.excludedExportCount} excluded, digest=${analysis.provenance.schemaDigest.slice(0, 12)}${suffix})`)
  }
}

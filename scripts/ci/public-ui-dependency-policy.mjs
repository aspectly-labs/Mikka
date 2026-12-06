// Hard gate against re-introducing third-party UI component libraries into public Mikka.
// Public Mikka is the headless product engine (ADR 2026-11-24-1000-all-ui-in-hosted);
// all Web/Desktop UI lives in the private mikka-hosted-ui checkout and standardizes on
// approved primitives there — never duplicate third-party UI kits in Mikka manifests or source.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const GIT_BIN = ['/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git'].find(existsSync) ?? '/usr/bin/git'

/**
 * Third-party UI component library package patterns permanently banned from public Mikka.
 * Note: bare `shadcn` (used solely for `shadcn/tailwind.css` in the overlay) is intentionally
 * not matched; only `@shadcn/*` component packages are banned.
 */
export const BANNED_UI_LIBRARY_PATTERNS = [
  // Retired HeroUI / NextUI and @shadcn/* React wrappers
  /^@heroui(?:\/|$)/,
  /^@nextui-org(?:\/|$)/,
  /^@shadcn(?:\/|$)/,
  // Third-party React / Web UI component suites
  /^@mui(?:\/|$)/,
  /^@material-ui(?:\/|$)/,
  /^@chakra-ui(?:\/|$)/,
  /^@ark-ui(?:\/|$)/,
  /^antd$/,
  /^@ant-design(?:\/|$)/,
  /^@mantine(?:\/|$)/,
  /^@headlessui(?:\/|$)/,
  /^@radix-ui(?:\/|$)/,
  /^@ariakit(?:\/|$)/,
  /^daisyui$/,
  /^flowbite(?:-react)?$/,
  /^primereact$/,
  /^@blueprintjs(?:\/|$)/,
  /^semantic-ui-(?:react|css)$/,
  /^react-bootstrap$/,
  /^bootstrap$/,
  /^rsuite$/,
  /^vuetify$/,
  /^element-plus$/,
  /^naive-ui$/,
  /^grommet$/,
  /^evergreen-ui$/,
  /^reakit$/,
  /^@fluentui(?:\/|$)/,
  /^@carbon\/react$/,
  /^@primer\/react$/,
  /^@shopify\/polaris$/,
  /^@adobe\/react-spectrum(?:\/|$)/,
]

// R4 temporary compatibility allowlist (owner: @ui-dep-retire):
// PR #4102 removes `@heroui/react` and `@shadcn/react` from root `package.json`.
// Tolerating only these two entries in root `package.json` keeps this guard merge-order
// independent while blocking every other third-party UI library everywhere and blocking
// even these two in any non-root manifest or any source import.
export const RETIRING_ROOT_MANIFEST_ALLOWLIST = new Set([
  '@heroui/react',
  '@shadcn/react',
])

const DEPENDENCY_SECTIONS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
]

const IMPORT_SPECIFIER_RE = /(?:(?:\bfrom|\bimport)\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)['"`]([^'"`\s]+)['"`]/g

export function isBannedUiLibrary(packageName) {
  return BANNED_UI_LIBRARY_PATTERNS.some(pattern => pattern.test(packageName))
}

export function auditManifestDependencies(manifestPath, manifest, { allowRetiring = false } = {}) {
  const violations = []
  const isRootManifest = manifestPath === 'package.json'
  for (const section of DEPENDENCY_SECTIONS) {
    const entries = manifest?.[section]
    if (!entries || typeof entries !== 'object') continue
    for (const pkg of Object.keys(entries)) {
      if (!isBannedUiLibrary(pkg)) continue
      if (allowRetiring && isRootManifest && RETIRING_ROOT_MANIFEST_ALLOWLIST.has(pkg)) continue
      violations.push({ file: manifestPath, section, package: pkg })
    }
  }
  return violations
}

export function auditSourceImports(filePath, sourceText) {
  const violations = []
  IMPORT_SPECIFIER_RE.lastIndex = 0
  let match
  while ((match = IMPORT_SPECIFIER_RE.exec(sourceText)) !== null) {
    const specifier = match[1]
    if (isBannedUiLibrary(specifier)) {
      violations.push({ file: filePath, specifier })
    }
  }
  return violations
}

const SELF_POLICY_TESTS = new Set([
  'packages/config/eslint.test.mjs',
  'scripts/ci/public-ui-dependency-policy.mjs',
  'scripts/ci/public-ui-dependency-policy.test.mjs',
  'scripts/no-public-ui.test.mjs',
  'scripts/ui-policy.mjs',
  'scripts/ui-policy.test.mjs',
])

export function auditRepository({ cwd = process.cwd(), allowRetiring = true } = {}) {
  const overlay = process.env.MIKKA_UI_OVERLAY_DIR?.trim().replace(/^\.\//, '').replace(/\/$/, '')
  const tracked = execFileSync(GIT_BIN, ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
    .split('\0')
    .filter(Boolean)
    .filter(file => !file.startsWith('.hosted-ui/') && !(overlay && file.startsWith(`${overlay}/`)))

  const manifestViolations = []
  for (const manifestPath of tracked.filter(file => /(?:^|\/)package\.json$/.test(file))) {
    const manifest = JSON.parse(readFileSync(resolve(cwd, manifestPath), 'utf8'))
    manifestViolations.push(...auditManifestDependencies(manifestPath, manifest, { allowRetiring }))
  }

  const importViolations = []
  const sources = tracked.filter(file => /\.(?:[cm]?[jt]sx?)$/.test(file) && !/^(?:docs|plans)\//.test(file))
  for (const file of sources) {
    if (SELF_POLICY_TESTS.has(file)) continue
    const text = readFileSync(resolve(cwd, file), 'utf8')
    importViolations.push(...auditSourceImports(file, text))
  }

  return { manifestViolations, importViolations }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { manifestViolations, importViolations } = auditRepository()
  if (manifestViolations.length || importViolations.length) {
    console.error('Banned third-party UI library dependency/import detected in public Mikka:')
    for (const v of manifestViolations) console.error(`  [manifest] ${v.file} (${v.section}): ${v.package}`)
    for (const v of importViolations) console.error(`  [import]   ${v.file}: ${v.specifier}`)
    process.exitCode = 1
  }
}

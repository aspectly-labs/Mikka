// The UI policies (scripts/*-policy.mjs, lint-ui.mjs) were written for the interface when it lived in this repository.
// It now lives in the official UI checkout (mikka-hosted-ui, mounted at MIKKA_UI_OVERLAY_DIR or .hosted-ui): its core/
// holds the base components, styles, fonts and client application at the paths they had here (decision 2026-11-22-2205).
// This view lets a policy keep its own paths: `components/ui/badge.tsx` reads `<checkout>/core/components/ui/badge.tsx`,
// and the checkout's `@hosted/core/` imports read as the `@/` imports the rules name. Without a checkout the policies
// that need the interface skip; mikka-hosted-ui's CI runs them with its checkout mounted and MIKKA_REQUIRE_OFFICIAL_UI=1,
// which turns a missing checkout into an error (official-ui-requirement.mjs).
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { officialUiSkip } from './official-ui-requirement.mjs'

// The policies run from the repository root and read its files by relative path; a test that runs a policy in a
// fixture repository gets that fixture's checkout, or none.
export const repository = process.cwd()
const configured = process.env.MIKKA_UI_OVERLAY_DIR?.trim()
const checkout = configured ? resolve(repository, configured) : join(repository, '.hosted-ui')
export const officialCheckout = existsSync(checkout) ? checkout : null
export const officialCore = existsSync(join(checkout, 'core')) ? join(checkout, 'core') : null
// MIKKA_REQUIRE_OFFICIAL_UI=1 applies to this repository only: a policy run in a fixture repository (cwd elsewhere)
// is expected to have no checkout.
const own = resolve(fileURLToPath(new URL('..', import.meta.url))) === resolve(repository)
export const needsOfficialUi = officialUiSkip(officialCore, 'MIKKA_UI_OVERLAY_DIR or .hosted-ui', own ? process.env : {})

const slash = value => value.split(sep).join('/')
const LAYER_SHIM_STATEMENT = /export\s+(?:type\s+)?(?:\*(?:\s+as\s+[$\w]+)?|\{[^}]*\})\s+from\s+['"]@hosted\/((?:ui|shared|features|routes)\/[^'"\n]+)['"]\s*;?/g
const MODULE_EXTENSIONS = ['', '.tsx', '.ts', '.jsx', '.js', '/index.tsx', '/index.ts', '/index.jsx', '/index.js']

function resolveCheckoutModule(base, specifier) {
  if (!base || !specifier || specifier.includes('..') || isAbsolute(specifier)) return null
  for (const suffix of MODULE_EXTENSIONS) {
    const candidate = resolve(base, `${specifier}${suffix}`)
    if (candidate.startsWith(`${base}${sep}`) && existsSync(candidate) && statSync(candidate).isFile()) return candidate
  }
  return null
}

/**
 * When a core/ file is replaced by a pure re-export shim into ui/, shared/, features/, or routes/
 * (mikka-hosted-ui#379), follow that shim so public policies keep auditing the real implementation
 * without losing coverage or tripping stale-allowance checks.
 */
export function followLayerShim(candidate, checkoutRoot = officialCheckout, coreRoot = officialCore) {
  if (!checkoutRoot || !coreRoot || !candidate.startsWith(`${coreRoot}${sep}`)) return candidate
  if (!/\.[cm]?[jt]sx?$/.test(candidate) || !existsSync(candidate) || !statSync(candidate).isFile()) return candidate
  const source = readFileSync(candidate, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1')
  const targets = new Set()
  const rest = source.replace(LAYER_SHIM_STATEMENT, (_match, target) => {
    targets.add(target)
    return ''
  })
  if (targets.size !== 1 || rest.replace(/[\s;]/g, '').length > 0) return candidate
  return resolveCheckoutModule(checkoutRoot, [...targets][0]) ?? candidate
}

/** Where a policy's repository path is: this repository's own file, else the checkout's core/ (or layered shim target). */
export function uiPath(file) {
  const own = isAbsolute(file) ? file : join(repository, file)
  if (existsSync(own) || !officialCore) return followLayerShim(own)
  const official = join(officialCore, isAbsolute(file) ? relative(repository, file) : file)
  return existsSync(official) ? followLayerShim(official) : own
}
export const uiExists = file => existsSync(uiPath(file))
/** A path the interface had in this repository and now has in the checkout's core/. */
export const isOfficialUiPath = file => /^(?:components|hooks)\//.test(file) || /^app\/(?:globals\.css|fonts\/)/.test(file)
  || /^lib\/(?:presence-gate\.tsx|use-presence\.ts|client-runtime\/(?:dynamic|lazy-dialog|link|localized-navigation|script)\.tsx)$/.test(file)
  || /^lib\/(?:hooks\/use-(?:check-on-return|delayed-visible)|platform\/use-(?:platform|agent-logins)|conversation\/folded)\.ts$/.test(file)
/** An allowlist entry for a moved file is checked where the file is; without the checkout it cannot be, and is skipped. */
export const unverifiable = file => !officialCore && isOfficialUiPath(file)
/** A file's text as the policy reads it: the checkout's `@hosted/core/` and `@hosted/ui/` imports read as `@/`. */
export const readUi = file => {
  const path = uiPath(file)
  const text = readFileSync(path, 'utf8')
  if (!officialCheckout || !path.startsWith(`${officialCheckout}${sep}`)) return text
  return text.replaceAll('@hosted/core/', '@/').replaceAll('@hosted/ui/', '@/components/ui/')
}

/** Every source file of the checkout's core/, by the repository path it has in this view. */
export function officialCoreFiles() {
  if (!officialCore) return []
  const found = []
  const walk = directory => {
    for (const entry of readdirSync(directory)) {
      if (entry === 'node_modules' || entry.startsWith('.')) continue
      const path = join(directory, entry)
      if (statSync(path).isDirectory()) walk(path)
      else found.push(slash(relative(officialCore, path)))
    }
  }
  walk(officialCore)
  return found.sort()
}

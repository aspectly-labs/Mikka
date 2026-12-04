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
// MIKKA_UI_OVERLAY_DIR and MIKKA_REQUIRE_OFFICIAL_UI=1 apply to this repository only: a policy run in a fixture
// repository (cwd elsewhere) is expected to have only its own .hosted-ui checkout, or none.
const own = resolve(fileURLToPath(new URL('..', import.meta.url))) === resolve(repository)
const configured = own ? process.env.MIKKA_UI_OVERLAY_DIR?.trim() : undefined
const checkout = configured ? resolve(repository, configured) : join(repository, '.hosted-ui')
export const officialCheckout = existsSync(checkout) ? checkout : null
export const officialCore = existsSync(join(checkout, 'core')) ? join(checkout, 'core') : null
export const needsOfficialUi = officialUiSkip(officialCore, 'MIKKA_UI_OVERLAY_DIR or .hosted-ui', own ? process.env : {})

const slash = value => value.split(sep).join('/')
const LAYER_SHIM_STATEMENT = /export\s+(?:type\s+)?(?:\*(?:\s+as\s+[$\w]+)?|\{[^}]*\})\s+from\s+['"]@hosted\/((?:ui|shared|features|routes)\/[^'"\n]+)['"]\s*;?/g
const MODULE_EXTENSIONS = ['', '.tsx', '.ts', '.jsx', '.js', '.mjs', '/index.tsx', '/index.ts', '/index.jsx', '/index.js']
const rendererLayers = ['ui', 'shared', 'features', 'routes', 'core/renderer', 'web', 'slots', 'components/mikka']
const isRendererLayerPath = file => rendererLayers.some(layer => file.startsWith(`${layer}/`))

/**
 * Policy-tracked legacy core/ paths mapped to their canonical 4-layer paths in mikka-hosted-ui (#379).
 * Lets public policies keep full coverage both while core/ shims exist and after those shims are retired.
 */
export const CORE_LAYER_FALLBACKS = {
  'components/auth/reset-password-form.tsx': ['features/auth/reset-password-form.tsx'],
  'components/auth/verify-email-form.tsx': ['features/auth/verify-email-form.tsx'],
  'components/auth/forgot-password-form.tsx': ['features/auth/forgot-password-form.tsx'],
  'components/auth/account-line.tsx': ['features/auth/account-line.tsx'],
  'components/auth-form.tsx': ['features/auth/auth-form.tsx'],
  'components/device-authorization.tsx': ['features/auth/device-authorization.tsx'],
  'components/oauth-consent.tsx': ['features/auth/oauth-consent.tsx'],
  'components/plugins/connected-apps.tsx': ['features/plugins/connected-apps.tsx'],
  'components/plugins/github-settings.tsx': ['features/plugins/github-settings.tsx'],
  'components/swr-defaults.tsx': ['shared/swr-defaults.tsx'],
  'components/theme-provider.tsx': ['shared/theme-provider.tsx'],
  'components/version-guard.tsx': ['shared/version-guard.tsx'],
  'components/posthog-analytics.tsx': ['features/observability/posthog-analytics.tsx', 'shared/observability/posthog-analytics.tsx'],
  'components/icons/index.tsx': ['ui/icons/index.tsx'],
  'components/workspace/workspace-navigation.ts': ['shared/workspace-navigation.ts'],
  'components/workspace/workspace-loading.tsx': ['shared/workspace-loading.tsx'],
  'components/workspace/create-workspace-form.tsx': ['features/workspace/create-workspace-form.tsx'],
  'components/workspace/invitation-card.tsx': ['features/auth/invitation-card.tsx', 'features/workspace/invitation-card.tsx'],
  'components/app-shell/not-found.tsx': ['shared/not-found.tsx'],
  'lib/hooks/use-check-on-return.ts': ['shared/hooks/use-check-on-return.ts'],
  'lib/hooks/use-delayed-visible.ts': ['shared/hooks/use-delayed-visible.ts'],
  'lib/presence-gate.tsx': ['shared/presence-gate.tsx'],
  'lib/use-presence.ts': ['shared/use-presence.ts'],
  'lib/platform/use-platform.ts': ['shared/platform/use-platform.ts'],
  'lib/platform/use-agent-logins.ts': ['shared/platform/use-agent-logins.ts'],
  'lib/conversation/folded.ts': ['shared/conversation/folded.ts'],
  'lib/client-runtime/dynamic.tsx': ['shared/client-runtime/dynamic.tsx'],
  'lib/client-runtime/lazy-dialog.tsx': ['shared/client-runtime/lazy-dialog.tsx'],
  'lib/client-runtime/link.tsx': ['shared/client-runtime/link.tsx'],
  'lib/client-runtime/localized-navigation.tsx': ['shared/client-runtime/localized-navigation.tsx'],
  'lib/client-runtime/script.tsx': ['shared/client-runtime/script.tsx'],
}

function resolveCheckoutModule(base, specifier) {
  if (!base || !specifier || specifier.includes('..') || isAbsolute(specifier)) return null
  for (const suffix of MODULE_EXTENSIONS) {
    const candidate = resolve(base, `${specifier}${suffix}`)
    if (candidate.startsWith(`${base}${sep}`) && existsSync(candidate) && statSync(candidate).isFile()) return candidate
  }
  return null
}

function isLegacyShimRoot(candidate, checkoutRoot, coreRoot) {
  const roots = [
    coreRoot,
    join(checkoutRoot, 'core'),
    join(checkoutRoot, 'web'),
    join(checkoutRoot, 'slots'),
    join(checkoutRoot, 'components', 'mikka'),
  ].filter(Boolean)
  return roots.some(root => candidate.startsWith(`${root}${sep}`))
}

/**
 * When a legacy core/, web/, slots/, or components/mikka/ file is replaced by a pure re-export shim into ui/,
 * shared/, features/, or routes/ (mikka-hosted-ui#379), follow that shim so public policies and tests keep auditing
 * the real implementation without losing coverage or tripping stale-allowance checks.
 */
export function followLayerShim(candidate, checkoutRoot = officialCheckout, coreRoot = officialCore) {
  if (!checkoutRoot || !candidate || !candidate.startsWith(`${checkoutRoot}${sep}`)) return candidate
  let current = candidate
  for (let hop = 0; hop < 4; hop++) {
    if (!isLegacyShimRoot(current, checkoutRoot, coreRoot)) return current
    if (!/\.[cm]?[jt]sx?$/.test(current) || !existsSync(current) || !statSync(current).isFile()) return current
    const source = readFileSync(current, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1')
      .replace(/^\s*['"]use (?:client|server)['"]\s*;?/gm, '')
    const targets = new Set()
    const rest = source.replace(LAYER_SHIM_STATEMENT, (_match, target) => {
      targets.add(target)
      return ''
    })
    if (targets.size !== 1 || rest.replace(/[\s;]/g, '').length > 0) return current
    const next = resolveCheckoutModule(checkoutRoot, [...targets][0])
    if (!next || next === current) return current
    current = next
  }
  return current
}

/** Resolve the first existing checkout-relative candidate path (canonical 4-layer or legacy), following any layer shim. */
export function resolveOfficialUiFile(candidates, checkoutRoot = officialCheckout) {
  if (!checkoutRoot) return null
  const list = Array.isArray(candidates) ? candidates : [candidates]
  for (const rel of list) {
    if (!rel || rel.includes('..') || isAbsolute(rel)) continue
    const candidate = resolve(checkoutRoot, rel)
    if (!candidate.startsWith(`${checkoutRoot}${sep}`)) continue
    if (existsSync(candidate) && statSync(candidate).isFile()) return followLayerShim(candidate, checkoutRoot)
  }
  return null
}

/** Where a policy's repository path is: this repository's own file, else the checkout's core/ (or canonical 4-layer file). */
export function uiPath(file) {
  const ownFile = isAbsolute(file) ? file : join(repository, file)
  if (existsSync(ownFile) || !officialCheckout) return followLayerShim(ownFile)
  const rel = slash(isAbsolute(file) ? relative(repository, file) : file)
  if (officialCore) {
    const official = join(officialCore, rel)
    if (existsSync(official)) return followLayerShim(official)
  }
  const fallback = CORE_LAYER_FALLBACKS[rel] && resolveOfficialUiFile(CORE_LAYER_FALLBACKS[rel])
  if (fallback) return fallback
  if (isRendererLayerPath(rel)) {
    const direct = resolveOfficialUiFile([rel])
    if (direct) return direct
  }
  return ownFile
}
export const uiExists = file => existsSync(uiPath(file))
/** A path the interface had in this repository and now has in the checkout's core/ or 4-layer tree. */
export const isOfficialUiPath = file => /^(?:components|hooks)\//.test(file) || /^app\/(?:globals\.css|fonts\/)/.test(file)
  || /^lib\/(?:presence-gate\.tsx|use-presence\.ts|client-runtime\/(?:dynamic|lazy-dialog|link|localized-navigation|script)\.tsx)$/.test(file)
  || /^lib\/(?:hooks\/use-(?:check-on-return|delayed-visible)|platform\/use-(?:platform|agent-logins)|conversation\/folded)\.ts$/.test(file)
  || isRendererLayerPath(file)
/** An allowlist entry for a moved file is checked where the file is; without the checkout it cannot be, and is skipped. */
export const unverifiable = file => !officialCore && isOfficialUiPath(file)
/** A file's text as the policy reads it: the checkout's `@hosted/` layer imports read as `@/`. */
export const readUi = file => {
  const path = uiPath(file)
  const text = readFileSync(path, 'utf8')
  if (!officialCheckout || !path.startsWith(`${officialCheckout}${sep}`)) return text
  return text
    .replaceAll('@hosted/core/', '@/')
    .replaceAll('@hosted/ui/icons', '@/components/icons')
    .replaceAll('@hosted/ui/', '@/components/ui/')
    .replaceAll('@hosted/shared/client-runtime/', '@/lib/client-runtime/')
}

function filesUnder(root, start) {
  const found = []
  const walk = directory => {
    for (const entry of readdirSync(directory)) {
      if (entry === 'node_modules' || entry.startsWith('.')) continue
      const path = join(directory, entry)
      if (statSync(path).isDirectory()) walk(path)
      else found.push(slash(relative(root, path)))
    }
  }
  if (existsSync(start)) walk(start)
  return found
}

/** Renderer code whose source paths are outside the legacy policy view. */
export function officialRendererFiles() {
  if (!officialCheckout) return []
  return rendererLayers.flatMap(layer => filesUnder(officialCheckout, join(officialCheckout, layer)))
}

/** Every source file of the checkout's core/ (plus policy-tracked core/ files whose legacy shims were retired). */
export function officialCoreFiles() {
  if (!officialCore) return []
  const found = new Set(filesUnder(officialCore, officialCore))
  for (const [legacyRel, candidates] of Object.entries(CORE_LAYER_FALLBACKS)) {
    if (!found.has(legacyRel) && resolveOfficialUiFile(candidates)) found.add(legacyRel)
  }
  return [...found].sort()
}

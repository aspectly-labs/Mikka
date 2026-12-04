// Every move inside the app window goes through one place, so the address
// always says what is on screen and back steps through it one move at a time
// (mikka-hosted-ui/docs/design/rules.md R-82; decisions/2026-11-01-1320-navigation-model.md).
//
// - Only components/workspace/workspace-navigation.ts and
//   lib/settings-navigation.ts write the browser history.
// - A workspace address (?issue=, ?bot=, ?thread=, ?section=<workspace page>,
//   /?group= /?team= /?project= /?artifact= /?session=) is built
//   with workspaceLink / workspaceSearch / goTo, never by hand.
// - router.push / router.replace are for leaving the window (sign-in, a new
//   locale) and Settings' own fallback.
//
// The files below predate the rule and each keeps exactly the count it has,
// with its reason. A new call anywhere, or one more in these files, fails.
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { officialCoreFiles, officialRendererFiles, readUi, uiExists, uiPath, unverifiable } from './official-ui-tree.mjs'

/** The two modules that own the address. */
export const navigationModules = ['components/workspace/workspace-navigation.ts', 'lib/settings-navigation.ts']

/** file → rule → { count, reason } */
export const navigationAllowlist = {
  'app/api/desktop/finish/route.ts': { 'navigation/history': { count: 1, reason: 'inline script in the desktop sign-in hand-off page drops its one-time token from the address' } },
  'app/api/web/complete/route.ts': { 'navigation/history': { count: 1, reason: 'fixed web sign-in completion script removes its one-time code and state before notifying the same-origin opener' } },
  'components/auth/reset-password-form.tsx': { 'navigation/history': { count: 1, reason: 'drops the reset token from the address after reading it' } },
  'components/auth/verify-email-form.tsx': { 'navigation/history': { count: 1, reason: 'drops the verification token from the address after reading it' } },
  'components/plugins/connected-apps.tsx': { 'navigation/history': { count: 1, reason: 'drops the Composio OAuth return keys after showing the result' } },
  'components/plugins/github-settings.tsx': { 'navigation/history': { count: 1, reason: 'drops the GitHub App return keys after showing the result' }, 'navigation/address': { count: 1, reason: 'sign-in return to the GitHub app page with the one-time link token, after switching the browser account' } },
  'lib/subscription-enrollment-binding-proof.ts': { 'navigation/history': { count: 1, reason: 'script in the subscription enrollment page drops its one-time proof from the address' } },
  'lib/subscription-enrollment-handoff.ts': { 'navigation/history': { count: 1, reason: 'script in the subscription hand-off page drops its one-time key from the address' } },
  'lib/auth-return.ts': { 'navigation/address': { count: 3, reason: 'validates where sign-in may return to; it accepts only these exact shapes' } },
  'lib/mobile-web-target.ts': { 'navigation/address': { count: 5, reason: 'validates where the phone app may open the web; it accepts only these exact shapes' } },
  'app/api/integrations/github/connect/route.ts': { 'navigation/address': { count: 1, reason: 'sign-in return to the GitHub app page (section=plugins&app=github)' } },
  'lib/github/connect-callback.ts': { 'navigation/address': { count: 1, reason: 'the GitHub app page (section=plugins&app=github) after its install callback' } },
  'core/renderer/index.tsx': { 'navigation/history': { count: 1, reason: 'restores the saved main-window tab on cold start before the renderer mounts' } },
  'features/desktop/desktop-integration.tsx': { 'navigation/router': { count: 1, reason: 'falls back to the outer router when openAppLink cannot handle an incoming desktop link' } },
  'routes/issue-workspace.tsx': { 'navigation/router': { count: 6, reason: 'leaves for sign-in and supplies outer-router fallbacks for Settings and Settings return' } },
  'routes/settings-shell.tsx': { 'navigation/router': { count: 2, reason: 'leaves for sign-in and provides an outer-router fallback for Settings' } },
  'routes/settings-view.tsx': { 'navigation/router': { count: 2, reason: 'replaces inaccessible Settings with preferences and supplies its outer-router fallback' } },
  'shared/artifacts/artifact-tab.tsx': { 'navigation/address': { count: 1, reason: 'copies the existing artifact address to the clipboard without changing the current route' } },
  'shared/artifacts/artifact-viewer.tsx': { 'navigation/address': { count: 1, reason: 'copies the existing artifact address to the clipboard without changing the current route' } },
  'shared/hooks/settings/use-billing.ts': { 'navigation/history': { count: 1, reason: 'consumes the checkout return markers so reloading does not repeat the return flow' } },
  'shared/hooks/settings/use-google-sign-in.ts': { 'navigation/history': { count: 1, reason: 'removes the Google sign-in return marker after reading it' } },
  'shared/hooks/settings/use-preferences-page.ts': { 'navigation/router': { count: 1, reason: 'changes the app locale without adding an entry to the workspace history' } },
  'shared/hooks/settings/use-team-directory.ts': { 'navigation/router': { count: 1, reason: 'provides the outer-router fallback for a Settings teams link' } },
  'shared/models/location.tsx': { 'navigation/router': { count: 2, reason: 'opens the Computers Settings section from the read-only execution location views' } },
  'shared/settings-sidebar/settings-sidebar.tsx': { 'navigation/router': { count: 4, reason: 'drives Settings sections, in-page anchors and team Settings with their own route helpers' } },
}

const canonicalAllowlistAlias = {
  'shared/workspace-navigation.ts': 'components/workspace/workspace-navigation.ts',
  'features/auth/reset-password-form.tsx': 'components/auth/reset-password-form.tsx',
  'features/auth/verify-email-form.tsx': 'components/auth/verify-email-form.tsx',
  'features/plugins/connected-apps.tsx': 'components/plugins/connected-apps.tsx',
  'features/plugins/github-settings.tsx': 'components/plugins/github-settings.tsx',
}

const WORKSPACE_SECTIONS = 'coordinator|agent|plugins|suggestions|artifacts|all-issues|projects|team-home|team-issues|team-projects'
const PLACE_KEYS = 'group|session|team|project|artifact'
const rules = [
  { rule: 'navigation/history', pattern: /\bhistory\.(?:pushState|replaceState)\s*\(/g, message: '不要直接写浏览器历史：用 components/workspace/workspace-navigation.ts 的 goTo / goToHref / dropQueryKeys（R-82）。' },
  { rule: 'navigation/router', pattern: /\brouter\.(?:push|replace)\s*\(/g, message: '应用窗口内的跳转不用 router.push / replace：用 goTo，或从外部入口用 openAppLink（R-82）。' },
  // group / session / team / project / artifact also name other things in Settings and API links, so only an app-root link (`/?…`) or a searchParams write counts.
  { rule: 'navigation/address', pattern: new RegExp(String.raw`[?&](?:issue|bot|threads?)=(?!=)|searchParams\.(?:set|append)\(\s*['"](?:issue|bot|threads?|${PLACE_KEYS})['"]|[?&]section=(?:${WORKSPACE_SECTIONS})\b|searchParams\.(?:set|append)\(\s*['"]section['"]\s*,\s*['"](?:${WORKSPACE_SECTIONS})['"]|['"\x60]\/\?(?:[^'"\x60\s]*&)?(?:${PLACE_KEYS})=`, 'g'), message: '不要手拼工作区地址（?issue= / ?bot= / ?section= / /?group= …）：用 workspaceLink / workspaceSearch / goTo（R-82）。' },
]

/** Blanks comments so a doc line that names an address is not a finding; offsets stay put. */
function withoutComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, match => match.replace(/[^\n]/g, ' ')).replace(/(^|[^:'"`\\])\/\/[^\n]*/g, (match, lead) => lead + ' '.repeat(match.length - lead.length))
}

export function auditNavigation(file, source) {
  const allowlistKey = canonicalAllowlistAlias[file] ?? file
  if (navigationModules.includes(allowlistKey)) return []
  const code = withoutComments(source)
  const diagnostics = []
  for (const { rule, pattern, message } of rules) {
    const found = [...code.matchAll(pattern)]
    const allowed = navigationAllowlist[allowlistKey]?.[rule]?.count ?? 0
    if (found.length <= allowed) continue
    for (const match of found.slice(allowed)) {
      const before = code.slice(0, match.index)
      diagnostics.push({ file, line: before.split('\n').length, column: match.index - before.lastIndexOf('\n'), rule, message })
    }
  }
  return diagnostics
}

export function navigationPolicyFiles() {
  const legacy = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\0')
    .concat(officialCoreFiles())
    .filter(file => /^(?:app|components|hooks|lib)\//.test(file))
  const files = new Map()
  for (const file of [...officialRendererFiles(), ...legacy]) {
    if (!/\.[cm]?[jt]sx?$/.test(file) || /\.(?:test|spec|fixture)\./.test(file) || file.endsWith('.d.ts')) continue
    const source = uiPath(file)
    if (!files.has(source) && existsSync(source)) files.set(source, file)
  }
  return [...files.values()]
}

export function auditRepository() {
  return navigationPolicyFiles().flatMap(file => auditNavigation(file, readUi(file)))
}

/** Allowlisted counts that are now higher than the file needs: lower them so a new call cannot hide in the slack. */
export function staleAllowances() {
  const stale = []
  for (const [file, entries] of Object.entries(navigationAllowlist)) {
    if (unverifiable(file)) continue
    const code = uiExists(file) ? withoutComments(readUi(file)) : ''
    for (const [rule, { count }] of Object.entries(entries)) {
      const pattern = rules.find(item => item.rule === rule).pattern
      const found = [...code.matchAll(pattern)].length
      if (found < count) stale.push(`${file} ${rule}: allows ${count}, has ${found}`)
    }
  }
  return stale
}

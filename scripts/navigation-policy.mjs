// Browser history and hand-built workspace URLs are restricted to their named owners.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { officialRendererFiles } from './official-ui-tree.mjs'

export const navigationModules = ['lib/settings-navigation.ts']

/** file → rule → { count, reason } */
export const navigationAllowlist = {
  'app/api/desktop/finish/route.ts': { 'navigation/history': { count: 1, reason: 'inline script in the desktop sign-in hand-off page drops its one-time token from the address' } },
  'app/api/web/complete/route.ts': { 'navigation/history': { count: 1, reason: 'fixed web sign-in completion script removes its one-time code and state before notifying the same-origin opener' } },
  'lib/subscription-enrollment-binding-proof.ts': { 'navigation/history': { count: 1, reason: 'script in the subscription enrollment page drops its one-time proof from the address' } },
  'lib/subscription-enrollment-handoff.ts': { 'navigation/history': { count: 1, reason: 'script in the subscription hand-off page drops its one-time key from the address' } },
  'lib/auth-return.ts': { 'navigation/address': { count: 3, reason: 'validates where sign-in may return to; it accepts only these exact shapes' } },
  'lib/mobile-web-target.ts': { 'navigation/address': { count: 5, reason: 'validates where the phone app may open the web; it accepts only these exact shapes' } },
  'app/api/integrations/github/connect/route.ts': { 'navigation/address': { count: 1, reason: 'sign-in return to the GitHub app page (section=plugins&app=github)' } },
  'lib/github/connect-callback.ts': { 'navigation/address': { count: 1, reason: 'the GitHub app page (section=plugins&app=github) after its install callback' } },
}

const WORKSPACE_SECTIONS = 'coordinator|agent|plugins|suggestions|artifacts|all-issues|projects|team-home|team-issues|team-projects'
const PLACE_KEYS = 'group|session|team|project|artifact'
const rules = [
  { rule: 'navigation/history', pattern: /\bhistory\.(?:pushState|replaceState)\s*\(/g, message: '不要直接写浏览器历史：使用应用路由（R-82）。' },
  { rule: 'navigation/router', pattern: /\brouter\.(?:push|replace)\s*\(/g, message: '应用窗口内的跳转不用 router.push / replace：用 goTo，或从外部入口用 openAppLink（R-82）。' },
  // group / session / team / project / artifact also name other things in Settings and API links, so only an app-root link (`/?…`) or a searchParams write counts.
  { rule: 'navigation/address', pattern: new RegExp(String.raw`[?&](?:issue|bot|threads?)=(?!=)|searchParams\.(?:set|append)\(\s*['"](?:issue|bot|threads?|${PLACE_KEYS})['"]|[?&]section=(?:${WORKSPACE_SECTIONS})\b|searchParams\.(?:set|append)\(\s*['"]section['"]\s*,\s*['"](?:${WORKSPACE_SECTIONS})['"]|['"\x60]\/\?(?:[^'"\x60\s]*&)?(?:${PLACE_KEYS})=`, 'g'), message: '不要手拼工作区地址（?issue= / ?bot= / ?section= / /?group= …）：用 workspaceLink / workspaceSearch / goTo（R-82）。' },
]

/** Blanks comments so a doc line that names an address is not a finding; offsets stay put. */
function withoutComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, match => match.replace(/[^\n]/g, ' ')).replace(/(^|[^:'"`\\])\/\/[^\n]*/g, (match, lead) => lead + ' '.repeat(match.length - lead.length))
}

export function auditNavigation(file, source) {
  if (navigationModules.includes(file)) return []
  const code = withoutComments(source)
  const diagnostics = []
  for (const { rule, pattern, message } of rules) {
    const found = [...code.matchAll(pattern)]
    const allowed = navigationAllowlist[file]?.[rule]?.count ?? 0
    if (found.length <= allowed) continue
    for (const match of found.slice(allowed)) {
      const before = code.slice(0, match.index)
      diagnostics.push({ file, line: before.split('\n').length, column: match.index - before.lastIndexOf('\n'), rule, message })
    }
  }
  return diagnostics
}

export function navigationPolicyFiles() {
  return execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\0')
    .filter(file => /^(?:app|components|hooks|lib)\//.test(file))
    .concat(officialRendererFiles)
    .filter(file => /\.[cm]?[jt]sx?$/.test(file) && !/\.(?:test|spec|fixture)\./.test(file) && !file.endsWith('.d.ts') && existsSync(file))
}

export function auditRepository() {
  return navigationPolicyFiles().flatMap(file => auditNavigation(file, readFileSync(file, 'utf8')))
}

/** Allowlisted counts that are now higher than the file needs: lower them so a new call cannot hide in the slack. */
export function staleAllowances() {
  const stale = []
  for (const [file, entries] of Object.entries(navigationAllowlist)) {
    const code = existsSync(file) ? withoutComments(readFileSync(file, 'utf8')) : ''
    for (const [rule, { count }] of Object.entries(entries)) {
      const pattern = rules.find(item => item.rule === rule).pattern
      const found = [...code.matchAll(pattern)].length
      if (found < count) stale.push(`${file} ${rule}: allows ${count}, has ${found}`)
    }
  }
  return stale
}

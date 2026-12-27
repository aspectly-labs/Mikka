import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = new URL('..', import.meta.url).pathname
// The interface's components moved to the official UI checkout's core/ (decision 2026-11-24-1000); scan them there
// when it is mounted.
const ROOTS = ['lib', 'app', 'components', '.hosted-ui/core/components', 'workflows'].filter(dir => existsSync(join(root, dir)))
/** The legacy owner ceiling and the fold helper are the only readers of a head's policy columns. */
const POLICY_COLUMN_ALLOWED = new Set(['lib/operations/write-policy-store.ts', 'lib/coordinator/coordinator-bot.ts'])

function sourceFiles(dir) {
  const out = []
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const file = `${dir}/${entry.name}`
    if (entry.isDirectory()) out.push(...sourceFiles(file))
    else if (/\.(ts|tsx)$/.test(entry.name) && !/\.(test|spec)\.(ts|tsx)$/.test(entry.name)) out.push(file)
  }
  return out
}

const files = ROOTS.flatMap(sourceFiles)
const source = Object.fromEntries(files.map(file => [file, readFileSync(join(root, file), 'utf8')]))

test('no source still offers a per-Bot or per-worker permission layer', () => {
  for (const [file, text] of Object.entries(source)) {
    assert.doesNotMatch(text, /\bset_write_policy\b/, `${file} still accepts the per-Bot command`)
    assert.doesNotMatch(text, /view=write_policy\b/, `${file} still offers the per-Bot view`)
    assert.doesNotMatch(text, /resolveScopedWritePermission/, `${file} still merges a second layer`)
    if (!POLICY_COLUMN_ALLOWED.has(file) && text.includes('agent_kit_heads')) {
      for (const match of text.matchAll(/agent_kit_heads/g)) {
        const window = text.slice(Math.max(0, match.index - 240), match.index + 240)
        assert.doesNotMatch(window, /external_write_permissions|cli_run_policy/, `${file} still reads or writes a head policy column`)
      }
    }
  }
})

test('the retired 应用与运行权限 settings page and slot are gone', () => {
  for (const retired of [
    'components/settings/bot-permissions.tsx',
    'components/slots/settings-bot-permissions.tsx',
    'components/slots/settings-bot-permissions-contract.ts',
  ]) {
    assert.equal(existsSync(join(root, retired)), false, `${retired} still exists`)
  }
})

test('the browser gate takes the workspace layer only', () => {
  const visual = source['lib/cloud-computer/visual-contract.ts']
  assert.match(visual, /export function browserPermission\(effect: BrowserEffect, computer: 'allow'\|'deny', workspace: unknown\)/)
  const authority = source['lib/cloud-computer/browser-authority.ts']
  assert.doesNotMatch(authority, /agent_kit_heads/)
  assert.match(authority, /browserPermission\(effect,computer,workspace\)/)
})

test('every first-class write path reads the workspace app policy, not only the 允许使用的应用 block', async () => {
  const steps = source['workflows/coordinator/steps.ts']
  assert.match(steps, /writeAccountAction\(userId, action, input, accountId, botId \?\? null\)/)
  const store = source['lib/pending-action-store.ts']
  assert.match(store, /botId: string \| null = null/)
  const { COMPOSIO_ACTIONS, isApprovalAction } = await import('../lib/composio-actions.ts')
  const { WRITE_TOOL_APPS } = await import('../lib/app-policy/apps.ts')
  const { WRITE_ACTIONS } = await import('../lib/operations/write-schema.ts')
  const accountWrites = Object.keys(COMPOSIO_ACTIONS).filter(isApprovalAction)
  assert.deepEqual(Object.fromEntries(accountWrites.map(name => [name, COMPOSIO_ACTIONS[name].toolkit])), {
    send_email: 'gmail', create_calendar_event: 'googlecalendar', update_calendar_event: 'googlecalendar',
  })
  assert.deepEqual(Object.keys(WRITE_TOOL_APPS).sort(), [...WRITE_ACTIONS].sort())
})

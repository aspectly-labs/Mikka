import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { officialUiSkip } from '../../scripts/official-ui-requirement.mjs'
import { officialCheckout, resolveOfficialUiFile } from '../../scripts/official-ui-tree.mjs'

test('the chat reads on its live key, never on a timer', t => {
  const file = resolveOfficialUiFile([
    'routes/coordinator-chat.tsx',
    'features/coordinator/coordinator-chat.tsx',
    'web/components/coordinator/coordinator-chat.tsx',
  ])
  const missing = officialUiSkip(Boolean(file), 'MIKKA_UI_OVERLAY_DIR or .hosted-ui')
  if (missing) { t.skip(missing); return }
  const source = readFileSync(file!, 'utf8')
  assert.match(source, /useLiveKey\('bot_chat',/)
  assert.doesNotMatch(source, /refreshInterval/)
})

test('migrated lists use shared invalidation while the fallback interval remains one minute', t => {
  // Lists read on push only; the one-minute read is the live layer's fallback while its socket is down.
  assert.match(readFileSync('lib/live/channel.ts', 'utf8'), /export const LIVE_FALLBACK_MS = 60_000/)
  const missing = officialUiSkip(Boolean(officialCheckout), 'MIKKA_UI_OVERLAY_DIR or .hosted-ui')
  if (missing) { t.skip(missing); return }
  // The site's SWR defaults moved to the official UI checkout (shared/swr-defaults or legacy core/).
  const swrDefaults = resolveOfficialUiFile(['shared/swr-defaults.tsx', 'core/components/swr-defaults.tsx'])
  assert.ok(swrDefaults, 'missing swr-defaults.tsx in official UI checkout')
  assert.doesNotMatch(readFileSync(swrDefaults, 'utf8'), /POLL_MS|refreshInterval/)
  // Actual React + SWR tests in .hosted-ui/web/tests/scripts/use-live-lists.live.test.tsx cover
  // healthy silence beyond 60 s, push, foreground catch-up and owner changes.
  for (const [candidates, hooks] of [
    [['features/nav/bot-list.tsx', 'web/components/nav/bot-list.tsx'], ['useLiveBotChatList', 'useLiveGroupList']],
    [['routes/issue-workspace.tsx', 'features/workspace/issue-workspace.tsx', 'web/components/workspace/issue-workspace.tsx'], ['useLiveIssueList', 'useLiveThreadList', 'useLiveBotRoster', 'useLiveGroupList']],
    [['routes/board-page.tsx', 'features/tasks/board-page.tsx', 'web/components/workspace/board-page.tsx'], ['useLiveTaskRunList']],
  ] as const) {
    const file = resolveOfficialUiFile(candidates)
    assert.ok(file, `missing official UI file: ${candidates.join(' | ')}`)
    const source = readFileSync(file, 'utf8')
    for (const hook of hooks) assert.ok(source.includes(hook + '('), file + ': ' + hook)
    assert.doesNotMatch(source, /refreshInterval\s*:/, file)
  }
})

import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import test from 'node:test'
import { needsOfficialUi, officialCheckout } from '../../scripts/official-ui-tree.mjs'
import { LIVE_FALLBACK_MS } from '../live/channel'

test('the live channel fallback interval remains one minute', () => {
  assert.equal(LIVE_FALLBACK_MS, 60_000)
})

test('bot chat and issue threads invalidate only their own workspace queries', { skip: needsOfficialUi }, async () => {
  const file = join(officialCheckout!, 'packages/patterns/src/liveInvalidation.ts')
  const { shouldInvalidateWorkspaceQuery } = await import(pathToFileURL(file).href)
  const scope = 'owner'
  for (const [key, kind] of [['chat', 'bot_chat'], ['issueThreads', 'issue_threads']]) {
    const events = [{ kind, id: 'issue' }]
    assert.equal(shouldInvalidateWorkspaceQuery({ scope, events, queryKey: [scope, key, 'issue'] }), true)
    assert.equal(shouldInvalidateWorkspaceQuery({ scope, events, queryKey: ['other', key, 'issue'] }), false)
  }
})

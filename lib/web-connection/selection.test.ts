import assert from 'node:assert/strict'
import test from 'node:test'
import { selectedLiveURLAllowed } from './selection'

test('self-hosted live tickets cannot redirect capabilities to the cloud or a different origin', () => {
  const server = 'https://self.test/mikka'
  assert.equal(selectedLiveURLAllowed('wss://self.test/mikka/v1/live/id/socket', server), true)
  for (const url of ['wss://app.aspectlylabs.com/mikka/v1/live/id/socket', 'wss://self.test.evil.test/mikka/socket', 'ws://self.test/mikka/socket', 'wss://self.test/other/socket', 'wss://user:password@self.test/mikka/socket']) {
    assert.equal(selectedLiveURLAllowed(url, server), false, url)
  }
  assert.equal(selectedLiveURLAllowed('wss://official-gateway.test/live/socket', null), true)
})

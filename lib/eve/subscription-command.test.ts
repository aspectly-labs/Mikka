import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import type { AuthResult } from 'eve/channels/auth'
import { subscriptionCommand } from './subscription-command'

function mikkaAuth(subscriptionCommandValue: unknown): AuthResult {
  return {
    authenticator: 'mikka',
    principalType: 'user',
    principalId: 'fixture-owner',
    attributes: { subscriptionCommand: subscriptionCommandValue as string },
  }
}

test('subscriptionCommand returns null on malformed JSON without throwing SyntaxError', () => {
  assert.equal(subscriptionCommand(mikkaAuth('{not-valid-json')), null)
  assert.equal(subscriptionCommand(mikkaAuth('')), null)
  assert.equal(subscriptionCommand(mikkaAuth('undefined')), null)
})

test('subscriptionCommand returns null on schema mismatch, non-mikka auth, or non-string attribute', () => {
  assert.equal(subscriptionCommand(null), null)
  assert.equal(subscriptionCommand(undefined), null)
  assert.equal(subscriptionCommand({ authenticator: 'other', principalType: 'user', principalId: 'u', attributes: { subscriptionCommand: '{}' } }), null)
  assert.equal(subscriptionCommand(mikkaAuth(123)), null)
  assert.equal(subscriptionCommand(mikkaAuth(JSON.stringify({ rootRunId: 'not-a-uuid' }))), null)
})

test('subscriptionCommand parses valid subscription command JSON', () => {
  const payload = {
    rootRunId: randomUUID(),
    generation: randomUUID(),
    commandId: randomUUID(),
    calls: [{
      name: 'eve__subscribe' as const,
      input: { source: 'github', event: 'pull_request', input: { pr: 42 }, ttlMs: null },
    }],
  }
  assert.deepEqual(subscriptionCommand(mikkaAuth(JSON.stringify(payload))), payload)
})

import assert from 'node:assert/strict'
import test from 'node:test'
import { modelOrderSeedAction } from './seed-model-keys'

test('model-order seeding uses production writer changes for position zero', () => {
  const first = { harness: 'claude_code' as const, model: 'opaque-one', source: { kind: 'api_key' as const, keyId: 'key-1' } }
  assert.deepEqual(modelOrderSeedAction({ customized: false, preferredHarness: 'claude_code', entries: [
    { id: 'default-1', harness: 'claude_code', model: 'mikka-default', source: { kind: 'api_key', keyId: 'key-1' } },
  ] }, 'key-1', 'opaque-one'), { kind: 'add', entries: [first], at: 0 })

  assert.deepEqual(modelOrderSeedAction({ customized: false, preferredHarness: 'codex', entries: [
    { id: 'codex-default', harness: 'codex', model: 'mikka-default', source: { kind: 'api_key', keyId: 'key-1' } },
    { id: 'claude-default', harness: 'claude_code', model: 'mikka-default', source: { kind: 'api_key', keyId: 'key-1' } },
  ] }, 'key-1', 'opaque-one'), { kind: 'add', entries: [{ ...first, harness: 'codex' }], at: 0 })

  assert.deepEqual(modelOrderSeedAction({ customized: false, preferredHarness: 'claude_code', entries: [
    { id: 'codex-default', harness: 'codex', model: 'mikka-default', source: { kind: 'api_key', keyId: 'key-1' } },
    { id: 'claude-default', harness: 'claude_code', model: 'mikka-default', source: { kind: 'api_key', keyId: 'key-1' } },
    { id: 'first-existing', harness: 'claude_code', model: 'opaque-one', source: { kind: 'api_key', keyId: 'key-1' } },
  ] }, 'key-1', 'opaque-one'), { kind: 'reorder', ids: ['first-existing', 'codex-default', 'claude-default'] })

  assert.equal(modelOrderSeedAction({ customized: false, preferredHarness: 'claude_code', entries: [
    { id: 'first-existing', harness: 'claude_code', model: 'opaque-one', source: { kind: 'api_key', keyId: 'key-1' } },
    { id: 'claude-default', harness: 'claude_code', model: 'mikka-default', source: { kind: 'api_key', keyId: 'key-1' } },
  ] }, 'key-1', 'opaque-one'), null)
  assert.equal(modelOrderSeedAction({ customized: true, preferredHarness: 'claude_code', entries: [] }, 'key-1', 'opaque-one'), null)
})

import assert from 'node:assert/strict'
import test from 'node:test'
import { modelEnabled, reconcileSubscriptionModels } from './enabled-models-policy'

test('automatic subscription settings admit every reported id, including simultaneous releases', () => {
  const ids = ['claude-opus-4-5', 'claude-opus-4-6', 'gpt-6-luna', 'gpt-5-luna', 'new-family-2031']
  const state = reconcileSubscriptionModels(ids)
  assert.deepEqual(ids.filter(id => state.models[id].enabled), ids)
  assert.equal(state.autoEnable, true)
})

test('refresh restores automatic choices and keeps explicit toggles through absence', () => {
  const prior = reconcileSubscriptionModels(['gpt-5', 'pin', 'skip'])
  prior.models['gpt-5'].enabled = false
  prior.models.pin = { enabled: true, fresh: false, manual: true }
  prior.models.skip = { enabled: false, fresh: false, manual: true }
  const absent = reconcileSubscriptionModels(['gpt-6'], prior)
  const next = reconcileSubscriptionModels(['skip', 'gpt-5', 'pin', 'gpt-6'], absent)
  assert.equal(next.models['gpt-5'].enabled, true)
  assert.deepEqual(next.models.pin, prior.models.pin)
  assert.deepEqual(next.models.skip, prior.models.skip)
})

test('auto-enable off holds previous choices and new models remain off, including returning models', () => {
  const old = reconcileSubscriptionModels(['gpt-6-luna']); old.autoEnable = false
  const next = reconcileSubscriptionModels(['gpt-7-luna'], old)
  assert.equal(next.models['gpt-7-luna'].enabled, false)
  assert.equal(reconcileSubscriptionModels(['gpt-6-luna'], next).models['gpt-6-luna'].enabled, true)
  assert.equal(modelEnabled(null, 'legacy'), true)
})

test('subscription reconciliation preserves the last successful refresh time until the refresh writer stamps it', () => {
  const state = reconcileSubscriptionModels(['gpt-6-luna'])
  state.refreshedAt = '2026-11-07T12:00:00Z'
  assert.equal(reconcileSubscriptionModels(['gpt-6-luna', 'gpt-7-luna'], state).refreshedAt, state.refreshedAt)
})

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { normalizeThreadDelivery } from './thread-delivery'

test('compact submitted under Codex steer mode normalizes to queue for post-turn delivery', () => {
  assert.equal(normalizeThreadDelivery('steer', { kind: 'compact' }), 'queue')
  assert.equal(normalizeThreadDelivery('steer', { kind: 'compact', instructions: 'summarize API decisions' } as { kind: string }), 'queue')
})

test('non-compact controls and other delivery modes remain unchanged', () => {
  assert.equal(normalizeThreadDelivery('steer', undefined), 'steer')
  assert.equal(normalizeThreadDelivery('steer', null), 'steer')
  assert.equal(normalizeThreadDelivery('steer', { kind: 'client_composed' }), 'steer')
  assert.equal(normalizeThreadDelivery('steer', { kind: 'plan' }), 'steer')
  assert.equal(normalizeThreadDelivery('queue', { kind: 'compact' }), 'queue')
  assert.equal(normalizeThreadDelivery('interrupt', { kind: 'compact' }), 'interrupt')
  assert.equal(normalizeThreadDelivery('afterRun', { kind: 'compact' }), 'afterRun')
  assert.equal(normalizeThreadDelivery('version', { kind: 'compact' }), 'version')
  assert.equal(normalizeThreadDelivery(undefined, { kind: 'compact' }), undefined)
})

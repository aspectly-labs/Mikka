import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  DEFAULT_EXPIRING_SOON_WINDOW_MS,
  projectSubscriptionHealth,
  SUBSCRIPTION_HEALTH_ROUTES,
  summarizeSubscriptionHealth,
  type SubscriptionHealthInput,
} from './connection-health-contract'

const NOW = Date.parse('2026-12-06T20:00:00.000Z')

function baseInput(overrides: Partial<SubscriptionHealthInput> = {}): SubscriptionHealthInput {
  return {
    connectionId: 'conn-1',
    ownerId: 'alice',
    route: 'codex_cli',
    connectionState: 'connected',
    routeReady: true,
    bindingRevision: 2,
    connectionRevision: 2,
    expiresAt: new Date(NOW + 60 * 60_000).toISOString(),
    quotaStatus: 'available',
    ...overrides,
  }
}

test('projects healthy status for all 5 Mikka subscription paths without dropping any route', () => {
  assert.deepEqual(
    [...SUBSCRIPTION_HEALTH_ROUTES],
    ['codex_cli', 'claude_code_cli', 'codex_cpa', 'claude_cpa', 'openai_siwc'],
  )

  for (const route of SUBSCRIPTION_HEALTH_ROUTES) {
    const view = projectSubscriptionHealth(baseInput({ route }), { now: NOW })
    assert.equal(view.route, route)
    assert.equal(view.status, 'healthy')
    assert.equal(view.usable, true)
    assert.equal(view.needsReconnect, false)
    assert.equal(view.isExpired, false)
    assert.equal(view.isStaleBinding, false)
    assert.equal(view.action, 'none')
  }
})

test('detects expiring_soon, expired, acquire_expired, and stale binding transitions accurately', () => {
  const expiring = projectSubscriptionHealth(
    baseInput({
      route: 'claude_cpa',
      expiresAt: new Date(NOW + DEFAULT_EXPIRING_SOON_WINDOW_MS - 1_000).toISOString(),
    }),
    { now: NOW },
  )
  assert.equal(expiring.status, 'expiring_soon')
  assert.equal(expiring.usable, true)
  assert.equal(expiring.isExpired, false)

  const expired = projectSubscriptionHealth(
    baseInput({
      route: 'openai_siwc',
      expiresAt: new Date(NOW - 5_000).toISOString(),
    }),
    { now: NOW },
  )
  assert.equal(expired.status, 'reconnect_required')
  assert.equal(expired.usable, false)
  assert.equal(expired.needsReconnect, true)
  assert.equal(expired.isExpired, true)
  assert.equal(expired.action, 'reconnect')

  const acquireExpired = projectSubscriptionHealth(
    baseInput({
      connectionState: 'pending',
      lastErrorCode: 'acquire_expired',
      expiresAt: new Date(NOW + 30_000).toISOString(),
    }),
    { now: NOW },
  )
  assert.equal(acquireExpired.status, 'reconnect_required')
  assert.equal(acquireExpired.isExpired, true)
  assert.equal(acquireExpired.action, 'reconnect')

  const stale = projectSubscriptionHealth(
    baseInput({ bindingRevision: 1, connectionRevision: 3 }),
    { now: NOW },
  )
  assert.equal(stale.status, 'reconnect_required')
  assert.equal(stale.isStaleBinding, true)
  assert.equal(stale.needsReconnect, true)
  assert.equal(stale.action, 'reconnect')
})

test('projects disconnected, paused, pending_auth, refreshing, unavailable, and quota_exhausted states', () => {
  assert.equal(
    projectSubscriptionHealth(baseInput({ connectionState: 'disconnected' }), { now: NOW }).status,
    'disconnected',
  )
  assert.equal(
    projectSubscriptionHealth(baseInput({ paused: true }), { now: NOW }).action,
    'unpause',
  )
  assert.equal(
    projectSubscriptionHealth(baseInput({ connectionState: 'pending' }), { now: NOW }).action,
    'resume_sign_in',
  )
  assert.equal(
    projectSubscriptionHealth(baseInput({ connectionState: 'refreshing' }), { now: NOW }).status,
    'refreshing',
  )
  assert.equal(
    projectSubscriptionHealth(baseInput({ connectionState: 'publication_pending' }), { now: NOW }).status,
    'refreshing',
  )
  assert.equal(
    projectSubscriptionHealth(baseInput({ routeReady: false }), { now: NOW }).status,
    'unavailable',
  )

  const resetsAt = new Date(NOW + 3_600_000).toISOString()
  const exhausted = projectSubscriptionHealth(
    baseInput({ quotaStatus: 'exhausted', quotaResetsAt: resetsAt }),
    { now: NOW },
  )
  assert.equal(exhausted.status, 'quota_exhausted')
  assert.equal(exhausted.usable, false)
  assert.equal(exhausted.action, 'wait_quota_reset')
  assert.equal(exhausted.quotaResetsAt, resetsAt)
})

test('summarizes health with strict viewer owner isolation across all 5 routes', () => {
  const summary = summarizeSubscriptionHealth(
    [
      baseInput({ connectionId: 'c1', ownerId: 'alice', route: 'openai_siwc' }),
      baseInput({ connectionId: 'c2', ownerId: 'alice', route: 'claude_code_cli', connectionState: 'disconnected' }),
      baseInput({ connectionId: 'c3', ownerId: 'bob', route: 'codex_cpa' }),
    ],
    { viewerOwnerId: 'alice', now: NOW },
  )
  assert.equal(summary.total, 2)
  assert.equal(summary.usableCount, 1)
  assert.equal(summary.needsReconnectCount, 1)
  assert.deepEqual(summary.routesCovered, ['claude_code_cli', 'openai_siwc'])
  assert.ok(summary.items.every((item) => item.ownerId === 'alice'))
})

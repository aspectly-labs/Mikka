import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  assertAuditEventSecretFree,
  buildSubscriptionAuditEvent,
  containsSecretLikeContent,
  filterSubscriptionAuditTrail,
  SUBSCRIPTION_AUDIT_ROUTES,
  SubscriptionAuditError,
} from './audit-trail-contract'

test('builds sanitized audit events across all 5 Mikka subscription paths and strips tokens/secrets', () => {
  assert.deepEqual(
    [...SUBSCRIPTION_AUDIT_ROUTES],
    ['codex_cli', 'claude_code_cli', 'codex_cpa', 'claude_cpa', 'openai_siwc'],
  )

  for (const route of SUBSCRIPTION_AUDIT_ROUTES) {
    const event = buildSubscriptionAuditEvent({
      eventId: `evt-${route}`,
      kind: 'subscription.connected',
      route,
      connectionId: 'conn-1',
      ownerId: 'alice',
      actorKind: 'owner',
      actorUserId: 'alice',
      revision: 1,
      occurredAt: '2026-12-06T20:00:00.000Z',
      metadata: {
        plan: 'pro',
        flow: 'device_code',
        previousRevision: 0,
        accessToken: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturevalue123',
        refresh_token: 'rt_super_secret_value',
        authorization: 'Bearer sk-secret1234567890abcd',
        reasonCode: 'Bearer sk-should-also-be-stripped',
        nested: { secret: 'nope' },
      },
    })

    assert.equal(event.route, route)
    assert.equal(event.sanitized, true)
    assert.deepEqual(event.metadata, { plan: 'pro', flow: 'device_code', previousRevision: 0 })
    assert.equal(event.strippedFieldCount, 5)
    assert.doesNotThrow(() => assertAuditEventSecretFree(event))
  }
})

test('detects secret-like values and rejects cross-member owner actors or invalid inputs', () => {
  assert.equal(containsSecretLikeContent('Bearer sk-1234567890abcdef'), true)
  assert.equal(containsSecretLikeContent('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.abcdef123456'), true)
  assert.equal(containsSecretLikeContent('device_code'), false)

  assert.throws(
    () =>
      buildSubscriptionAuditEvent({
        eventId: 'evt-cross',
        kind: 'subscription.rotated',
        route: 'claude_cpa',
        connectionId: 'conn-1',
        ownerId: 'alice',
        actorKind: 'owner',
        actorUserId: 'bob',
        revision: 2,
        occurredAt: '2026-12-06T20:00:00.000Z',
      }),
    (err: unknown) =>
      err instanceof SubscriptionAuditError && err.code === 'CROSS_MEMBER_AUDIT_FORBIDDEN',
  )

  assert.throws(
    () =>
      buildSubscriptionAuditEvent({
        eventId: 'evt-bad-rev',
        kind: 'subscription.disconnected',
        route: 'openai_siwc',
        connectionId: 'conn-1',
        ownerId: 'alice',
        actorKind: 'owner',
        actorUserId: 'alice',
        revision: 0,
        occurredAt: '2026-12-06T20:00:00.000Z',
      }),
    (err: unknown) => err instanceof SubscriptionAuditError && err.code === 'INVALID_AUDIT_EVENT',
  )
})

test('supports system-initiated revocation and strictly isolates audit trail reads to viewerOwnerId', () => {
  const older = buildSubscriptionAuditEvent({
    eventId: 'evt-1',
    kind: 'subscription.connected',
    route: 'codex_cli',
    connectionId: 'conn-a',
    ownerId: 'alice',
    actorKind: 'owner',
    actorUserId: 'alice',
    revision: 1,
    occurredAt: '2026-12-06T19:00:00.000Z',
  })
  const newer = buildSubscriptionAuditEvent({
    eventId: 'evt-2',
    kind: 'subscription.revoked',
    route: 'codex_cli',
    connectionId: 'conn-a',
    ownerId: 'alice',
    actorKind: 'system',
    actorUserId: 'ignored-system-actor',
    revision: 2,
    occurredAt: '2026-12-06T20:00:00.000Z',
    metadata: { reasonCode: 'provider_revoked' },
  })
  const bobs = buildSubscriptionAuditEvent({
    eventId: 'evt-3',
    kind: 'subscription.connected',
    route: 'claude_code_cli',
    connectionId: 'conn-b',
    ownerId: 'bob',
    actorKind: 'owner',
    actorUserId: 'bob',
    revision: 1,
    occurredAt: '2026-12-06T20:30:00.000Z',
  })

  assert.equal(newer.actorUserId, null)
  const aliceTrail = filterSubscriptionAuditTrail([older, bobs, newer], 'alice')
  assert.deepEqual(
    aliceTrail.map((e) => e.eventId),
    ['evt-2', 'evt-1'],
  )
  assert.deepEqual(filterSubscriptionAuditTrail([older, bobs, newer], '   '), [])
})

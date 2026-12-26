import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildThreadNotificationDedupKey,
  evaluateThreadNotification,
  getThreadNotificationPolicy,
  THREAD_NOTIFICATION_DEDUP_PREFIX,
} from './notification-routing-contract'

const NOW = 1_700_000_000_000

test('6-state notification policy notifies only on needs_you, blocked, and done', () => {
  assert.equal(getThreadNotificationPolicy('needs_you').notify, true)
  assert.equal(getThreadNotificationPolicy('needs_you').priority, 'urgent')
  assert.equal(getThreadNotificationPolicy('blocked').notify, true)
  assert.equal(getThreadNotificationPolicy('blocked').priority, 'urgent')
  assert.equal(getThreadNotificationPolicy('done').notify, true)
  assert.equal(getThreadNotificationPolicy('done').priority, 'normal')

  for (const silent of ['working', 'waiting', 'archived'] as const) {
    assert.equal(getThreadNotificationPolicy(silent).notify, false)
    assert.equal(getThreadNotificationPolicy(silent).priority, 'silent')
    assert.deepEqual(getThreadNotificationPolicy(silent).defaultChannels, [])
  }
})

test('delivers actionable needs_you/blocked/done transitions with deterministic dedupeKey and no Run/Task coupling', () => {
  const res = evaluateThreadNotification({
    workspaceId: 'ws-1',
    recipientUserId: 'user-1',
    threadId: 'thread-1',
    fromStatus: 'working',
    toStatus: 'needs_you',
    transitionEpoch: 'rev-42',
    nowMs: NOW,
  })

  assert.equal(res.action, 'deliver')
  if (res.action === 'deliver') {
    assert.equal(res.priority, 'urgent')
    assert.equal(res.requiresTask, false)
    assert.equal(res.exposesRun, false)
    assert.ok(res.dedupeKey.startsWith(THREAD_NOTIFICATION_DEDUP_PREFIX))
    assert.deepEqual(res.channels, ['in_app', 'desktop_push', 'mobile_push', 'telegram'])

    const duplicate = evaluateThreadNotification({
      workspaceId: 'ws-1',
      recipientUserId: 'user-1',
      threadId: 'thread-1',
      fromStatus: 'working',
      toStatus: 'needs_you',
      transitionEpoch: 'rev-42',
      nowMs: NOW + 1_000,
      existingDedupKey: res.dedupeKey,
    })
    assert.equal(duplicate.action, 'suppress')
    if (duplicate.action === 'suppress') assert.equal(duplicate.reason, 'duplicate_notification')
  }
})

test('suppresses non-notifying statuses, unchanged transitions, muted threads, active viewers, and non-urgent cooldowns', () => {
  const base = {
    workspaceId: 'ws-1',
    recipientUserId: 'user-1',
    threadId: 'thread-1',
    fromStatus: 'working' as const,
    toStatus: 'done' as const,
    transitionEpoch: 'rev-1',
    nowMs: NOW,
  }

  const working = evaluateThreadNotification({ ...base, toStatus: 'working' })
  assert.equal(working.action === 'suppress' && working.reason, 'non_notifying_status')

  const unchanged = evaluateThreadNotification({ ...base, fromStatus: 'done', toStatus: 'done' })
  assert.equal(unchanged.action === 'suppress' && unchanged.reason, 'unchanged_status')

  const muted = evaluateThreadNotification({ ...base, muted: true })
  assert.equal(muted.action === 'suppress' && muted.reason, 'muted')

  const viewing = evaluateThreadNotification({ ...base, recipientViewingThread: true })
  assert.equal(viewing.action === 'suppress' && viewing.reason, 'recipient_active_in_thread')

  const cooldown = evaluateThreadNotification({
    ...base,
    lastNotifiedAtMs: NOW - 10_000,
    cooldownMs: 60_000,
  })
  assert.equal(cooldown.action === 'suppress' && cooldown.reason, 'cooldown_active')

  // Urgent transitions (`needs_you`) bypass routine cooldown
  const urgentDuringCooldown = evaluateThreadNotification({
    ...base,
    toStatus: 'needs_you',
    lastNotifiedAtMs: NOW - 10_000,
    cooldownMs: 60_000,
  })
  assert.equal(urgentDuringCooldown.action, 'deliver')
})

test('quiet hours restrict delivery to in_app unless urgentBypassQuietHours is enabled', () => {
  const quiet = evaluateThreadNotification({
    workspaceId: 'ws-1',
    recipientUserId: 'user-1',
    threadId: 'thread-1',
    fromStatus: 'working',
    toStatus: 'needs_you',
    transitionEpoch: 'rev-9',
    nowMs: NOW,
    inQuietHours: true,
    urgentBypassQuietHours: false,
  })
  assert.equal(quiet.action, 'deliver')
  if (quiet.action === 'deliver') {
    assert.equal(quiet.quietHoursApplied, true)
    assert.deepEqual(quiet.channels, ['in_app'])
  }

  const bypass = evaluateThreadNotification({
    workspaceId: 'ws-1',
    recipientUserId: 'user-1',
    threadId: 'thread-1',
    fromStatus: 'working',
    toStatus: 'needs_you',
    transitionEpoch: 'rev-10',
    nowMs: NOW,
    inQuietHours: true,
    urgentBypassQuietHours: true,
  })
  assert.equal(bypass.action, 'deliver')
  if (bypass.action === 'deliver') {
    assert.equal(bypass.quietHoursApplied, false)
    assert.deepEqual(bypass.channels, ['in_app', 'desktop_push', 'mobile_push', 'telegram'])
  }

  const noChannels = evaluateThreadNotification({
    workspaceId: 'ws-1',
    recipientUserId: 'user-1',
    threadId: 'thread-1',
    fromStatus: 'working',
    toStatus: 'done',
    transitionEpoch: 'rev-11',
    nowMs: NOW,
    enabledChannels: ['telegram'],
  })
  assert.equal(noChannels.action === 'suppress' && noChannels.reason, 'no_enabled_channels')
})

test('buildThreadNotificationDedupKey is deterministic and evaluateThreadNotification fails closed on invalid input', () => {
  const k1 = buildThreadNotificationDedupKey({
    recipientUserId: 'u-1',
    threadId: 't-1',
    toStatus: 'blocked',
    transitionEpoch: 'e-1',
  })
  const k2 = buildThreadNotificationDedupKey({
    recipientUserId: ' u-1 ',
    threadId: 't-1',
    toStatus: 'blocked',
    transitionEpoch: 'e-1',
  })
  assert.equal(k1, k2)

  const invalid = evaluateThreadNotification({ threadId: '', toStatus: 'invalid_status' })
  assert.equal(invalid.action === 'suppress' && invalid.reason, 'invalid_input')
})

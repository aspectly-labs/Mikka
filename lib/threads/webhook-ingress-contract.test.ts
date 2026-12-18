import assert from 'node:assert/strict'
import test from 'node:test'
import {
  evaluateWebhookIngressReplay,
  MAX_WEBHOOK_EXCERPT_CHARS,
  normalizeWebhookThreadIngress,
  WEBHOOK_INGRESS_DEDUP_PREFIX,
  WEBHOOK_INGRESS_PROVIDERS,
} from './webhook-ingress-contract'

const NOW = 1_700_000_000_000

test('normalizes GitHub, Slack, Linear, and Telegram deliveries into Thread-first events with zero implicit Task', () => {
  assert.deepEqual([...WEBHOOK_INGRESS_PROVIDERS], ['github', 'slack', 'linear', 'telegram'])

  const gh = normalizeWebhookThreadIngress({
    provider: 'github',
    workspaceId: 'ws-1',
    botId: 'bot-1',
    environmentId: 'env-1',
    threadMode: 'new_thread',
    signatureVerified: true,
    receivedAtMs: NOW,
    repository: 'Aspectly-Labs/Mikka',
    eventName: 'pull_request',
    deliveryId: 'gh-del-1',
    actorName: 'alex',
    subject: 'PR #4104 opened',
    excerpt: 'x'.repeat(MAX_WEBHOOK_EXCERPT_CHARS + 500),
  })
  assert.equal(gh.ok, true)
  if (gh.ok) {
    assert.ok(gh.event.dedupeKey.startsWith(`${WEBHOOK_INGRESS_DEDUP_PREFIX}github:`))
    assert.equal(gh.event.createsImplicitTask, false)
    assert.equal(gh.event.exposesRun, false)
    assert.equal(gh.event.payloadTrust, 'untrusted_external_data')
    assert.equal(gh.event.summary.length, MAX_WEBHOOK_EXCERPT_CHARS)
  }

  const slack = normalizeWebhookThreadIngress({
    provider: 'slack',
    workspaceId: 'ws-1',
    threadMode: 'reuse_thread',
    targetThreadId: 'thread-pinned',
    targetThreadEnvironmentId: 'env-1',
    signatureVerified: true,
    receivedAtMs: NOW,
    teamId: 'T123',
    channelId: 'C456',
    eventId: 'Ev789',
    actorName: 'alex',
    text: 'Check staging deploy',
  })
  assert.equal(slack.ok, true)
  if (slack.ok) {
    assert.equal(slack.event.targetThreadId, 'thread-pinned')
    assert.equal(slack.event.createsImplicitTask, false)
  }

  const linear = normalizeWebhookThreadIngress({
    provider: 'linear',
    workspaceId: 'ws-1',
    threadMode: 'new_thread',
    signatureVerified: true,
    receivedAtMs: NOW,
    organizationId: 'org-1',
    webhookId: 'wh-1',
    deliveryId: 'lin-del-1',
    entityType: 'Issue',
    entityId: 'ENG-42',
    action: 'create',
    actorName: 'alex',
    summary: 'Fix auth retry',
  })
  assert.equal(linear.ok, true)

  const telegram = normalizeWebhookThreadIngress({
    provider: 'telegram',
    workspaceId: 'ws-1',
    threadMode: 'reuse_thread',
    targetThreadId: 'thread-tg',
    signatureVerified: true,
    receivedAtMs: NOW,
    chatId: 'chat-100',
    messageId: 42,
    senderUserId: 'tg-user-1',
    text: 'Status update?',
  })
  assert.equal(telegram.ok, true)
})

test('fails closed on unverified signatures, bot self-loops, missing reuse target, env drift, and forbidden fields', () => {
  const unverified = normalizeWebhookThreadIngress({
    provider: 'telegram',
    workspaceId: 'ws-1',
    threadMode: 'new_thread',
    signatureVerified: false,
    receivedAtMs: NOW,
    chatId: 'chat-1',
    messageId: 1,
    senderUserId: 'u-1',
    text: 'hello',
  })
  assert.equal(!unverified.ok && unverified.code, 'unverified_signature')

  const botLoop = normalizeWebhookThreadIngress({
    provider: 'github',
    workspaceId: 'ws-1',
    threadMode: 'new_thread',
    signatureVerified: true,
    receivedAtMs: NOW,
    repository: 'o/r',
    eventName: 'issue_comment',
    deliveryId: 'd-1',
    senderType: 'Bot',
    actorName: 'mikka-bot',
    subject: 'Auto comment',
  })
  assert.equal(!botLoop.ok && botLoop.code, 'ignored_self_bot_event')

  const missingDelivery = normalizeWebhookThreadIngress({
    provider: 'github',
    workspaceId: 'ws-1',
    threadMode: 'new_thread',
    signatureVerified: true,
    receivedAtMs: NOW,
    repository: 'o/r',
    eventName: 'push',
    actorName: 'alex',
    subject: 'Push to main',
  })
  assert.equal(!missingDelivery.ok && missingDelivery.code, 'missing_delivery_identity')

  const missingTarget = normalizeWebhookThreadIngress({
    provider: 'slack',
    workspaceId: 'ws-1',
    threadMode: 'reuse_thread',
    signatureVerified: true,
    receivedAtMs: NOW,
    teamId: 'T1',
    channelId: 'C1',
    eventId: 'E1',
    actorName: 'alex',
    text: 'ping',
  })
  assert.equal(!missingTarget.ok && missingTarget.code, 'target_thread_required')

  const envDrift = normalizeWebhookThreadIngress({
    provider: 'slack',
    workspaceId: 'ws-1',
    environmentId: 'env-a',
    targetThreadId: 'thread-1',
    targetThreadEnvironmentId: 'env-b',
    threadMode: 'reuse_thread',
    signatureVerified: true,
    receivedAtMs: NOW,
    teamId: 'T1',
    channelId: 'C1',
    eventId: 'E1',
    actorName: 'alex',
    text: 'ping',
  })
  assert.equal(!envDrift.ok && envDrift.code, 'environment_mismatch')

  // Rejects legacy implicit task creation or runId fields
  const forbiddenField = normalizeWebhookThreadIngress({
    provider: 'telegram',
    workspaceId: 'ws-1',
    threadMode: 'new_thread',
    signatureVerified: true,
    receivedAtMs: NOW,
    chatId: 'chat-1',
    messageId: 2,
    senderUserId: 'u-1',
    text: 'hi',
    createTask: true,
  })
  assert.equal(!forbiddenField.ok && forbiddenField.code, 'invalid_input')
})

test('evaluateWebhookIngressReplay suppresses identical redeliveries and rejects payload/workspace conflicts', () => {
  const normalized = normalizeWebhookThreadIngress({
    provider: 'telegram',
    workspaceId: 'ws-1',
    threadMode: 'new_thread',
    signatureVerified: true,
    receivedAtMs: NOW,
    chatId: 'chat-1',
    messageId: 77,
    senderUserId: 'u-1',
    text: 'Deploy status',
  })
  assert.equal(normalized.ok, true)
  if (!normalized.ok) return

  assert.deepEqual(evaluateWebhookIngressReplay(normalized.event, null), {
    action: 'accept_and_route',
    reason: 'new_delivery',
  })

  assert.deepEqual(
    evaluateWebhookIngressReplay(normalized.event, {
      workspaceId: normalized.event.workspaceId,
      dedupeKey: normalized.event.dedupeKey,
      payloadFingerprint: normalized.event.payloadFingerprint,
    }),
    { action: 'suppress_duplicate', reason: 'duplicate_delivery' },
  )

  assert.deepEqual(
    evaluateWebhookIngressReplay(normalized.event, {
      workspaceId: normalized.event.workspaceId,
      dedupeKey: normalized.event.dedupeKey,
      payloadFingerprint: 'f'.repeat(64),
    }),
    { action: 'reject_conflict', reason: 'payload_or_workspace_mismatch' },
  )
})

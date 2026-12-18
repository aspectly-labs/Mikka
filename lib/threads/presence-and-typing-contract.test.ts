import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildThreadPresenceChannelKey,
  DEFAULT_THINKING_TTL_MS,
  DEFAULT_TYPING_TTL_MS,
  mergeThreadPresenceSignal,
  projectActiveThreadPresence,
  THREAD_PRESENCE_CHANNEL_PREFIX,
  type ThreadPresenceEntry,
} from './presence-and-typing-contract'

const SCOPE = { workspaceId: 'ws-1', threadId: 'thread-1' }
const NOW = 1_700_000_000_000

test('buildThreadPresenceChannelKey enforces safe scope identifiers without delimiter spoofing', () => {
  assert.equal(
    buildThreadPresenceChannelKey(SCOPE),
    `${THREAD_PRESENCE_CHANNEL_PREFIX}ws-1:thread-1`,
  )
  assert.equal(buildThreadPresenceChannelKey({ workspaceId: 'ws:1', threadId: 'thread-1' }), null)
  assert.equal(buildThreadPresenceChannelKey({ workspaceId: 'ws-1', threadId: 'thread 1' }), null)
  assert.equal(buildThreadPresenceChannelKey({ workspaceId: '', threadId: 'thread-1' }), null)
})

test('mergeThreadPresenceSignal enforces (workspaceId, threadId) isolation and rejects runId leakage', () => {
  const wrongWorkspace = mergeThreadPresenceSignal(SCOPE, [], {
    workspaceId: 'ws-other',
    threadId: 'thread-1',
    participantId: 'user-1',
    participantKind: 'human',
    displayName: 'Alex',
    activity: 'typing',
    updatedAtMs: NOW,
  })
  assert.equal(wrongWorkspace.ok, false)
  if (!wrongWorkspace.ok) assert.equal(wrongWorkspace.code, 'cross_scope_rejected')

  const wrongThread = mergeThreadPresenceSignal(SCOPE, [], {
    workspaceId: 'ws-1',
    threadId: 'thread-other',
    participantId: 'user-1',
    participantKind: 'human',
    displayName: 'Alex',
    activity: 'typing',
    updatedAtMs: NOW,
  })
  assert.equal(wrongThread.ok, false)
  if (!wrongThread.ok) assert.equal(wrongThread.code, 'cross_scope_rejected')

  const leakedRunId = mergeThreadPresenceSignal(SCOPE, [], {
    workspaceId: 'ws-1',
    threadId: 'thread-1',
    participantId: 'bot-1',
    participantKind: 'bot',
    displayName: 'Backend',
    activity: 'thinking',
    updatedAtMs: NOW,
    runId: 'run-secret-123',
  })
  assert.equal(leakedRunId.ok, false)
  if (!leakedRunId.ok) assert.equal(leakedRunId.code, 'invalid_signal')
})

test('handles TTL expiry, out-of-order stale updates, explicit idle/clear, and push-only nextExpiryAtMs', () => {
  let entries: readonly ThreadPresenceEntry[] = []

  const humanTyping = mergeThreadPresenceSignal(SCOPE, entries, {
    workspaceId: 'ws-1',
    threadId: 'thread-1',
    participantId: 'user-b',
    participantKind: 'human',
    displayName: 'Alex',
    activity: 'typing',
    updatedAtMs: NOW,
  })
  assert.equal(humanTyping.ok, true)
  entries = humanTyping.entries

  const botThinking = mergeThreadPresenceSignal(SCOPE, entries, {
    workspaceId: 'ws-1',
    threadId: 'thread-1',
    participantId: 'bot-a',
    participantKind: 'bot',
    displayName: 'Backend',
    activity: 'thinking',
    updatedAtMs: NOW + 1_000,
  })
  assert.equal(botThinking.ok, true)
  entries = botThinking.entries

  // Out-of-order stale update must be ignored
  const stale = mergeThreadPresenceSignal(SCOPE, entries, {
    workspaceId: 'ws-1',
    threadId: 'thread-1',
    participantId: 'user-b',
    participantKind: 'human',
    displayName: 'Alex',
    activity: 'idle',
    updatedAtMs: NOW - 500,
  })
  assert.equal(stale.ok, true)
  if (stale.ok) assert.equal(stale.status, 'ignored_stale')

  const activeNow = projectActiveThreadPresence(SCOPE, entries, NOW + 2_000)
  assert.equal(activeNow.transport, 'live_push')
  assert.equal(activeNow.pollingAllowed, false)
  assert.equal(activeNow.exposesRun, false)
  assert.deepEqual(activeNow.viewers.map(v => v.participantId), ['bot-a', 'user-b'])
  assert.deepEqual(activeNow.typingHumans.map(v => v.participantId), ['user-b'])
  assert.deepEqual(activeNow.activeAgents.map(v => v.participantId), ['bot-a'])
  assert.equal(activeNow.nextExpiryAtMs, NOW + DEFAULT_TYPING_TTL_MS)

  // After typing TTL expires, human drops while bot thinking stays active
  const afterTypingExpires = projectActiveThreadPresence(SCOPE, entries, NOW + DEFAULT_TYPING_TTL_MS)
  assert.deepEqual(afterTypingExpires.typingHumans, [])
  assert.deepEqual(afterTypingExpires.activeAgents.map(v => v.participantId), ['bot-a'])
  assert.equal(afterTypingExpires.nextExpiryAtMs, NOW + 1_000 + DEFAULT_THINKING_TTL_MS)

  // Explicit clear removes bot immediately
  const cleared = mergeThreadPresenceSignal(SCOPE, entries, {
    workspaceId: 'ws-1',
    threadId: 'thread-1',
    participantId: 'bot-a',
    participantKind: 'bot',
    displayName: 'Backend',
    activity: 'idle',
    updatedAtMs: NOW + 3_000,
    clear: true,
  })
  assert.equal(cleared.ok, true)
  if (cleared.ok) assert.equal(cleared.status, 'removed')
  const afterClear = projectActiveThreadPresence(SCOPE, cleared.entries, NOW + DEFAULT_TYPING_TTL_MS)
  assert.deepEqual(afterClear.viewers, [])
  assert.equal(afterClear.nextExpiryAtMs, null)
})

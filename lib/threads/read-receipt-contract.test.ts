import assert from 'node:assert/strict'
import test from 'node:test'
import {
  advanceReadCursor,
  buildReadReceiptKey,
  projectThreadUnreadState,
  summarizeWorkspaceUnreadCounts,
  THREAD_READ_RECEIPT_KEY_PREFIX,
} from './read-receipt-contract'

const SCOPE = { workspaceId: 'ws-1', threadId: 'thread-1', viewerId: 'user-1' }
const NOW = 1_700_000_000_000

test('buildReadReceiptKey isolates (workspaceId, threadId, viewerId) and blocks delimiter spoofing', () => {
  assert.equal(
    buildReadReceiptKey(SCOPE),
    `${THREAD_READ_RECEIPT_KEY_PREFIX}ws-1:thread-1:user-1`,
  )
  assert.equal(buildReadReceiptKey({ workspaceId: 'ws:1', threadId: 't-1', viewerId: 'u-1' }), null)
  assert.equal(buildReadReceiptKey({ workspaceId: 'ws-1', threadId: 't-1', viewerId: '' }), null)
})

test('advanceReadCursor advances monotonically, ignores regressions, and enforces scope + head bounds', () => {
  const first = advanceReadCursor(null, {
    ...SCOPE,
    requestedReadSeq: 10,
    latestThreadSeq: 12,
    nowMs: NOW,
  })
  assert.equal(first.ok, true)
  if (!first.ok) return
  assert.equal(first.status, 'advanced')
  assert.equal(first.cursor.lastReadSeq, 10)
  assert.equal(first.pollingAllowed, false)
  assert.equal(first.exposesRun, false)

  // Out-of-order replay with smaller seq must never regress cursor
  const regression = advanceReadCursor(first.cursor, {
    ...SCOPE,
    requestedReadSeq: 7,
    latestThreadSeq: 12,
    nowMs: NOW + 1_000,
  })
  assert.equal(regression.ok, true)
  if (regression.ok) {
    assert.equal(regression.status, 'unchanged_monotonic')
    assert.equal(regression.cursor.lastReadSeq, 10)
  }

  // Ahead of thread head fails closed by default
  const ahead = advanceReadCursor(first.cursor, {
    ...SCOPE,
    requestedReadSeq: 20,
    latestThreadSeq: 12,
    nowMs: NOW + 2_000,
  })
  assert.equal(ahead.ok, false)
  if (!ahead.ok) assert.equal(ahead.code, 'seq_ahead_of_thread_head')

  // Clamping advances safely to latestThreadSeq
  const clamped = advanceReadCursor(first.cursor, {
    ...SCOPE,
    requestedReadSeq: 20,
    latestThreadSeq: 12,
    nowMs: NOW + 2_000,
    clampToLatestSeq: true,
  })
  assert.equal(clamped.ok, true)
  if (clamped.ok) assert.equal(clamped.cursor.lastReadSeq, 12)

  // Cross-viewer / cross-thread mismatch fails closed
  const wrongViewer = advanceReadCursor(first.cursor, {
    ...SCOPE,
    viewerId: 'user-2',
    requestedReadSeq: 11,
    latestThreadSeq: 12,
    nowMs: NOW + 3_000,
  })
  assert.equal(wrongViewer.ok, false)
  if (!wrongViewer.ok) assert.equal(wrongViewer.code, 'cross_scope_rejected')

  // Rejects leaked internal runId field
  const leakedRunId = advanceReadCursor(first.cursor, {
    ...SCOPE,
    requestedReadSeq: 11,
    latestThreadSeq: 12,
    nowMs: NOW + 3_000,
    runId: 'run-internal-99',
  })
  assert.equal(leakedRunId.ok, false)
  if (!leakedRunId.ok) assert.equal(leakedRunId.code, 'invalid_input')
})

test('projectThreadUnreadState excludes self-authored and hidden rows and finds firstUnreadSeq', () => {
  const projection = projectThreadUnreadState(SCOPE, 3, [
    { seq: 1, authorId: 'bot-1' },
    { seq: 3, authorId: 'bot-1' },
    { seq: 4, authorId: 'user-1' }, // viewer's own message
    { seq: 5, authorId: 'bot-1', hidden: true }, // hidden/deduped event line
    { seq: 6, authorId: 'bot-1' },
    { seq: 7, authorId: 'bot-2', mentionsViewer: true },
  ])

  assert.equal(projection.latestThreadSeq, 7)
  assert.equal(projection.unreadCount, 2)
  assert.equal(projection.firstUnreadSeq, 6)
  assert.equal(projection.hasUnreadMentions, true)
  assert.equal(projection.pollingAllowed, false)
  assert.equal(projection.exposesRun, false)
})

test('summarizeWorkspaceUnreadCounts isolates workspace and skips archived threads by default', () => {
  const summary = summarizeWorkspaceUnreadCounts('ws-1', [
    { workspaceId: 'ws-1', threadId: 't-1', unreadCount: 3, hasUnreadMentions: true },
    { workspaceId: 'ws-1', threadId: 't-2', unreadCount: 2, hasUnreadMentions: false },
    { workspaceId: 'ws-1', threadId: 't-3', unreadCount: 0, hasUnreadMentions: false },
    { workspaceId: 'ws-1', threadId: 't-archived', archived: true, unreadCount: 5, hasUnreadMentions: true },
    { workspaceId: 'ws-other', threadId: 't-other', unreadCount: 9, hasUnreadMentions: true },
  ])

  assert.deepEqual(summary, {
    workspaceId: 'ws-1',
    totalUnreadThreads: 2,
    totalUnreadMessages: 5,
    unreadMentionThreads: 1,
  })
})

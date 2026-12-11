import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  MAX_DRAFT_ATTACHMENTS,
  MAX_DRAFT_TEXT_CHARS,
  buildThreadDraftKey,
  clearThreadDraftAfterSend,
  resolveDraftOnThreadSwitch,
  restoreThreadDraft,
  saveThreadDraft,
} from './draft-safety-contract'

const SCOPE_A = { workspaceId: 'ws-1', threadId: 'thread-a' } as const
const SCOPE_B = { workspaceId: 'ws-1', threadId: 'thread-b' } as const

test('buildThreadDraftKey isolates drafts by (workspaceId, threadId) with zero runId dependency (#4073)', () => {
  assert.deepEqual(buildThreadDraftKey(SCOPE_A), { ok: true, key: 'draft:ws-1:thread-a' })
  assert.deepEqual(buildThreadDraftKey({ workspaceId: '', threadId: 'thread-a' }), { ok: false, code: 'draft_workspace_required' })
  assert.deepEqual(buildThreadDraftKey({ workspaceId: 'ws-1', threadId: '   ' }), { ok: false, code: 'draft_thread_required' })
  assert.deepEqual(buildThreadDraftKey({ workspaceId: 'ws:1', threadId: 'thread-a' }), { ok: false, code: 'draft_scope_delimiter_forbidden' })
})

test('saveThreadDraft and restoreThreadDraft preserve unsent drafts across reconnects and reject stale revisions', () => {
  const saved = saveThreadDraft({
    scope: SCOPE_A,
    text: 'Draft reply with follow-up notes',
    attachmentIds: ['att-1'],
    updatedAtMs: 1000,
    pendingClientMessageId: 'msg-1',
  })
  assert.equal(saved.ok, true)
  if (!saved.ok || !saved.draft) return

  assert.equal(saved.draft.revision, 1)
  assert.equal(saved.draft.usesRunIdKey, false)
  assert.deepEqual(saved.draft.attachmentIds, ['att-1'])

  const restored = restoreThreadDraft(SCOPE_A, saved.draft)
  assert.deepEqual(restored, { ok: true, found: true, draft: saved.draft })

  assert.deepEqual(restoreThreadDraft(SCOPE_B, saved.draft), { ok: false, code: 'draft_cross_scope_mismatch' })

  const updated = saveThreadDraft({
    scope: SCOPE_A,
    text: 'Draft reply updated',
    attachmentIds: ['att-1', 'att-2'],
    baseRevision: 1,
    updatedAtMs: 2000,
    existing: saved.draft,
  })
  assert.equal(updated.ok, true)
  if (!updated.ok || !updated.draft) return
  assert.equal(updated.draft.revision, 2)

  assert.deepEqual(
    saveThreadDraft({
      scope: SCOPE_A,
      text: 'Stale tab overwrite',
      baseRevision: 1,
      updatedAtMs: 2500,
      existing: updated.draft,
    }),
    { ok: false, code: 'draft_stale_revision' },
  )
})

test('resolveDraftOnThreadSwitch never drops unsent content when switching between Threads', () => {
  const draftA = saveThreadDraft({ scope: SCOPE_A, text: 'Unsent in A', updatedAtMs: 1000 })
  const draftB = saveThreadDraft({ scope: SCOPE_B, text: 'Unsent in B', updatedAtMs: 1200 })
  assert.equal(draftA.ok && draftB.ok, true)
  if (!draftA.ok || !draftB.ok) return

  const switched = resolveDraftOnThreadSwitch({
    fromScope: SCOPE_A,
    toScope: SCOPE_B,
    fromDraft: draftA.draft,
    toDraft: draftB.draft,
  })
  assert.deepEqual(switched, {
    ok: true,
    preservedPreviousDraftKey: 'draft:ws-1:thread-a',
    restoredTargetDraft: draftB.draft,
    droppedUnsentContent: false,
  })
})

test('clearThreadDraftAfterSend clears idempotently and preserves newer edits typed while send was in flight', () => {
  const draft1 = saveThreadDraft({
    scope: SCOPE_A,
    text: 'First message',
    updatedAtMs: 1000,
    pendingClientMessageId: 'msg-1',
  })
  assert.equal(draft1.ok, true)
  if (!draft1.ok || !draft1.draft) return

  const cleared = clearThreadDraftAfterSend({
    scope: SCOPE_A,
    sentClientMessageId: 'msg-1',
    sentDraftRevision: 1,
    currentDraft: draft1.draft,
  })
  assert.deepEqual(cleared, {
    ok: true,
    cleared: true,
    idempotentReplay: false,
    reason: 'cleared',
    remainingDraft: null,
  })

  const replay = clearThreadDraftAfterSend({
    scope: SCOPE_A,
    sentClientMessageId: 'msg-1',
    sentDraftRevision: 1,
    currentDraft: null,
  })
  assert.deepEqual(replay, {
    ok: true,
    cleared: false,
    idempotentReplay: true,
    reason: 'already_empty',
    remainingDraft: null,
  })

  const newerDraft = saveThreadDraft({
    scope: SCOPE_A,
    text: 'User already started typing a second message',
    baseRevision: 1,
    updatedAtMs: 2000,
    existing: draft1.draft,
    pendingClientMessageId: null,
  })
  assert.equal(newerDraft.ok, true)
  if (!newerDraft.ok || !newerDraft.draft) return

  const preserved = clearThreadDraftAfterSend({
    scope: SCOPE_A,
    sentClientMessageId: 'msg-1',
    sentDraftRevision: 1,
    currentDraft: newerDraft.draft,
  })
  assert.deepEqual(preserved, {
    ok: true,
    cleared: false,
    idempotentReplay: false,
    reason: 'newer_draft_preserved',
    remainingDraft: newerDraft.draft,
  })
})

test('saveThreadDraft enforces size, attachment count, and uniqueness limits fail-closed', () => {
  assert.deepEqual(
    saveThreadDraft({ scope: SCOPE_A, text: 'a'.repeat(MAX_DRAFT_TEXT_CHARS + 1), updatedAtMs: 1000 }),
    { ok: false, code: 'draft_text_too_long' },
  )
  assert.deepEqual(
    saveThreadDraft({
      scope: SCOPE_A,
      text: 'ok',
      attachmentIds: Array.from({ length: MAX_DRAFT_ATTACHMENTS + 1 }, (_, i) => `a-${i}`),
      updatedAtMs: 1000,
    }),
    { ok: false, code: 'draft_too_many_attachments' },
  )
  assert.deepEqual(
    saveThreadDraft({ scope: SCOPE_A, text: 'ok', attachmentIds: ['dup', 'dup'], updatedAtMs: 1000 }),
    { ok: false, code: 'draft_duplicate_attachment' },
  )
  assert.deepEqual(
    saveThreadDraft({ scope: SCOPE_A, text: '   ', attachmentIds: [], updatedAtMs: 1000 }),
    { ok: true, stored: false, draft: null },
  )
})

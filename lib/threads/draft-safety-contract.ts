/**
 * Pure domain contract for Thread draft safety, tenant/thread isolation,
 * switch/reconnect preservation, and idempotent post-send clearing
 * (ADR 2026-12-06-1325, #4073).
 *
 * Invariants:
 * - Draft storage keys are strictly scoped to `(workspaceId, threadId)` (never
 *   `runId`), preventing cross-workspace or cross-thread leakage.
 * - Switching Threads or reconnecting never discards unsent text or pending
 *   attachments; stale revisions never clobber newer edits.
 * - Clearing a draft after send is idempotent and revision-guarded: if the user
 *   already began typing a newer draft while the previous turn was in flight,
 *   the newer draft is preserved rather than wiped.
 */

export const MAX_DRAFT_TEXT_CHARS = 32_000
export const MAX_DRAFT_ATTACHMENTS = 20

export interface ThreadDraftScope {
  readonly workspaceId: string
  readonly threadId: string
}

export interface ThreadDraftRecord {
  readonly key: string
  readonly workspaceId: string
  readonly threadId: string
  readonly text: string
  readonly attachmentIds: readonly string[]
  readonly revision: number
  readonly updatedAtMs: number
  readonly pendingClientMessageId: string | null
  readonly usesRunIdKey: false
}

export type DraftSafetyErrorCode =
  | 'draft_workspace_required'
  | 'draft_thread_required'
  | 'draft_scope_delimiter_forbidden'
  | 'draft_cross_scope_mismatch'
  | 'draft_text_too_long'
  | 'draft_too_many_attachments'
  | 'draft_duplicate_attachment'
  | 'draft_stale_revision'
  | 'draft_client_message_id_required'

export type DraftKeyResult =
  | { readonly ok: true; readonly key: string }
  | { readonly ok: false; readonly code: DraftSafetyErrorCode }

export type SaveDraftResult =
  | { readonly ok: true; readonly stored: boolean; readonly draft: ThreadDraftRecord | null }
  | { readonly ok: false; readonly code: DraftSafetyErrorCode }

export type RestoreDraftResult =
  | { readonly ok: true; readonly found: boolean; readonly draft: ThreadDraftRecord | null }
  | { readonly ok: false; readonly code: DraftSafetyErrorCode }

export type ClearDraftAfterSendResult =
  | {
      readonly ok: true
      readonly cleared: boolean
      readonly idempotentReplay: boolean
      readonly reason: 'cleared' | 'already_empty' | 'newer_draft_preserved'
      readonly remainingDraft: ThreadDraftRecord | null
    }
  | { readonly ok: false; readonly code: DraftSafetyErrorCode }

export interface ThreadSwitchDraftPlan {
  readonly ok: true
  readonly preservedPreviousDraftKey: string | null
  readonly restoredTargetDraft: ThreadDraftRecord | null
  readonly droppedUnsentContent: false
}

function isNonEmptyId(value: string | null | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function hasForbiddenDelimiter(value: string): boolean {
  return /[\s:]/.test(value)
}

export function buildThreadDraftKey(scope: ThreadDraftScope): DraftKeyResult {
  if (!isNonEmptyId(scope?.workspaceId)) return { ok: false, code: 'draft_workspace_required' }
  if (!isNonEmptyId(scope?.threadId)) return { ok: false, code: 'draft_thread_required' }
  if (hasForbiddenDelimiter(scope.workspaceId) || hasForbiddenDelimiter(scope.threadId)) {
    return { ok: false, code: 'draft_scope_delimiter_forbidden' }
  }
  return { ok: true, key: `draft:${scope.workspaceId}:${scope.threadId}` }
}

export function hasUnsentDraftContent(text: string, attachmentIds: readonly string[]): boolean {
  return text.trim().length > 0 || attachmentIds.length > 0
}

export function saveThreadDraft(input: {
  readonly scope: ThreadDraftScope
  readonly text: string
  readonly attachmentIds?: readonly string[]
  readonly baseRevision?: number
  readonly updatedAtMs: number
  readonly pendingClientMessageId?: string | null
  readonly existing?: ThreadDraftRecord | null
}): SaveDraftResult {
  const keyResult = buildThreadDraftKey(input.scope)
  if (!keyResult.ok) return keyResult

  if (input.existing && (input.existing.workspaceId !== input.scope.workspaceId || input.existing.threadId !== input.scope.threadId)) {
    return { ok: false, code: 'draft_cross_scope_mismatch' }
  }

  if (input.text.length > MAX_DRAFT_TEXT_CHARS) {
    return { ok: false, code: 'draft_text_too_long' }
  }

  const attachments = input.attachmentIds ?? []
  if (attachments.length > MAX_DRAFT_ATTACHMENTS) {
    return { ok: false, code: 'draft_too_many_attachments' }
  }

  const seenAttachments = new Set<string>()
  for (const id of attachments) {
    if (!isNonEmptyId(id) || seenAttachments.has(id)) {
      return { ok: false, code: 'draft_duplicate_attachment' }
    }
    seenAttachments.add(id)
  }

  const currentRevision = input.existing?.revision ?? 0
  if (input.baseRevision !== undefined && input.baseRevision < currentRevision) {
    return { ok: false, code: 'draft_stale_revision' }
  }

  if (!hasUnsentDraftContent(input.text, attachments)) {
    return { ok: true, stored: false, draft: null }
  }

  return {
    ok: true,
    stored: true,
    draft: Object.freeze({
      key: keyResult.key,
      workspaceId: input.scope.workspaceId,
      threadId: input.scope.threadId,
      text: input.text,
      attachmentIds: Object.freeze([...attachments]),
      revision: currentRevision + 1,
      updatedAtMs: input.updatedAtMs,
      pendingClientMessageId: isNonEmptyId(input.pendingClientMessageId) ? input.pendingClientMessageId : null,
      usesRunIdKey: false as const,
    }),
  }
}

export function restoreThreadDraft(
  scope: ThreadDraftScope,
  stored: ThreadDraftRecord | null | undefined,
): RestoreDraftResult {
  const keyResult = buildThreadDraftKey(scope)
  if (!keyResult.ok) return keyResult
  if (!stored) return { ok: true, found: false, draft: null }

  if (stored.key !== keyResult.key || stored.workspaceId !== scope.workspaceId || stored.threadId !== scope.threadId) {
    return { ok: false, code: 'draft_cross_scope_mismatch' }
  }

  return { ok: true, found: true, draft: stored }
}

export function clearThreadDraftAfterSend(input: {
  readonly scope: ThreadDraftScope
  readonly sentClientMessageId: string
  readonly sentDraftRevision: number
  readonly currentDraft: ThreadDraftRecord | null | undefined
}): ClearDraftAfterSendResult {
  const keyResult = buildThreadDraftKey(input.scope)
  if (!keyResult.ok) return keyResult
  if (!isNonEmptyId(input.sentClientMessageId)) {
    return { ok: false, code: 'draft_client_message_id_required' }
  }

  if (!input.currentDraft) {
    return {
      ok: true,
      cleared: false,
      idempotentReplay: true,
      reason: 'already_empty',
      remainingDraft: null,
    }
  }

  if (
    input.currentDraft.key !== keyResult.key ||
    input.currentDraft.workspaceId !== input.scope.workspaceId ||
    input.currentDraft.threadId !== input.scope.threadId
  ) {
    return { ok: false, code: 'draft_cross_scope_mismatch' }
  }

  const matchesSentMessage = input.currentDraft.pendingClientMessageId === input.sentClientMessageId
  if (!matchesSentMessage && input.currentDraft.revision > input.sentDraftRevision) {
    return {
      ok: true,
      cleared: false,
      idempotentReplay: false,
      reason: 'newer_draft_preserved',
      remainingDraft: input.currentDraft,
    }
  }

  return {
    ok: true,
    cleared: true,
    idempotentReplay: false,
    reason: 'cleared',
    remainingDraft: null,
  }
}

export function resolveDraftOnThreadSwitch(input: {
  readonly fromScope: ThreadDraftScope
  readonly toScope: ThreadDraftScope
  readonly fromDraft: ThreadDraftRecord | null | undefined
  readonly toDraft: ThreadDraftRecord | null | undefined
}): ThreadSwitchDraftPlan | { readonly ok: false; readonly code: DraftSafetyErrorCode } {
  const fromRestore = restoreThreadDraft(input.fromScope, input.fromDraft)
  if (!fromRestore.ok) return fromRestore

  const toRestore = restoreThreadDraft(input.toScope, input.toDraft)
  if (!toRestore.ok) return toRestore

  return {
    ok: true,
    preservedPreviousDraftKey: fromRestore.draft ? fromRestore.draft.key : null,
    restoredTargetDraft: toRestore.draft,
    droppedUnsentContent: false,
  }
}

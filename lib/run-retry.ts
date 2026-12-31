import { RUN_CHECKPOINT_RECOVERY_MAX_AGE_MS, type RunCheckpoint } from '@mikka/protocol/device'
import { hasNativeThreadGoal, type ThreadGoalDefinition } from '@mikka/protocol/run'
import { ActionFailureError } from './action-error'

function retryableRelation(value: string | null): value is 'side' | 'subagent' | null {
  return value === null || value === 'side' || value === 'subagent'
}

// Only the root carries the edge to the parent. Never promote an unsupported thread to primary.
export function retryFields({ id, threadRelation }: { id: string; threadRelation: string | null }, attempt: number) {
  if (!retryableRelation(threadRelation)) throw new ActionFailureError('threadCannotContinue')
  return { retryOf: id, attempt, threadRelation } as const
}

/** The server upload clock is authoritative for recovery freshness. */
export function checkpointRecoveryError(checkpoint: RunCheckpoint | null, now = new Date()): string | null {
  if (!checkpoint) return null
  if (checkpoint.unavailableReason) return 'Checkpoint exceeds the recovery size limit. Restore the original worktree before retrying.'
  const time = Date.parse(checkpoint.takenAt)
  if (!Number.isFinite(time) || now.getTime() - time > RUN_CHECKPOINT_RECOVERY_MAX_AGE_MS) return 'Checkpoint is older than the thirty-minute recovery window.'
  return null
}

/** Runs a device has claimed and must keep renewing the lease of. */
export const LEASED_RUN_STATUSES = ['preparing', 'running', 'paused', 'waiting_input', 'finishing'] as const

/** First run plus retries. */
export const MAX_RUN_ATTEMPTS = 3

const resumeGuidance = 'Check the current files, git status and existing receipts before continuing. Do not repeat a completed push, pull request, message or other external action.'

/** A native resume receives this delta alone. A fresh session also receives
 * the original task with its ordered context. */
export function recoveryNote(attempt: number, stopReason?: string | null) {
  if (stopReason === 'quota_exhausted') return 'The subscription reached its usage limit. The owner authorized this retry. ' + resumeGuidance
  return `The machine disconnected. This is attempt ${attempt} of ${MAX_RUN_ATTEMPTS}. ` +
    'If the sandbox was replaced, verify which files were restored. Unsaved changes and session state may be missing. ' + resumeGuidance
}

type LostRunOutcome =
  | { kind: 'retry'; attempt: number }
  | { kind: 'stopped' }
  | { kind: 'failed'; error: string }

/** Only verified cloud placements may retry automatically. A local daemon
 * could already have performed external actions before the disconnect. */
export function lostRunOutcome(run: { attempt: number; stopRequestedAt: Date | null; issueId: string | null; deviceRepoId: string | null; questionContinuation?: unknown; threadRelation?: string | null; status?: string; agentDefinition?: ThreadGoalDefinition | null }, cloud?: 'task' | 'standalone'): LostRunOutcome {
  // The person already asked it to stop; losing the machine finished the job.
  if (run.stopRequestedAt) return { kind: 'stopped' }
  if (hasNativeThreadGoal(run.agentDefinition)) return { kind: 'failed', error: 'The Goal stopped when its device disconnected.' }
  if (run.status === 'paused') return { kind: 'failed', error: 'The device went offline while the run was paused for human control; explicit recovery is required.' }
  // An answer may already have reached its original session. Never replay it.
  if (run.questionContinuation != null) return { kind: 'failed', error: 'The device went offline during an original-session question continuation; explicit recovery is required.' }
  if (run.status === 'waiting_input') return { kind: 'failed', error: 'The device disconnected while waiting for input. Resume the original session to continue.' }
  if (!cloud) return { kind: 'failed', error: DEVICE_STAYED_OFFLINE }
  if (!retryableRelation(run.threadRelation ?? null)) return { kind: 'failed', error: 'This thread can no longer be resumed.' }
  if ((!run.issueId && cloud !== 'standalone') || !run.deviceRepoId) return { kind: 'failed', error: 'The device went offline, and the run cannot be queued again without its issue and repository.' }
  if (run.attempt >= MAX_RUN_ATTEMPTS) return { kind: 'failed', error: `The device went offline ${run.attempt} times; automatic retries are used up.` }
  return { kind: 'retry', attempt: run.attempt + 1 }
}

export const DEVICE_STAYED_OFFLINE = 'The device disconnected. Reconnect it and resume this thread.'

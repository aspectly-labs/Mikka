import { z } from 'zod'
import type { TaskState, TaskStateView } from './task-state'
import type { BlockIssue } from './task-blocked'

/**
 * Canonical 6-state user-facing display work status (Mikka #4075 / #2300).
 *
 * This is strictly a read-only presentation projection over separate underlying
 * task, run, factory, and machine state columns — it never merges or mutates DB columns.
 */
const USER_WORK_STATUSES = [
  'working',
  'waiting',
  'needs_you',
  'done',
  'blocked',
  'archived',
] as const

export type UserWorkStatus = (typeof USER_WORK_STATUSES)[number]
export const userWorkStatusSchema = z.enum(USER_WORK_STATUSES)

export type UserWorkStatusTask = Pick<BlockIssue, 'status'> & {
  archivedAt?: string | Date | null
  metadata?: BlockIssue['metadata'] | null
}

/** Project a pre-computed `TaskStateView` into the canonical 6-state display enum. */
export function userWorkStatusFromTaskState(
  view: Pick<TaskStateView, 'state' | 'reason'> | TaskState,
  options?: { archived?: boolean | null; archivedAt?: string | Date | null },
): UserWorkStatus {
  if (options?.archived || options?.archivedAt) return 'archived'
  const state = typeof view === 'string' ? view : view.state
  const reason = typeof view === 'string' ? null : view.reason
  switch (state) {
    case 'done':
    case 'canceled':
    case 'duplicate':
      return 'done'
    case 'waiting':
      return 'needs_you'
    case 'blocked':
    case 'failed':
      return 'blocked'
    case 'running':
      return 'working'
    case 'queued':
      return 'waiting'
    case 'todo':
      return reason === 'blocked_by' || reason === 'flagged' ? 'blocked' : 'waiting'
  }
}

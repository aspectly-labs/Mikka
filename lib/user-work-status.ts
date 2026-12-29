import { z } from 'zod'
import { attemptBlockReason, OPEN_TASK_PR_STATES, TASK_REVIEW_STATUS, type TaskState, type TaskStateRun, type TaskStateView } from './task-state'
import type { BlockIssue, TaskBlock } from './task-blocked'
import type { FactoryFlowView } from './factory/public-flow'

/**
 * Canonical 6-state user-facing display work status (Mikka #4075 / #2300).
 *
 * This is strictly a read-only presentation projection over separate underlying
 * task, run, factory, and machine state columns — it never merges or mutates DB columns.
 */
export const USER_WORK_STATUSES = [
  'working',
  'waiting',
  'needs_you',
  'done',
  'blocked',
  'archived',
] as const

export type UserWorkStatus = (typeof USER_WORK_STATUSES)[number]
export const userWorkStatusSchema = z.enum(USER_WORK_STATUSES)

export type UserWorkStatusRun = Omit<TaskStateRun, 'runId'> & { runId?: string }

export type UserWorkStatusTask = Pick<BlockIssue, 'status'> & {
  archivedAt?: string | Date | null
  metadata?: BlockIssue['metadata'] | null
}

type UserWorkStatusMachine = {
  state?: string | null
  status?: string | null
}

export type UserWorkStatusInput = {
  archived?: boolean | null
  archivedAt?: string | Date | null
  task?: UserWorkStatusTask | null
  taskState?: Pick<TaskStateView, 'state' | 'reason'> | TaskState | null
  run?: UserWorkStatusRun | null
  factory?: Pick<FactoryFlowView, 'stage' | 'needsYou' | 'completion'> | null
  block?: TaskBlock | null
  schedule?: { nextAt: string | null } | null
  machine?: UserWorkStatusMachine | null
}

const CLOSED_TASK_STATUSES = new Set(['done', 'canceled', 'cancelled', 'duplicate'])
const ACTIVE_RUN_STATUSES = new Set(['preparing', 'running', 'finishing'])
const TERMINAL_DONE_RUN_STATUSES = new Set(['succeeded', 'cancelled', 'stopped'])
const FAILED_RUN_STATUSES = new Set(['failed', 'timed_out'])
const WORKING_MACHINE_STATES = new Set(['waking', 'provisioning', 'starting', 'booting', 'restarting', 'snapshotting'])
const BLOCKED_MACHINE_STATES = new Set(['error', 'failed', 'offline', 'unhealthy'])
const WAITING_MACHINE_STATES = new Set(['sleeping', 'paused', 'queued', 'pending', 'waiting'])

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

function deriveFromFactory(factory: NonNullable<UserWorkStatusInput['factory']>): UserWorkStatus | null {
  if (factory.stage === 'completed' || factory.stage === 'cancelled') return null
  switch (factory.needsYou?.kind) {
    case 'question':
    case 'spec_review':
    case 'pr_review':
      return 'needs_you'
    case 'blocked':
    case 'failed':
      return 'blocked'
    default:
      return null
  }
}

function deriveFromRun(run: UserWorkStatusRun): UserWorkStatus | null {
  if (run.threadReplacedBy) return null
  if (attemptBlockReason({ runId: run.runId ?? '', ...run })) return 'blocked'
  if (run.awaitingApproval || run.status === 'waiting_input' || (run.status === 'paused' && run.pauseReason === 'human_control') || run.outcome === 'needs_input') {
    return 'needs_you'
  }
  if (ACTIVE_RUN_STATUSES.has(run.status)) return 'working'
  if (run.status === 'queued') return 'waiting'
  if (FAILED_RUN_STATUSES.has(run.status) || run.outcome === 'failed') return 'blocked'
  return null
}

function deriveFromMachine(machine: UserWorkStatusMachine): UserWorkStatus | null {
  const raw = (machine.state ?? machine.status ?? '').trim().toLowerCase()
  if (!raw) return null
  if (BLOCKED_MACHINE_STATES.has(raw)) return 'blocked'
  if (WORKING_MACHINE_STATES.has(raw)) return 'working'
  if (WAITING_MACHINE_STATES.has(raw)) return 'waiting'
  return null
}

function hasOpenPullRequest(task: UserWorkStatusTask): boolean {
  const pullRequests = task.metadata?.pullRequests
  if (!Array.isArray(pullRequests)) return false
  return pullRequests.some(pr => OPEN_TASK_PR_STATES.some(state => state === pr.state))
}

/**
 * Derive the canonical 6-state user display work status from internal task, run,
 * factory, and machine facts without merging or mutating underlying state columns.
 *
 * Precedence:
 * 1. `archived` (explicit archive flag/timestamp on item or task)
 * 2. Task closure (`done` / `canceled` / `duplicate`)
 * 3. Active Factory human handoff (`needs_you` / `blocked`)
 * 4. Active / blocked / waiting-input run facts
 * 5. Task PR review (`needs_you`) or machine working/blocked state
 * 6. Dependency/flag block (`blocked`), scheduled/open task (`waiting`), or pre-computed `taskState`
 * 7. Completed factory or standalone terminal run (`done`)
 * 8. Fail-closed fallback (`waiting`) when no state facts are supplied
 */
export function deriveUserWorkStatus(input: UserWorkStatusInput): UserWorkStatus {
  if (input.archived || input.archivedAt || input.task?.archivedAt) return 'archived'

  const normalizedTaskStatus = input.task?.status?.trim().toLowerCase()
  if (normalizedTaskStatus && CLOSED_TASK_STATUSES.has(normalizedTaskStatus)) return 'done'

  if (input.factory) {
    if (input.factory.stage === 'completed' || input.factory.stage === 'cancelled') return 'done'
    const factoryStatus = deriveFromFactory(input.factory)
    if (factoryStatus) return factoryStatus
  }

  if (input.run) {
    const runStatus = deriveFromRun(input.run)
    if (runStatus) return runStatus
  }

  if (input.factory?.stage === 'handoff') return 'waiting'
  if (input.task && (normalizedTaskStatus === TASK_REVIEW_STATUS || hasOpenPullRequest(input.task))) {
    return 'needs_you'
  }

  if (input.machine) {
    const machineStatus = deriveFromMachine(input.machine)
    if (machineStatus) return machineStatus
  }

  if (input.block?.reason === 'dependency' || input.block?.reason === 'flagged') {
    return 'blocked'
  }

  if (input.taskState) {
    return userWorkStatusFromTaskState(input.taskState)
  }

  if (input.schedule?.nextAt) return 'waiting'

  if (input.task) return 'waiting'

  if (input.run && !input.run.threadReplacedBy && TERMINAL_DONE_RUN_STATUSES.has(input.run.status)) {
    return 'done'
  }

  return 'waiting'
}

// The store is lib/issue-states-store.ts; the migration 20261120044638_workspace_issue_states.sql keeps
// `issues.status` equal to the category of `issues.state_id`.
import { z } from 'zod'
import { ISSUE_STATUS_CODES, type IssueStatus } from './issue-meta'

export type IssueStateType = 'open' | 'closed'

/** The shapes a state may take: the status shapes plus the three attention ones; priority bars are not states. */
const ISSUE_STATE_ICONS = ['dashed', 'empty', 'half', 'progress', 'check', 'x', 'slash', 'hand', 'question', 'alert', 'urgent'] as const
const ISSUE_STATE_COLORS = ['gray', 'yellow', 'green', 'blue', 'purple', 'red'] as const

export interface IssueStateView {
  id: string
  /** NULL: the category's own translated name. */
  name: string | null
  icon: (typeof ISSUE_STATE_ICONS)[number]
  color: (typeof ISSUE_STATE_COLORS)[number]
  category: IssueStatus
  type: IssueStateType
  isDefault: boolean
  position: number
  /** Tasks in this state, for the delete dialog. */
  taskCount: number
}

const CLOSED: ReadonlySet<IssueStatus> = new Set(['done', 'canceled', 'duplicate'])

export function issueStateType(category: IssueStatus): IssueStateType {
  return CLOSED.has(category) ? 'closed' : 'open'
}

const stateName = z.string().trim().min(1).max(60)
const looks = { icon: z.enum(ISSUE_STATE_ICONS), color: z.enum(ISSUE_STATE_COLORS) }

export const createIssueStateInput = z.strictObject({ workspaceId: z.uuid(), name: stateName, category: z.enum(ISSUE_STATUS_CODES), ...looks })
/** `name: null` gives a built-in state back its translated name. The category is fixed once created. */
export const updateIssueStateInput = z.strictObject({ workspaceId: z.uuid(), id: z.uuid(), name: stateName.nullable().optional(), icon: looks.icon.optional(), color: looks.color.optional() })
export const reorderIssueStatesInput = z.strictObject({ workspaceId: z.uuid(), ids: z.array(z.uuid()).min(1).max(200) })
export const setDefaultIssueStateInput = z.strictObject({ workspaceId: z.uuid(), id: z.uuid() })
/** Deleting a state, as Capy does: its tasks move to `moveTo`, then the state goes. */
export const deleteIssueStateInput = z.strictObject({ workspaceId: z.uuid(), id: z.uuid(), moveTo: z.uuid() })

export type CreateIssueStateInput = z.infer<typeof createIssueStateInput>
export type UpdateIssueStateInput = z.infer<typeof updateIssueStateInput>
export type ReorderIssueStatesInput = z.infer<typeof reorderIssueStatesInput>
export type SetDefaultIssueStateInput = z.infer<typeof setDefaultIssueStateInput>
export type DeleteIssueStateInput = z.infer<typeof deleteIssueStateInput>

/** Only the Native transport coalesces these existing reads. Their original
 * authorization and any ordinary first-use initialization still apply. */
export const READ_BATCH_ACTION = 'desktop.readBatch'
export const MAX_READ_BATCH = 16
export const READ_BATCH_ACTIONS = [
  'issues.syncIssueList',
  'projects.listProjects',
  'teams.listTeams',
  'team-relations.listProjectTeams',
  'task-runs.pollTaskRuns',
  'task-runs.syncThreadList',
  'coordinator.pollBotChatSummaries',
  'bots.pollBots',
  'coordinator.syncCoordinatorChat',
] as const

export type BatchReadAction = typeof READ_BATCH_ACTIONS[number]
const reads: ReadonlySet<string> = new Set(READ_BATCH_ACTIONS)
export function isBatchReadAction(action: unknown): action is BatchReadAction {
  return typeof action === 'string' && reads.has(action)
}

/** These readers observe the workspace their own membership check selected.
 * A Personal-home plan never supplies that authority for a selected Team. */
const workspaceRevisionKinds = {
  'issues.syncIssueList': 'issue_list',
  'task-runs.pollTaskRuns': 'task_run_list',
  'task-runs.syncThreadList': 'thread_list',
} as const

/** Bot Chat summaries also observe the owner home, never a selected Team. */
const ownerRevisionKinds = {
  ...workspaceRevisionKinds,
  'coordinator.pollBotChatSummaries': 'bot_chat_list',
} as const

function revisionKinds<T extends Record<string, string>>(actions: readonly BatchReadAction[], kinds: T) {
  return [...new Set(actions.flatMap(action => Object.hasOwn(kinds, action) ? [kinds[action as keyof T]] : []))]
}

export function readBatchOwnerRevisionKinds(actions: readonly BatchReadAction[]) {
  return revisionKinds(actions, ownerRevisionKinds)
}

export function readBatchWorkspaceRevisionKinds(actions: readonly BatchReadAction[]) {
  return revisionKinds(actions, workspaceRevisionKinds)
}

export type ReadBatchCall = { action: BatchReadAction; args: unknown[] }
export type ReadBatchItem = { ok: true; result: unknown } | { ok: false; status: number; error: { code: string } }

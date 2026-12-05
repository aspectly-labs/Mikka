// These fetchers return their response snapshot without merging cached rows or
// issuing a second read, so its actual dispatch can prove live coverage.
const snapshotReads: ReadonlySet<string> = new Set([
  'task-runs.pollTaskRuns', 'coordinator.pollBotChatSummaries', 'bots.pollBots',
  'teams.listTeams', 'team-relations.listProjectTeams',
])
export const isSnapshotReadAction = (action: string) => snapshotReads.has(action)

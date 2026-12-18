import { and, eq, sql } from 'drizzle-orm'
import { agentRuns, deviceRepos, issues } from '../db/schema'
import type { ProjectExecutionSnapshot } from './contracts'

/** Read the repository default and the original checkout together. Only
 * projectExecution is needed before admission, never the whole definition. */
export const runCheckoutColumns = {
  repoPath: deviceRepos.repoPath,
  baseBranch: deviceRepos.baseBranch,
  sourceBranch: agentRuns.baseBranch,
  sourceExecution: sql<ProjectExecutionSnapshot | null>`${agentRuns.agentDefinition}->'projectExecution'`,
}

export function checkoutSourceForIssue(userId: string, sourceId?: string) {
  if (!sourceId) return sql`false`
  return and(
    eq(agentRuns.id, sourceId), eq(agentRuns.userId, userId),
    eq(agentRuns.issueId, issues.id), eq(agentRuns.workspaceId, issues.workspaceId),
  )
}

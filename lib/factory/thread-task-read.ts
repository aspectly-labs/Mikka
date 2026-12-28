import type { PoolClient } from 'pg'
import { factorySourceAllowed } from './public-flow'
import { factoryScopeAllows, type FactoryIssueScope } from './scope'

export interface ThreadFactoryTaskInput {
  viewerId: string; ownerId: string; issueId: string | null; threadId?: string | null; workspaceId: string | null
  issue: FactoryIssueScope | null | undefined; threadRelation?: string | null; chainRunIds?: readonly string[]
}

interface ThreadFactoryTaskRow {
  id: string; issueId: string | null; threadId: string | null; userId: string; workspaceId: string | null; sourceAllowed: boolean
}

/**
 * Resolves the latest authorized Factory task ID for an owner's thread so thread
 * detail readers can render live Warp Factory flow in one roundtrip.
 * Fail-closed: owner-only, same bound workspace, newest task checked against
 * `factorySourceAllowed`, `side` threads never attach a task, and `fork` threads
 * only resolve tasks linked to their own attempts (`factory_attempts."runId"`).
 */
export async function readThreadFactoryTaskId(database: Pick<PoolClient, 'query'>, input: ThreadFactoryTaskInput): Promise<string | null> {
  const { viewerId, ownerId, issueId, threadId, workspaceId, issue, threadRelation, chainRunIds } = input
  if (!viewerId || viewerId !== ownerId || !workspaceId || threadRelation === 'side') return null
  if (threadRelation === 'fork' && !chainRunIds?.length) return null
  const byIssue = Boolean(issueId)
  const subjectId = byIssue ? issueId : threadId
  if (!subjectId) return null
  if (byIssue && !factoryScopeAllows({ userId: viewerId, workspaceId }, issue ?? undefined)) return null
  const fork = threadRelation === 'fork'
  const subjectFilter = byIssue ? 't."issueId"=$1' : 't."threadId"=$1 AND t."issueId" IS NULL'
  const { rows: [task] } = await database.query<ThreadFactoryTaskRow>(
    `SELECT t.id, t."issueId", t."threadId", t."userId", t."workspaceId",
       ${factorySourceAllowed} AS "sourceAllowed"
     FROM factory_tasks t
     WHERE ${subjectFilter} AND t."userId"=$2 AND t."workspaceId"=$3${fork ? ' AND EXISTS (SELECT 1 FROM factory_attempts a WHERE a."taskId"=t.id AND a."runId"=ANY($4::uuid[]))' : ''}
     ORDER BY t."updatedAt" DESC, t.id DESC
     LIMIT 1`,
    fork ? [subjectId, viewerId, workspaceId, chainRunIds] : [subjectId, viewerId, workspaceId],
  )
  if (!task || task.sourceAllowed !== true || task.userId !== viewerId || task.workspaceId !== workspaceId) return null
  if (byIssue) return task.issueId === issueId && factoryScopeAllows(task, issue ?? undefined) ? task.id : null
  return task.issueId === null && task.threadId === threadId ? task.id : null
}

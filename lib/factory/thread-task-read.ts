import type { PoolClient } from 'pg'
import { factorySourceAllowed } from './public-flow'
import { factoryScopeAllows, type FactoryIssueScope } from './scope'

export interface ThreadFactoryTaskInput {
  viewerId: string
  ownerId: string
  issueId: string | null
  workspaceId: string | null
  issue: FactoryIssueScope | null | undefined
}

interface ThreadFactoryTaskRow {
  id: string
  issueId: string
  userId: string
  workspaceId: string | null
  sourceAllowed: boolean
}

/**
 * Resolves the latest authorized Factory task ID for an owner's thread so thread
 * detail readers can render live Warp Factory flow in one roundtrip.
 *
 * Fail-closed invariants:
 * - Only the authenticated thread owner (`viewerId === ownerId`) may read it.
 * - Both the thread and its bound issue must belong to the same non-null workspace
 *   (`factoryScopeAllows`).
 * - Selects the newest `factory_tasks` row first and verifies `factorySourceAllowed`
 *   on that row so a rejected source never resurrects an older Factory task.
 * - Read-only subagent/check threads on an owned bound issue intentionally expose
 *   the same owner-authorized `factoryTaskId`; human mutability remains governed
 *   by `replyAvailable` / `retryAvailable` on `IssueThreadDetail`.
 */
export async function readThreadFactoryTaskId(
  database: Pick<PoolClient, 'query'>,
  input: ThreadFactoryTaskInput,
): Promise<string | null> {
  const { viewerId, ownerId, issueId, workspaceId, issue } = input
  if (!viewerId || viewerId !== ownerId || !issueId || !workspaceId) return null
  if (!factoryScopeAllows({ userId: viewerId, workspaceId }, issue ?? undefined)) return null
  const { rows: [task] } = await database.query<ThreadFactoryTaskRow>(
    `SELECT t.id, t."issueId", t."userId", t."workspaceId",
       ${factorySourceAllowed} AS "sourceAllowed"
     FROM factory_tasks t
     WHERE t."issueId"=$1 AND t."userId"=$2 AND t."workspaceId"=$3
     ORDER BY t."updatedAt" DESC, t.id DESC
     LIMIT 1`,
    [issueId, viewerId, workspaceId],
  )
  if (
    !task ||
    task.sourceAllowed !== true ||
    task.userId !== viewerId ||
    task.issueId !== issueId ||
    !factoryScopeAllows(task, issue ?? undefined)
  ) {
    return null
  }
  return task.id
}

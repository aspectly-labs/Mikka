import 'server-only'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import type { Pool, PoolClient } from 'pg'
import { agentRuns, issues } from '@/lib/db/schema'

type ArchiveHead = {
  id: string; size: string; sha256: string; headSha: string; runId: string
  epoch: number; operationId: string; consistent: boolean
}
type Source = {
  ownerId: string; workspaceId: string; issueId: string; repositoryKey: string; hash: string; sourceRunId: string
}

/** Look up the selected Run's receipt, not the most recent archive on the Task. */
export async function readWorkspaceArchiveHead(reader: Pool | PoolClient, input: Source): Promise<ArchiveHead | null> {
  const { ownerId, workspaceId, issueId, repositoryKey, hash, sourceRunId } = input
  const db = drizzle(reader)
  // An unauthorized/missing source yields no row; an authorized source with
  // no durable receipt yields a null id. Only the latter needs compatibility.
  const durable = sql`
    SELECT object.id, object.size, object.sha256, object."headSha",
      object."headRunId" AS "runId", object."headEpoch" AS epoch, object."headOperationId" AS "operationId",
      true AS consistent
    FROM ${agentRuns} r
    JOIN thread_machines m ON m."runId"=r.id AND m."ownerId"=r."userId" AND m."issueId"=r."issueId"
    JOIN device_repos repo ON repo.id=m."repoId" AND repo."deviceId"=m."deviceId" AND repo."userId"=m."ownerId"
    JOIN ${issues} task ON task.id=m."issueId" AND task."workspaceId"=m."workspaceId" AND task."ownershipState"='bound'
    LEFT JOIN threads t ON t.id=r.thread_id AND t.owner_id=m."ownerId" AND t.workspace_id=m."workspaceId" AND t.issue_id=m."issueId"
    LEFT JOIN task_workspace_archive_objects object ON object."scopeHash"=${hash}
      AND object."headThreadId"=t.id AND object."headIssueId"=${issueId}
      AND object."headRunId"=r.id AND object."deletedAt" IS NULL
    WHERE r.id=${sourceRunId} AND m."ownerId"=${ownerId} AND m."workspaceId"=${workspaceId}
      AND m."issueId"=${issueId} AND repo."repoPath"=${repositoryKey} AND (r.thread_id IS NULL OR t.id IS NOT NULL)`

  const { rows: [head] } = await db.execute<ArchiveHead | { id: null }>(durable)
  if (!head) return null
  if (head.id !== null) return head

  // A park or scope change may commit between statements. Re-resolve the
  // authorized source and prefer its new durable head in the SAME snapshot
  // as the older pointer. Never treat the first miss as an authorization.
  const { rows: [fallback] } = await db.execute<ArchiveHead>(sql`
    WITH current_head AS (${durable})
    SELECT * FROM current_head WHERE id IS NOT NULL
    UNION ALL
    SELECT archive."archiveId" AS id, archive.size, archive.sha256, archive."headSha",
      archive."sourceRunId" AS "runId", archive."sourceEpoch" AS epoch, archive."sourceOperationId" AS "operationId",
      COALESCE(archive.size=object.size AND archive.sha256=object.sha256 AND archive."headSha"=object."headSha",false) AS consistent
    FROM current_head JOIN task_workspace_archives archive ON current_head.id IS NULL
      AND archive."ownerId"=${ownerId} AND archive."workspaceId"=${workspaceId}
      AND archive."issueId"=${issueId} AND archive."repositoryKey"=${repositoryKey}
      AND archive."sourceRunId"=${sourceRunId}
    LEFT JOIN task_workspace_archive_objects object ON object."scopeHash"=archive."scopeHash" AND object.id=archive."archiveId" AND object."deletedAt" IS NULL`)
  return fallback ?? null
}

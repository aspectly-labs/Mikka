import { jsonbSafeUuidSql } from '../primitives/jsonb-predicates'
import { workspaceMutationKinds, workspaceReceiptGrace } from './git/ops'
import type { WorkspaceQuery } from './identity'

/** The existing sweep retires ephemeral reads and terminally records any
 * published write with no authoritative receipt after its receive window. */
export async function cleanupWorkspaceEphemera(database: WorkspaceQuery) {
  const requests = await database.query<{ count: number }>(`WITH removed AS (
    DELETE FROM coding_workspace_requests WHERE "expiresAt"<=clock_timestamp()
      AND (result IS NOT NULL OR NOT coalesce(request->>'kind'=ANY($1::text[]), false)
        OR "expiresAt"+${workspaceReceiptGrace}<=clock_timestamp())
    RETURNING "ownerId","workspaceId","runId","repoId",request,result
  ), uncertain AS (
    SELECT * FROM removed WHERE result IS NULL AND request->>'kind'=ANY($1::text[])
  ), expired_writes AS (
    UPDATE coding_workspace_git_operations op SET state='failed',receipt='{"ok":false,"code":"workspace_request_expired"}',
      payload=NULL,"updatedAt"=now() FROM uncertain q
    WHERE q.request->>'kind'<>'git_undo' AND op."operationId"=${jsonbSafeUuidSql('q.request', 'operationId')} AND op.state='delivering'
      AND (op."ownerId",op."workspaceId",op."runId",op."repoId")=(q."ownerId",q."workspaceId",q."runId",q."repoId")
  ), expired_undo AS (
    UPDATE coding_workspace_git_operations op SET "undoClaimedAt"=NULL,"undoFiles"=NULL,"undoMaskPolicy"=NULL,
      "undoAvailable"=false,"undoReason"='none',"updatedAt"=now(),
      "undoReceipt"=jsonb_build_object('ok',false,'code','workspace_request_expired','operationId',q.request->>'operationId')
    FROM uncertain q WHERE q.request->>'kind'='git_undo' AND op."operationId"=${jsonbSafeUuidSql('q.request', 'undoOf')}
      AND op.state='applied' AND op."undoClaimedAt" IS NOT NULL
      AND (op."ownerId",op."workspaceId",op."runId",op."repoId")=(q."ownerId",q."workspaceId",q."runId",q."repoId")
  ) SELECT count(*)::int AS count FROM removed`, [workspaceMutationKinds])
  const mentions = await database.query('DELETE FROM coding_workspace_mentions WHERE "expiresAt"<=clock_timestamp()')
  return { requests: requests.rows[0]?.count ?? 0, mentions: mentions.rowCount ?? 0 }
}

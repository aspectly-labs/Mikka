import { withConversationWorkspace } from './conversation-workspace'
import { effectiveConversationOrganization } from './conversation-directory'
import { readThreadRootRunId, type ThreadQueryable } from './threads/read'

export type ConversationOrganization = { archived: boolean; pinned: boolean }
export type ConversationOrganizationChange = { field: 'archived' | 'pinned'; value: boolean }

/** Every attempt addresses its root. The persisted owner and the selected workspace fence both reads and writes. */
export async function conversationOrganization(
  database: ThreadQueryable,
  ownerId: string,
  workspaceId: string,
  runId: string,
  change?: ConversationOrganizationChange,
): Promise<ConversationOrganization | null> {
  return withConversationWorkspace(ownerId, workspaceId, () => organize(database, ownerId, workspaceId, runId, change))
}

async function organize(database: ThreadQueryable, ownerId: string, workspaceId: string, runId: string, change?: ConversationOrganizationChange) {
  const root = await readThreadRootRunId(database, ownerId, runId)
  if (!root) return organizeBeforeExecution(database, ownerId, workspaceId, runId, change)
  const current = await effectiveConversationOrganization(database, ownerId, workspaceId, 'run', root)
  if (!change || !current) return current
  // A replay after a lost acknowledgement keeps the original pin or archive date.
  const column = change.field === 'archived' ? '"conversationArchivedAt"' : '"conversationPinnedAt"'
  const { rows: [row] } = await database.query(
    'UPDATE agent_runs SET ' + column + ' = CASE WHEN $4 THEN coalesce(' + column + ', now()) END' +
      (change.field === 'archived' && !change.value ? ', "conversationRestoredAt"=now()' : '') +
      ' WHERE id = $1 AND "userId" = $2 AND "workspaceId" = $3 RETURNING "conversationPinnedAt" IS NOT NULL AS pinned',
    [root, ownerId, workspaceId, change.value],
  )
  if (!row) return null
  const updated = await effectiveConversationOrganization(database, ownerId, workspaceId, 'run', root)
  return updated && { archived: updated.archived, pinned: Boolean(row.pinned) }
}

async function organizeBeforeExecution(database: ThreadQueryable, ownerId: string, workspaceId: string, threadId: string,
  change?: ConversationOrganizationChange) {
  const current = await effectiveConversationOrganization(database, ownerId, workspaceId, 'run', threadId)
  if (!change || !current) return current
  const { rows } = await database.query(`UPDATE threads t SET
    pinned_at=CASE WHEN $4='pinned' THEN CASE WHEN $5 THEN coalesce(pinned_at,now()) END ELSE pinned_at END,
    hidden_at=CASE WHEN $4='archived' THEN CASE WHEN $5 THEN coalesce(hidden_at,now()) END ELSE hidden_at END,
    restored_at=CASE WHEN $4='archived' AND NOT $5 THEN now() ELSE restored_at END
    WHERE id=$1 AND owner_id=$2 AND workspace_id=$3 AND kind='work' AND archived_at IS NULL
      AND EXISTS (SELECT 1 FROM factory_thread_turns f WHERE f.thread_id=t.id AND f.owner_id=t.owner_id)
      AND NOT EXISTS (SELECT 1 FROM agent_runs r WHERE r.thread_id=t.id) RETURNING id`,
  [threadId,ownerId,workspaceId,change.field,change.value])
  return rows.length ? effectiveConversationOrganization(database, ownerId, workspaceId, 'run', threadId) : null
}

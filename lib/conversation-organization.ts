import { withConversationWorkspace } from './conversation-workspace'
import { effectiveConversationOrganization } from './conversation-directory'
import { readRunChain, type ThreadQueryable } from './threads/read'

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
  const chain = await readRunChain(database, ownerId, runId)
  if (!chain) return null
  const current = await effectiveConversationOrganization(database, ownerId, workspaceId, 'run', chain.rootRunId)
  if (!change || !current) return current
  // A replay after a lost acknowledgement keeps the original pin or archive date.
  const column = change.field === 'archived' ? '"conversationArchivedAt"' : '"conversationPinnedAt"'
  const { rows: [row] } = await database.query(
    'UPDATE agent_runs SET ' + column + ' = CASE WHEN $4 THEN coalesce(' + column + ', now()) END' +
      (change.field === 'archived' && !change.value ? ', "conversationRestoredAt"=now()' : '') +
      ' WHERE id = $1 AND "userId" = $2 AND "workspaceId" = $3 RETURNING "conversationPinnedAt" IS NOT NULL AS pinned',
    [chain.rootRunId, ownerId, workspaceId, change.value],
  )
  if (!row) return null
  const updated = await effectiveConversationOrganization(database, ownerId, workspaceId, 'run', chain.rootRunId)
  return updated && { archived: updated.archived, pinned: Boolean(row.pinned) }
}

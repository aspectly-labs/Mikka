import { sql } from 'drizzle-orm'
import { agentRuns, bots, coordinatorMessages, threads } from '../db/schema'
import type { ConversationOrganizationChange } from '../conversation-organization'
import { pgStatement } from './pg-statement'

type Owner = { ownerId: string; workspaceId: string }
type Home = Owner & { botId: string }

// Both the directory and an organization change must see the same first worker.
// Alias t is the authenticated work thread in each query.
export const threadBeforeExecution = sql`NOT EXISTS (SELECT 1 FROM ${agentRuns} r WHERE r.thread_id=t.id
  AND r."userId"=t.owner_id AND r."workspaceId"=t.workspace_id)`

export function organizeWorkThread(scope: Owner, threadId: string, change: ConversationOrganizationChange) {
  const assignment = change.field === 'pinned'
    ? sql`pinned_at=CASE WHEN ${change.value} THEN coalesce(pinned_at,now()) END`
    : sql`hidden_at=CASE WHEN ${change.value} THEN coalesce(hidden_at,now()) END,
          restored_at=CASE WHEN ${change.value} THEN restored_at ELSE now() END`
  return pgStatement(sql`UPDATE ${threads} t SET ${assignment}
    WHERE id=${threadId} AND owner_id=${scope.ownerId} AND workspace_id=${scope.workspaceId}
      AND kind='work' AND archived_at IS NULL
      AND EXISTS (SELECT 1 FROM factory_thread_turns f WHERE f.thread_id=t.id
        AND f.owner_id=t.owner_id AND f.workspace_id=t.workspace_id)
      AND ${threadBeforeExecution} RETURNING id`)
}

export function copyThreadOrganization(scope: Home & { threadId: string }, runId: string) {
  return pgStatement(sql`UPDATE ${agentRuns} r SET "conversationPinnedAt"=t.pinned_at,
      "conversationArchivedAt"=t.hidden_at,"conversationRestoredAt"=t.restored_at
    FROM ${threads} t WHERE t.id=${scope.threadId} AND t.owner_id=${scope.ownerId}
      AND t.workspace_id=${scope.workspaceId} AND t.bot_id=${scope.botId}
      AND r.thread_id=t.id AND r.id=${runId} AND r."userId"=t.owner_id AND r."workspaceId"=t.workspace_id
      AND r."continuesRunId" IS NULL AND r."retryOf" IS NULL`)
}

export function linkQueuedSibling(scope: Owner & { issueId: string }, runId: string, input: {
  root: string; relation: 'fork' | 'side'; fromMessageId?: string | null
  dispatchKey: string | null; dispatchFingerprint: string | null
}) {
  return pgStatement(sql`UPDATE ${agentRuns} SET "parentRunId"=${input.root},"threadRelation"=${input.relation},
    "sourceMessageId"=${input.fromMessageId ?? null},"dispatchKey"=${input.dispatchKey},"dispatchFingerprint"=${input.dispatchFingerprint}
    WHERE id=${runId} AND "userId"=${scope.ownerId} AND "workspaceId"=${scope.workspaceId}
      AND "issueId"=${scope.issueId} AND status='queued' AND kind='implement' RETURNING *`)
}

export function markHomeFailure(scope: Home & { attemptId: string }, failure: string) {
  return pgStatement(sql`UPDATE ${coordinatorMessages} m SET message=m.message||jsonb_build_object('mikkaFailure',${failure}::text)
    FROM ${bots} b WHERE b.id=${scope.botId} AND b."ownerId"=${scope.ownerId} AND b."workspaceId"=${scope.workspaceId}
      AND m."userId"=b."ownerId" AND m."botId"=b.id AND m.message->>'role'='user'
      AND m.message#>>'{mikkaUserEvent,id}'=${scope.attemptId}`)
}

// The caller holds the Bot chat lock while reserving the next transcript position.
export function appendHomeReply(scope: Home, messageId: string, reply: Record<string, unknown>) {
  return pgStatement(sql`INSERT INTO ${coordinatorMessages}(id,"userId","botId",position,message)
    SELECT ${messageId},b."ownerId",b.id,coalesce(max(m.position),0)+1,${reply}::jsonb FROM ${bots} b
    LEFT JOIN ${coordinatorMessages} m ON m."userId"=b."ownerId" AND m."botId"=b.id
    WHERE b.id=${scope.botId} AND b."ownerId"=${scope.ownerId} AND b."workspaceId"=${scope.workspaceId}
    GROUP BY b.id,b."ownerId"`)
}

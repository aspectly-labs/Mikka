import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { agentRuns } from '../db/schema'

// Both the due timer and its recovery pass must see the same pending roots.
// A claimed message needs its original turn even if its successor exists.
// For unclaimed input, a prior success must not wake an active conversation.
export const standaloneReplyCandidates = sql`
  FROM thread_queued_messages q
  JOIN ${agentRuns} root ON root.id=q."rootRunId" AND root."userId"=q."userId" AND root."workspaceId"=q."workspaceId"
  JOIN LATERAL (
    SELECT r.status,r."stopRequestedAt" FROM ${agentRuns} r
    WHERE r.thread_id=root.thread_id AND r."userId"=q."userId" AND r."workspaceId"=q."workspaceId"
      AND r."issueId" IS NULL AND r."botId" IS NULL AND r."deletedAt" IS NULL
      AND (q.status='queued' OR r.id=q."claimRunId")
    ORDER BY r."createdAt" DESC,r.id DESC LIMIT 1
  ) turn ON true
  WHERE q."systemEvent" IS NULL AND root."issueId" IS NULL AND root.thread_id IS NOT NULL
    AND root."botId" IS NULL AND root."deletedAt" IS NULL AND root."threadReplacedBy" IS NULL
    AND (q.status='queued' OR (q.status='delivering' AND q."claimMode"='afterRun'))
    AND turn.status='succeeded' AND turn."stopRequestedAt" IS NULL`

export const standaloneReplyDueSql = new PgDialect().sqlToQuery(sql`
  SELECT min(coalesce(q."nextSystemAttemptAt",now())), 'standaloneReplies'
  ${standaloneReplyCandidates}`).sql

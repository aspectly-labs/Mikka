import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { agentRuns, threads } from '@/lib/db/schema'
import { jsonbText } from '@/lib/primitives/jsonb-predicates'
import { standaloneRunBinding } from '@/lib/tenant-data/thread-bindings'
import { latestThreadRunsSql } from '@/lib/threads/history-sql'
import { standaloneReceipt } from './direct-turn-sql'
import { turnStatus } from './thread-turn'

// A standalone turn has no Task or attempt. Reuse the same chain selection and
// frozen admission receipt as thread detail and settlement. Never resurrect a
// previous turn if the latest one is archived, replaced or no longer bound.
export function directBlueprintTurns({ ownerId, workspaceId, botId }: {
  ownerId: string; workspaceId: string; botId?: string
}) {
  const scope = 'r."userId"=(SELECT owner_id FROM reader) AND r."workspaceId"=(SELECT workspace_id FROM reader) AND r."issueId" IS NULL'
  return sql`WITH RECURSIVE reader AS (SELECT ${ownerId}::text AS owner_id, ${workspaceId}::uuid AS workspace_id),
    ${sql.raw(latestThreadRunsSql(scope))}
    SELECT th.id, latest.touched AS "updatedAt", left(coalesce(nullif(th.title,''), nullif(x.title,''), root.title, ''), 200) AS title,
      jsonb_build_object('status', x.status, 'outcome', x.outcome, 'pauseReason', x."pauseReason",
        'finished', x."finishedAt" IS NOT NULL, 'stopRequested', x."stopRequestedAt" IS NOT NULL,
        'result', ${jsonbText(sql`x.report`, 'factoryOutcome')}, 'stopReason', x."stopReason",
        'question', x.report ? 'question' OR x.report->'openQuestions' <> '[]'::jsonb) AS turn
    FROM latest JOIN ${agentRuns} x ON x.id=latest.id JOIN ${agentRuns} root ON root.id=latest.root
    JOIN ${threads} th ON th.id=latest.thread_id
    WHERE ${sql.raw(standaloneReceipt)}
      AND root."deletedAt" IS NULL AND root."threadReplacedBy" IS NULL AND root."conversationArchivedAt" IS NULL
      AND x.status <> 'cancelled' AND (x."finishedAt" IS NULL OR x."stopRequestedAt" IS NULL)
      -- stopped also covers explicit blockers and requests for a reply.
      AND (x.status <> 'stopped' OR x."stopReason" IN ('blocked', 'asked_human')
        OR x.outcome IN ('failed','blocked','needs_input') OR x."pauseReason" IN ('human_control','quota_exhausted')
        OR x.report ? 'question' OR x.report->'openQuestions' <> '[]'::jsonb)
      AND x."threadReplacedBy" IS NULL AND x."agentDefinition"#>>'{factoryExecution,entrypoint}'='thread'
      ${botId ? sql`AND th.bot_id=${botId}` : sql``}
      AND NOT EXISTS (SELECT 1 FROM latest_tasks t WHERE t."threadId"=th.id)
      AND EXISTS (${standaloneRunBinding(ownerId, workspaceId, sql`latest.id`)})`
}

export const directTurnFacts = z.object({
  status: z.string(), outcome: z.string().nullable(), pauseReason: z.string().nullable(),
  finished: z.boolean(), stopRequested: z.boolean(), result: z.string().nullable(),
  stopReason: z.string().nullable(), question: z.boolean().nullable(),
}).transform(turn => {
  const status = turnStatus(turn, { outcome: turn.result, stopReason: turn.stopReason, question: turn.question })
  return {
    stage: status === 'passed' ? 'execute' as const : 'clarify' as const,
    status, outcome: turn.result, threadOnly: true, entrypoint: 'thread', questionSince: null,
    accepted: false, merged: false,
  }
})

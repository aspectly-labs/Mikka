import 'server-only'
import type { Pool, PoolClient } from 'pg'
import { sql } from 'drizzle-orm'
import { agentRuns } from './db/schema'
import { pgStatement } from './tenant-data/pg-statement'
import type { SystemEventData } from '@mikka/protocol/slash-commands'

/** A conversational side note has no Run. Read only its first public reply,
 * even if the owner has since continued the private conversation. */
export async function readSideAnswers<T extends { sourceRunId?: string | null; systemEvent?: SystemEventData }>(
  database: Pool | PoolClient, owner: string, items: T[],
): Promise<T[]> {
  const pairs = items.flatMap(({ sourceRunId, systemEvent: event }) => event?.kind === 'side_note'
    && sourceRunId && event.sideThreadId && !event.sideRunId
    ? [{ parent: sourceRunId, thread: event.sideThreadId }] : [])
  if (!pairs.length) return items
  const { rows } = await database.query<{
    parent: string; thread: string; outcome: string | null; response: string | null; worker: string | null
  }>(...pgStatement(sql`SELECT p.parent,p.thread,f.outcome,f.response,f.worker_run_id AS worker
    FROM jsonb_to_recordset(${JSON.stringify(pairs)}::jsonb) p(parent uuid, thread uuid)
    JOIN ${agentRuns} r ON r.id=p.parent AND r."userId"=${owner} AND r."deletedAt" IS NULL
    JOIN threads t ON t.id=p.thread AND t.owner_id=r."userId" AND t.workspace_id=r."workspaceId"
      AND t.bot_id=r."botId" AND t.kind='work' AND t.archived_at IS NULL
    CROSS JOIN LATERAL (
      SELECT outcome,response,worker_run_id FROM factory_thread_turns
      WHERE owner_id=t.owner_id AND workspace_id=t.workspace_id AND thread_id=t.id
        AND bot_id=t.bot_id AND environment_id=t.environment_id
        AND settings#>>'{reference,threadId}'=r.thread_id::text
      ORDER BY created_at,attempt_id LIMIT 1
    ) f`))
  const byThread = new Map(rows.map(row => [row.parent + '/' + row.thread, row]))
  return items.map(item => {
    const event = item.systemEvent
    if (event?.kind !== 'side_note' || !event.sideThreadId || event.sideRunId) return item
    const reply = byThread.get(item.sourceRunId + '/' + event.sideThreadId)
    if (!reply?.outcome) return item
    if (reply.outcome === 'execution')
      return reply.worker ? { ...item, systemEvent: { ...event, sideRunId: reply.worker } } : item
    if (reply.outcome === 'answer' || reply.outcome === 'question')
      return { ...item, systemEvent: { ...event, status: 'answered', answer: reply.response?.slice(0, 50_000) } }
    return { ...item, systemEvent: { ...event, status: 'failed' } }
  })
}

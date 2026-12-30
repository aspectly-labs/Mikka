import { jsonbSafeUuid } from '../primitives/jsonb-predicates'
import { sql } from 'drizzle-orm'
import type { NodePgDatabase } from 'drizzle-orm/node-postgres'
import type { TurnOutcome } from 'eve/events'
import { z } from 'zod'
import { QUIET_REPLY } from '../attention/handoff'
import { agentRuns, coordinatorEvents, factoryAttempts, factoryTasks, threads } from '../db/schema'
import { settleForemanTurn, waitForForemanAnswer, type ForemanOutcome } from '../factory/foreman'
import { activeFactoryQuestion } from '../factory/public-flow'
import type { EveScope } from './scope'
import { dispatchesBotTask } from './authorize-delegation'

type Tx = Pick<NodePgDatabase, 'execute'>
type Home = Pick<EveScope, 'ownerId' | 'botId'> & { workspaceId?: string }
const message = z.object({ role: z.enum(['assistant', 'tool']), content: z.union([z.string(), z.array(z.unknown())]),
  mikkaStopped: z.boolean().optional(), mikkaFailure: z.string().optional() })
const call = z.object({ type: z.literal('tool-call'), toolName: z.string(), toolCallId: z.string().min(1) })
const result = z.object({ type: z.literal('tool-result'), toolName: z.string(), toolCallId: z.string().min(1),
  output: z.object({ type: z.literal('json'), value: z.unknown() }) })
const text = z.object({ type: z.literal('text'), text: z.string() })
const visible = (value: string) => Boolean(value.trim() && value.trim() !== QUIET_REPLY)

// Only the closed, server-projected root turn can answer. A tool name in
// prose, a reasoning part, a no_reply, or an unmatched result is no receipt.
function evidence(messages: readonly unknown[]) {
  const questions = new Set<string>()
  let triedDispatch = false
  let answer = false, quiet = false, failed = false, stopped = false
  for (const raw of messages) {
    const item = message.safeParse(raw).data
    if (!item) continue
    if (item.role === 'assistant') {
      failed ||= Boolean(item.mikkaFailure)
      stopped ||= Boolean(item.mikkaStopped)
      if (typeof item.content === 'string') { answer ||= visible(item.content); continue }
      for (const part of item.content) {
        const parsed = call.safeParse(part).data
        if (!parsed) { answer ||= visible(text.safeParse(part).data?.text ?? ''); continue }
        if (parsed.toolName === 'no_reply') quiet = true
        if (parsed.toolName === 'ask_question') questions.add(parsed.toolCallId)
        triedDispatch ||= dispatchesBotTask(parsed.toolName)
      }
    } else if (Array.isArray(item.content)) {
      for (const part of item.content) {
        const parsed = result.safeParse(part).data
        if (parsed?.toolName === 'ask_question') questions.delete(parsed.toolCallId)
      }
    }
  }
  return { answer: answer && !quiet, stopped, failed, triedDispatch, question: questions.size > 0 }
}

/** Eve itself owns the open interaction and its eventual answer. */
export async function waitForBotAnswer(scope: EveScope, eventId: string) {
  if (scope.surface !== 'web') return
  const { db } = await import('../db')
  const { botChatLockSql } = await import('./submission')
  await db.transaction(async tx => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${botChatLockSql(scope.ownerId, scope.botId)},0))`)
    const { rows: [home] } = await tx.execute<{ id: string }>(sql`SELECT th.id FROM ${threads} th
      JOIN ${factoryTasks} t ON t."threadId"=th.id AND t."attemptId"=${eventId} AND t.reason='foreman'
      WHERE th.kind='bot_home' AND th.workspace_id=${scope.workspaceId} AND th.owner_id=${scope.ownerId}
        AND th.bot_id=${scope.botId} AND th.archived_at IS NULL`)
    if (home) await waitForForemanAnswer(tx, { ...scope, threadId: home.id }, eventId)
  })
}

/** Called under the Bot chat lock. Unrelated wakes, schedules, summaries and
 * superseded events cannot settle the current personal message. */
export async function settleBotForeman(tx: Tx, scope: Home, eventId: string, outcome: TurnOutcome, messages: readonly unknown[]) {
  const facts = evidence(messages)
  const { rows: [source] } = await tx.execute<{ threadId: string; workspaceId: string; reserved: boolean; delegated: boolean; question: boolean }>(sql`
    SELECT t."threadId", t."workspaceId", intake.output ? 'delegation' AS reserved, EXISTS (
      SELECT 1 FROM ${factoryTasks} child JOIN ${factoryAttempts} a ON a."taskId"=child.id
      JOIN ${agentRuns} r ON r.id=a."runId" AND r."issueId"=child."issueId" AND r."userId"=child."userId"
        AND r."workspaceId"=child."workspaceId" AND r."deletedAt" IS NULL AND r."threadReplacedBy" IS NULL
      JOIN ${threads} work ON work.id=r.thread_id AND work.kind='work' AND work.archived_at IS NULL
        AND work.owner_id=r."userId" AND work.workspace_id=r."workspaceId" AND work.bot_id=r."botId" AND work.issue_id=r."issueId"
      WHERE child."userId"=t."userId" AND child."workspaceId"=t."workspaceId" AND child."botId"=t."botId"
        AND child.id=${jsonbSafeUuid(sql`intake.output->'botDelegation'`,'taskId')} AND a.id=${jsonbSafeUuid(sql`intake.output->'botDelegation'`,'attemptId')}
        AND r.id=${jsonbSafeUuid(sql`intake.output->'botDelegation'`,'runId')} AND a.stage=intake.output#>>'{delegation,stage}'
    ) AS delegated, EXISTS (
      SELECT 1 FROM ${factoryTasks} child
      WHERE child."sourceEventId"=COALESCE(${jsonbSafeUuid(sql`e.payload`, 'taskRequestSourceEventId')},e.id)
        AND child."userId"=t."userId" AND child."workspaceId"=t."workspaceId"
        AND child."botId"=t."botId" AND ((child.stage='clarify' AND child.status='waiting') OR EXISTS (
          SELECT 1 FROM factory_questions q WHERE q."taskId"=child.id AND q."userId"=child."userId"
            AND q."candidateId" IS NOT DISTINCT FROM child."candidateId" AND ${sql.raw(activeFactoryQuestion)}))
    ) AS question FROM ${factoryTasks} t
    JOIN ${factoryAttempts} intake ON intake.id=t."attemptId" AND intake."taskId"=t.id
    JOIN ${threads} home ON home.id=t."threadId" AND home.kind='bot_home' AND home.owner_id=t."userId"
      AND home.bot_id=t."botId" AND home.workspace_id=t."workspaceId" AND home.archived_at IS NULL
    JOIN ${coordinatorEvents} e ON e.id=t."attemptId" AND e."userId"=t."userId" AND e."botId"=t."botId"
      AND e.kind='user_message' AND e.payload->>'source'='person' AND e."deliveredAt" IS NOT NULL
    WHERE t."attemptId"=${eventId} AND t."userId"=${scope.ownerId} AND t."botId"=${scope.botId}
      ${scope.workspaceId ? sql`AND t."workspaceId"=${scope.workspaceId}` : sql``}
      AND t.reason='foreman' AND t.status IN ('running','waiting') AND t.stage='clarify' AND t."issueId" IS NULL`)
  if (!source) return
  const disposition: ForemanOutcome = outcome === 'cancelled' || facts.stopped ? 'cancelled'
    : source.delegated ? 'execution'
    : outcome !== 'completed' ? 'failed'
    : source.question || facts.question ? 'question'
    : facts.failed || source.reserved || facts.triedDispatch || !facts.answer ? 'failed' : 'answer'
  await settleForemanTurn(tx, { ...scope, workspaceId: source.workspaceId, threadId: source.threadId }, eventId, disposition)
}

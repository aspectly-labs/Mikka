import 'server-only'
import { splitChatFiles } from '@mikka/protocol/chat-attachments'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { sql } from 'drizzle-orm'
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import type { PoolClient } from 'pg'
import { ActionFailureError } from '../action-error'
import { recordPersonalSubmission } from '../coordinator/record-submission'
import { agentRuns, coordinatorEvents, coordinatorMessages, factoryAttempts, factoryTasks, threads } from '../db/schema'
import type { ThreadForemanInput, ThreadForemanResult } from '../eve/foreman/contract'
import type { Delegation } from '../factory/foreman-decision'
import { admitForemanTurn, authorizeForemanDelegation, settleForemanTurn, waitForForemanAnswer, type ForemanOutcome } from '../factory/foreman'
import { activeFactoryQuestion } from '../factory/public-flow'
import { historyModelLabel } from '../history-model'
import { botChatChanged } from '../live/chats'
import { coordinatorSessionChanged } from '../live/coordinator-session'
import { jsonbSafeUuid } from '../primitives/jsonb-predicates'
import { credentialMasker, maskDeep } from '../secrets/mask'
import { cleanShortTitle, isCjk } from '../short-title'
import { appendHomeReply, markHomeFailure } from '../tenant-data/work-thread-state'
import { createThread, ensureBotHomeThread } from './store'

type Home = Pick<ThreadForemanInput, 'workspaceId' | 'botId' | 'ownerId'>
type HomeDb = Pick<NodePgDatabase, 'execute'>
type HomeTx = PoolClient | HomeDb
type ChatEvent = {
  id: string
  kind: string
  runId: string | null
  issueId: string | null
  payload: Record<string, unknown>
  tier: string | null
  createdAt: string | Date
}

function asDb(tx: HomeTx): HomeDb {
  return 'execute' in tx ? tx : drizzle(tx)
}

/** The bot chat's one lock: acceptance, a stop before the turn and an outbox claim never interleave (stop-before-turn.ts). */
export const botChatLockSql = (ownerId: string, botId: string) => `bot-chat:${ownerId}:${botId}`

export async function lockBotChat(tx: HomeTx, { ownerId, botId }: Pick<Home, 'ownerId' | 'botId'>) {
  await asDb(tx).execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${botChatLockSql(ownerId, botId)},0))`)
}

export async function notifyBotChatChanged(tx: HomeTx, { ownerId, botId }: Pick<Home, 'ownerId' | 'botId'>) {
  const database = asDb(tx)
  await botChatChanged(database, ownerId, botId)
  await coordinatorSessionChanged(database, ownerId, botId)
}

/** The person's stored message for an accepted (or stopped) event: the same projection either way. */
export async function projectEventMessage(
  tx: HomeTx,
  scope: Pick<Home, 'ownerId' | 'botId'>,
  event: ChatEvent,
  accepted = true,
  failure?: 'threadReplaced',
) {
  const database = asDb(tx)
  const [{ sourcedEventMessage }, { eventPrompt }] = await Promise.all([
    import('../coordinator/message-safety'), import('../coordinator/context'),
  ])
  if (!accepted) {
    await settleHostedBotTurn(database, scope, event.id, failure ? 'failed' : 'cancelled', failure ? { failureCode: failure } : undefined)
  }
  // Input stopped before its turn is no eve input: unmarked, it never reads as a turn eve still runs (nativePendingForChat).
  const message = maskDeep({
    ...sourcedEventMessage(
      { ...event, createdAt: new Date(event.createdAt), deliveredAt: new Date() } as Parameters<typeof sourcedEventMessage>[0],
      eventPrompt(event as Parameters<typeof eventPrompt>[0]),
    ),
    ...(accepted ? { mikkaEveAccepted: true } : {}),
    ...(failure ? { mikkaFailure: failure } : {}),
  }, credentialMasker)
  await database.execute(sql`INSERT INTO ${coordinatorMessages}(id,"userId","botId",position,message)
    SELECT ${randomUUID()}::uuid,${scope.ownerId},${scope.botId}::uuid,coalesce(max(position),0)+1,${JSON.stringify(message)}::jsonb
    FROM ${coordinatorMessages} WHERE "userId"=${scope.ownerId} AND "botId"=${scope.botId}::uuid`)
}

/** Caller owns the Bot chat lock and the newly inserted personal event. */
export async function admitHostedBotMessage(
  tx: Pick<NodePgDatabase, 'select' | 'insert' | 'execute'>,
  scope: Home,
  eventId: string,
  expectedQuestionId?: string | null,
  options: { message?: string; sessionId?: string | null } = {},
) {
  const home = await ensureBotHomeThread(tx, scope)
  if (!home || !home.environmentId) throw new ActionFailureError('botNotFound')
  await admitForemanTurn(tx, { ...scope, threadId: home.id, expectedQuestionId }, eventId)
  // Supersede any prior open turn on bot_home before inserting the newly admitted turn.
  await tx.execute(sql`UPDATE factory_thread_turns
    SET outcome='cancelled', finished_at=clock_timestamp()
    WHERE thread_id=${home.id}::uuid AND owner_id=${scope.ownerId} AND workspace_id=${scope.workspaceId}::uuid
      AND outcome IS NULL AND attempt_id<>${eventId}::uuid`)
  const message = options.message ?? ''
  const requestHash = createHash('sha256').update(JSON.stringify({ eventId, message })).digest('hex')
  await tx.execute(sql`INSERT INTO factory_thread_turns (
      attempt_id, thread_id, owner_id, workspace_id, bot_id, environment_id,
      request_id, request_hash, message, settings, runtime, session_id, home_event_id, created_at
    ) VALUES (
      ${eventId}::uuid, ${home.id}::uuid, ${scope.ownerId}, ${scope.workspaceId}::uuid, ${scope.botId}::uuid, ${home.environmentId}::uuid,
      ${eventId}::uuid, ${requestHash}, ${message}, '{}'::jsonb, '{}'::jsonb, ${options.sessionId ?? null}, ${eventId}::uuid, clock_timestamp()
    ) ON CONFLICT (attempt_id) DO NOTHING`)
  return { threadId: home.id, environmentId: home.environmentId, attemptId: eventId }
}

/** Mark the active hosted Bot Home turn as waiting on an interactive question. */
export async function waitForBotAnswer(scope: Home & { surface?: string }, eventId: string) {
  if (scope.surface && scope.surface !== 'web') return
  const { db } = await import('../db')
  await db.transaction(async tx => {
    await lockBotChat(tx, scope)
    const { rows: [row] } = await tx.execute<{ threadId: string }>(sql`
      SELECT t."threadId" FROM ${factoryTasks} t
      JOIN ${factoryAttempts} intake ON intake.id=t."attemptId" AND intake."taskId"=t.id
      JOIN ${threads} home ON home.id=t."threadId" AND home.owner_id=t."userId"
        AND home.bot_id=t."botId" AND home.workspace_id=t."workspaceId"
        AND home.kind='bot_home' AND home.archived_at IS NULL
      WHERE t."userId"=${scope.ownerId} AND t."workspaceId"=${scope.workspaceId}::uuid
        AND t."botId"=${scope.botId}::uuid AND t."issueId" IS NULL AND t.reason='foreman'
        AND intake.id=${eventId}::uuid`)
    if (!row) return
    await waitForForemanAnswer(tx, { ...scope, threadId: row.threadId }, eventId)
    await notifyBotChatChanged(tx, scope)
  })
}

/** Settle a hosted Bot Home turn from explicit turn outcome, DB delegation receipts, and visible reply presence. */
export async function settleHostedBotTurn(
  tx: HomeTx,
  scope: Pick<Home, 'ownerId' | 'botId'> & { workspaceId?: string },
  eventId: string,
  outcome: 'completed' | 'failed' | 'cancelled',
  options: { response?: string | null; failureCode?: string | null } = {},
) {
  const database = asDb(tx)
  const { rows: [source] } = await database.execute<{
    threadId: string
    workspaceId: string
    reserved: boolean
    awaitingAnswer: boolean
    delegatedRunId: string | null
    question: boolean
  }>(sql`
    SELECT t."threadId", t."workspaceId", intake.output ? 'delegation' AS reserved,
      (t.status='waiting' AND intake.status='waiting') AS "awaitingAnswer",
      (SELECT r.id FROM ${factoryTasks} child JOIN ${factoryAttempts} a ON a."taskId"=child.id
        JOIN ${agentRuns} r ON r.id=a."runId" AND r."issueId"=child."issueId" AND r."userId"=child."userId"
          AND r."workspaceId"=child."workspaceId" AND r."deletedAt" IS NULL AND r."threadReplacedBy" IS NULL
        JOIN ${threads} work ON work.id=r.thread_id AND work.kind='work' AND work.archived_at IS NULL
          AND work.owner_id=r."userId" AND work.workspace_id=r."workspaceId" AND work.bot_id=r."botId" AND work.issue_id=r."issueId"
        WHERE child."userId"=t."userId" AND child."workspaceId"=t."workspaceId" AND child."botId"=t."botId"
          AND child.id=${jsonbSafeUuid(sql`intake.output->'botDelegation'`, 'taskId')}
          AND a.id=${jsonbSafeUuid(sql`intake.output->'botDelegation'`, 'attemptId')}
          AND r.id=${jsonbSafeUuid(sql`intake.output->'botDelegation'`, 'runId')}
          AND a.stage=intake.output#>>'{delegation,stage}'
        LIMIT 1) AS "delegatedRunId",
      EXISTS (SELECT 1 FROM ${factoryTasks} child
        WHERE child."sourceEventId"=COALESCE(${jsonbSafeUuid(sql`e.payload`, 'taskRequestSourceEventId')},e.id)
          AND child."userId"=t."userId" AND child."workspaceId"=t."workspaceId"
          AND child."botId"=t."botId" AND ((child.stage='clarify' AND child.status='waiting') OR EXISTS (
            SELECT 1 FROM factory_questions q WHERE q."taskId"=child.id AND q."userId"=child."userId"
              AND q."candidateId" IS NOT DISTINCT FROM child."candidateId" AND ${sql.raw(activeFactoryQuestion)}))
      ) AS question
    FROM ${factoryTasks} t
    JOIN ${factoryAttempts} intake ON intake.id=t."attemptId" AND intake."taskId"=t.id
    JOIN ${threads} home ON home.id=t."threadId" AND home.kind='bot_home' AND home.owner_id=t."userId"
      AND home.bot_id=t."botId" AND home.workspace_id=t."workspaceId" AND home.archived_at IS NULL
    JOIN ${coordinatorEvents} e ON e.id=t."attemptId" AND e."userId"=t."userId" AND e."botId"=t."botId"
      AND e.kind='user_message' AND e.payload->>'source'='person' AND e."deliveredAt" IS NOT NULL
    WHERE t."attemptId"=${eventId}::uuid AND t."userId"=${scope.ownerId} AND t."botId"=${scope.botId}::uuid
      ${scope.workspaceId ? sql`AND t."workspaceId"=${scope.workspaceId}::uuid` : sql``}
      AND t.reason='foreman' AND t.status IN ('running','waiting') AND t.stage='clarify' AND t."issueId" IS NULL`)
  if (!source) return
  const response = options.response?.trim() || null
  // A committed child delegation survives turn interruption; an unfulfilled reservation or empty reply fails.
  const disposition: ForemanOutcome = outcome === 'cancelled' ? 'cancelled'
    : source.delegatedRunId ? 'execution'
    : outcome !== 'completed' ? 'failed'
    : source.question || (source.awaitingAnswer && !response) ? 'question'
    : source.reserved || !response ? 'failed' : 'answer'
  await settleForemanTurn(database, { ...scope, workspaceId: source.workspaceId, threadId: source.threadId }, eventId, disposition)
  await database.execute(sql`UPDATE factory_thread_turns
    SET outcome=${disposition},
        response=${disposition === 'answer' || disposition === 'question' ? response : null},
        worker_run_id=${source.delegatedRunId ?? null},
        failure_code=${disposition === 'failed' ? options.failureCode ?? 'turn_failed' : null},
        finished_at=clock_timestamp()
    WHERE attempt_id=${eventId}::uuid AND owner_id=${scope.ownerId} AND workspace_id=${source.workspaceId}::uuid
      AND bot_id=${scope.botId}::uuid AND thread_id=${source.threadId}::uuid AND outcome IS NULL`)
}

/** Bot and New Thread share admission. The Bot additionally owns its Home
 * transcript and the personal event that the rest of the UI observes. */
export async function admitDeviceHome(client: PoolClient, scope: Home, requestId: string, message: string, expectedQuestionId?: string | null, filesValidated = false) {
  const { ownerId, botId, workspaceId } = scope
  await lockBotChat(client, scope)
  const tx = drizzle(client)
  const home = await ensureBotHomeThread(tx, scope)
  if (!home) throw new ActionFailureError('botNotFound')
  const active = await client.query(`SELECT 1 FROM factory_thread_turns
    WHERE thread_id=$1 AND owner_id=$2 AND workspace_id=$3 AND outcome IS NULL`, [home.id, ownerId, workspaceId])
  if (active.rowCount) throw new ActionFailureError('threadCannotContinue')
  const recorded = await recordPersonalSubmission(tx, ownerId, message, {
    botId, submissionId: requestId, expectedQuestionId, ...(filesValidated ? { filesValidated: true as const } : {}),
  }, async () => { throw new ActionFailureError('messageRequired') })
  if (recorded.duplicate) throw new ActionFailureError('submissionConflict')
  const { eventId } = recorded
  const { attemptId } = await admitForemanTurn(client, { ...scope, threadId: home.id, expectedQuestionId }, eventId)
  const { rows: [event] } = await client.query<ChatEvent>(`UPDATE coordinator_events SET "deliveredAt"=clock_timestamp()
    WHERE id=$1 AND "userId"=$2 AND "botId"=$3 AND kind='user_message' AND "deliveredAt" IS NULL
    RETURNING id,kind,"runId","issueId",payload,tier,"createdAt"`, [eventId, ownerId, botId])
  if (!event) throw new ActionFailureError('submissionConflict')
  await projectEventMessage(tx, scope, event)
  await notifyBotChatChanged(client, scope)
  return { threadId: home.id, eventId, attemptId }
}

export function threadTitle(message: string) {
  const { text, files } = splitChatFiles(message)
  const title = text.trim() || files[0]?.name || message
  return cleanShortTitle(title, isCjk(title)) ?? Array.from(title).slice(0, 36).join('')
}

// The dispatch gets a real, separate work thread. A failed dispatch rolls
// both this thread and the handoff back inside the same Factory transaction.
export async function admitChildThread(client: PoolClient, scope: ThreadForemanInput, environmentId: string, message: string, authorization: Delegation) {
  const { ownerId, botId, workspaceId } = scope
  const child = await createThread(drizzle(client), { ownerId, botId, workspaceId, environmentId, title: threadTitle(message) })
  const binding = { ownerId, botId, workspaceId, threadId: child.id }
  const { attemptId } = await admitForemanTurn(client, binding, randomUUID())
  const { outcome, needsSpec } = authorization
  const accepted = await authorizeForemanDelegation(client, binding, attemptId, { outcome, needsSpec })
  if (!isDeepStrictEqual(accepted, authorization)) throw new ActionFailureError('threadReplaced')
  await settleForemanTurn(client, binding, attemptId, 'execution')
  await client.query(`UPDATE factory_attempts SET output=output||jsonb_build_object('delegatedBy',$2::text)
    WHERE id=$1`, [attemptId, scope.attemptId])
  return { ...binding, attemptId }
}

export async function projectHomeResult(client: PoolClient, input: ThreadForemanInput,
  result: ThreadForemanResult, model: string | null, runId?: string, failure?: string) {
  await lockBotChat(client, input)
  if (result.kind === 'failed') {
    await client.query(...markHomeFailure(input, failure ?? 'coordinatorUnavailable'))
  } else {
    const mikkaModel = result.kind === 'answer' || result.kind === 'question' ? historyModelLabel(model) : undefined
    const reply = maskDeep({
      role: 'assistant', content: result.kind === 'execution' ? '' : result.text,
      mikkaAttemptId: input.attemptId,
      ...(mikkaModel ? { mikkaModel } : {}),
      ...(result.kind === 'cancelled' ? { mikkaStopped: true } : {}), ...(runId ? { mikkaFactoryRunId: runId } : {}),
    }, credentialMasker)
    await client.query(...appendHomeReply(input, randomUUID(), reply))
  }
  await notifyBotChatChanged(client, input)
}

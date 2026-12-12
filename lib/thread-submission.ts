import 'server-only'
import { threadModelKey, type ThreadModelChoice } from './thread-model-choice'
import type { Pool } from 'pg'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { z } from 'zod'
import { ActionFailureError } from './action-error'
import { factoryEventId } from './factory/event-id'
import { runChanged } from './live/panels'
import type { CodexGoalIntent } from '@mikka/protocol/run'
import type { GitHubThreadEvent } from '@mikka/protocol/slash-commands'
import { agentRuns, runMessages } from './db/schema'
import type { OwnedThread } from './thread-lifecycle-owner'
import type { ThreadMessageControl } from './thread-continue'
import { sameQueuedControl } from './thread-delivery-queue'
import { standaloneRunBound } from './tenant-data/thread-bindings'

export type ThreadSubmissionResult = { runId: string; continued: boolean }
type Input = {
  userId: string; requestId: string; rootRunId: string; requestedRunId: string
  previousRunId: string; issueId: string | null; botId: string | null; text: string; modelChoice?: ThreadModelChoice
  expectedCodexPlan?: boolean
  delivery?: 'queue' | 'steer' | 'interrupt' | 'afterRun' | 'version'
  queueControl?: ThreadMessageControl
  codexGoal?: CodexGoalIntent
  mode: 'message' | 'continuation'
  systemEvent?: GitHubThreadEvent
  orchestrated?: boolean
}
const resultSchema = z.object({ runId: z.uuid(), continued: z.boolean() }).strict()
const wakeRefusalSchema = z.enum(['threadReplaced', 'threadDeliveryUnavailable', 'runNotFound'])

/** New Thread commands address the latest turn. A lost acknowledgement must
 * replay the original target even if the send itself advanced the chain.
 * The send path still verifies the complete payload and owner receipt. */
export async function threadReplyTarget(pool: Pool, userId: string, chain: OwnedThread, requestId?: string) {
  if (!requestId) return chain.latestRunId
  if (!z.uuid().safeParse(requestId).success) throw new ActionFailureError('validationGeneric')
  const key = JSON.stringify([userId, requestId.toLowerCase()])
  const { rows } = await pool.query<{ requestedRunId: string }>(`
    SELECT payload#>>'{threadSubmission,requestedRunId}' AS "requestedRunId"
      FROM coordinator_events WHERE id=$1 AND "userId"=$2
    UNION ALL
    SELECT "requestedRunId"::text FROM thread_queued_messages WHERE id=$3 AND "userId"=$2`,
  [factoryEventId('thread-submission', key), userId, factoryEventId('thread-queue', key)])
  if (!rows.length) return chain.latestRunId
  if (rows.length !== 1 || !chain.attempts.some(attempt => attempt.runId === rows[0].requestedRunId))
    throw new ActionFailureError('submissionConflict')
  return rows[0].requestedRunId
}

// The queue can outlive a process that committed its intent but never
// entered continueStandaloneThread. That transaction locks the Thread and
// rechecks the latest Run before inserting the exact dispatch key.
async function pendingStandaloneClaim(pool: Pool, input: Input, requestId: string) {
  if (input.delivery !== 'afterRun' || input.issueId !== null || input.botId !== null ||
    input.mode !== 'continuation' || input.orchestrated || input.requestedRunId !== input.previousRunId) return false
  const { rows: [claim] } = await pool.query<{ workspaceId: string; text: string }>(`SELECT "workspaceId",text FROM thread_queued_messages
    WHERE id=$1 AND "userId"=$2 AND "rootRunId"=$3 AND "claimRunId"=$4
      AND status='delivering' AND "claimMode"='afterRun' AND "systemEvent" IS NULL`,
  [requestId, input.userId, input.rootRunId, input.previousRunId])
  return Boolean(claim && claim.text.trim() === input.text &&
    await standaloneRunBound(pool, input.userId, claim.workspaceId, input.previousRunId))
}

/** A client ID belongs to one owner and immutable thread/payload. Only
 * durable queue claims and the host's question adapter may retry admission. */
export async function submitThreadOnce(pool: Pool, input: Input,
  deliver: (sourceEventId: string) => Promise<ThreadSubmissionResult>,
  recoverQuestion?: (sourceEventId: string, previousRunId: string, receiptOnly: boolean) => Promise<ThreadSubmissionResult | null>,
): Promise<ThreadSubmissionResult> {
  const requestId = z.uuid().parse(input.requestId).toLowerCase()
  const id = factoryEventId('thread-submission', JSON.stringify([input.userId, requestId]))
  const kind = input.systemEvent ? 'thread_system_event' : 'user_message'
  const binding = { requestId, rootRunId: input.rootRunId, requestedRunId: input.requestedRunId, mode: input.mode, expectedCodexPlan: input.expectedCodexPlan, ...(input.modelChoice ? { modelKey: threadModelKey(input.modelChoice) } : {}), ...(input.delivery ? { delivery: input.delivery } : {}),
    ...(input.delivery === 'queue' ? { queueControl: input.queueControl ?? null } : {}),
    ...(input.codexGoal ? { codexGoal: { id: input.codexGoal.id, tokenBudget: input.codexGoal.tokenBudget, resume: input.codexGoal.resume } } : {}) }
  // Queue and immediate delivery share one client request namespace. Acquire
  // the lock before the receipt read so concurrent intents see the winner.
  const client = await pool.connect()
  let inserted: boolean
  try {
    await client.query('BEGIN')
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))', [id])
    const queued = await client.query('SELECT 1 FROM thread_queued_messages WHERE "userId"=$1 AND "requestId"=$2', [input.userId, requestId])
    if (queued.rowCount) throw new ActionFailureError('submissionConflict')
    const receipt = await client.query(`INSERT INTO coordinator_events
    (id,"userId","botId","issueId",kind,"dedupeKey",payload,tier,"deliveredAt")
    VALUES($1,$2,$3,$4,$7,$5,$6,'background',now()) ON CONFLICT DO NOTHING RETURNING id`,
  [id, input.userId, input.botId, input.issueId, `thread-submission:${id}`,
    JSON.stringify({ text: input.text, source: 'thread_continuation', previousRunId: input.previousRunId,
      postedToChat: true, threadSubmission: binding, ...(input.systemEvent ? { threadSystemEvent: input.systemEvent } : {}) }), kind])
    inserted = Boolean(receipt.rowCount)
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally { client.release() }
  const { rows: [event] } = await pool.query(`SELECT "userId","botId","issueId",kind,payload
    FROM coordinator_events WHERE id=$1`, [id])
  const recorded = event?.payload?.threadSubmission
  if (!event || event.userId !== input.userId || event.botId !== input.botId || event.issueId !== input.issueId
    || event.kind !== kind || event.payload?.source !== 'thread_continuation'
    || event.payload?.threadSystemEvent?.id !== input.systemEvent?.id
    || event.payload?.text !== input.text || recorded?.requestId !== binding.requestId
    || recorded?.delivery !== binding.delivery
    // Older continuation receipts predate the native/literal distinction.
    || (recorded?.queueControl !== undefined && !sameQueuedControl(recorded.queueControl ?? undefined, input.queueControl))
    || recorded?.modelKey !== binding.modelKey
    || recorded?.codexGoal?.id !== binding.codexGoal?.id || recorded?.codexGoal?.tokenBudget !== binding.codexGoal?.tokenBudget
    || recorded?.codexGoal?.resume !== binding.codexGoal?.resume
    || recorded?.expectedCodexPlan !== binding.expectedCodexPlan
    || recorded?.rootRunId !== binding.rootRunId || recorded?.requestedRunId !== binding.requestedRunId
    || !['message','continuation'].includes(recorded?.mode)
    || !z.uuid().safeParse(event.payload?.previousRunId).success) throw new ActionFailureError('submissionConflict')
  const previousRunId: string = event.payload.previousRunId

  const showOnce = async (result: ThreadSubmissionResult) => {
    if (input.codexGoal?.resume) return
    // A recovered Factory acceptance can precede the original response's
    // display row. This is history only: the target already reached its epoch.
    const shown = await drizzle(pool).execute(sql`INSERT INTO ${runMessages}(id,"runId","userId",text,origin,"mailboxWakeDepth","deliveredAt")
      SELECT ${id},id,${input.userId},${input.text},${input.systemEvent || input.orchestrated ? 'peer' : 'owner'},-1,now() FROM ${agentRuns}
      WHERE id=${result.runId} AND "userId"=${input.userId} AND "issueId" IS NOT DISTINCT FROM ${input.issueId}::uuid
      ON CONFLICT DO NOTHING RETURNING id`)
    if (shown.rowCount) await runChanged(pool, result.runId)
  }
  const saveResult = async (result: ThreadSubmissionResult) => {
    const { rows: [saved] } = await pool.query(`UPDATE coordinator_events
      SET payload=jsonb_set(payload,'{threadSubmission,result}',coalesce(payload#>'{threadSubmission,result}',$3::jsonb))
      WHERE id=$1 AND "userId"=$2 RETURNING payload#>'{threadSubmission,result}' AS result`,
    [id, input.userId, JSON.stringify(result)])
    return resultSchema.parse(saved?.result)
  }
  const readOutcome = async (): Promise<ThreadSubmissionResult | null> => {
    const { rows: [current] } = await pool.query(`SELECT payload->'threadSubmission'->'result' AS result
      FROM coordinator_events WHERE id=$1 AND "userId"=$2`, [id, input.userId])
    const saved = resultSchema.safeParse(current?.result)
    if (saved.success) return saved.data
    if (input.systemEvent) {
      const key = `thread:${previousRunId}:${id}`
      const localReceipt = factoryEventId('host-dispatch', `${input.userId}:${key}`)
      const cloudReceipt = factoryEventId('host-dispatch', `${input.userId}:coordinator:${key}`)
      const { rows: [admitted] } = await drizzle(pool).execute<{ id: string }>(sql`SELECT r.id FROM factory_events e
        JOIN factory_tasks t ON t.id=e."taskId" JOIN ${agentRuns} r ON r.id::text=e.result->>'runId'
        WHERE r."userId"=${input.userId} AND r."issueId"=${input.issueId} AND r."continuesRunId"=${previousRunId}
          AND t."userId"=r."userId" AND t."issueId"=r."issueId" AND t."botId" IS NOT DISTINCT FROM ${input.botId}::uuid
          AND e."eventId" IN (${localReceipt},${cloudReceipt}) LIMIT 1`)
      if (!admitted) return null
      const result = { runId: admitted.id, continued: true }
      await showOnce(result)
      return saveResult(result)
    }
    // request_epoch was committed with the target advance. Even if another
    // request has superseded it, this receipt remains accepted history. Never
    // call advance/stop on replay, and never treat result.task as live state.
    const { rows: [accepted] } = await pool.query(`SELECT a."runId"
      FROM factory_events e JOIN factory_tasks t ON t.id=e."taskId"
      LEFT JOIN LATERAL (SELECT fa."runId" FROM factory_attempts fa JOIN agent_runs r ON r.id=fa."runId"
        WHERE fa."taskId"=t.id AND fa.stage='execute' AND r."userId"=$2 AND r."issueId"=$3
          AND (fa.output->>'requestEpoch'=$1::text OR fa.id::text=e.result->'task'->>'attemptId')
        ORDER BY fa.position,fa.id LIMIT 1) a ON true
      WHERE e."eventId"=$4 AND t."userId"=$2 AND t."issueId"=$3
        AND t."botId" IS NOT DISTINCT FROM $5::uuid AND e.request->>'kind'='request_epoch'
        AND e.request->>'sourceEventId'=$1::text AND e.request->>'previousRunId'=$6
        AND e.result->>'requestEpoch'=$1::text`,
    [id, input.userId, input.issueId, factoryEventId('request-epoch', id), input.botId, previousRunId])
    if (accepted && (recorded.mode === 'message' || accepted.runId)) {
      const result = recorded.mode === 'message' ? { runId: previousRunId, continued: false }
        : { runId: accepted.runId, continued: accepted.runId !== previousRunId }
      await showOnce(result)
      return saveResult(result)
    }
    // The normal admission key also survives a response lost after queueing
    // but before the thread's display/link write completed.
    const { rows: [queued] } = await pool.query(`SELECT id FROM agent_runs
      WHERE "userId"=$1 AND "issueId" IS NOT DISTINCT FROM $2::uuid AND "dispatchKey"=$3`,
    [input.userId, input.issueId, `thread:${previousRunId}:${id}`])
    if (queued) {
      const result = { runId: queued.id, continued: queued.id !== previousRunId }
      await showOnce(result)
      return saveResult(result)
    }
    const { rows: [message] } = await drizzle(pool).execute<{ runId: string }>(sql`SELECT m."runId" FROM ${runMessages} m
      JOIN ${agentRuns} r ON r.id=m."runId" WHERE m.id=${id} AND m."userId"=${input.userId} AND r."userId"=${input.userId}
        AND r."issueId" IS NOT DISTINCT FROM ${input.issueId}::uuid AND m.text=${input.text} AND m.origin=${input.orchestrated ? 'peer' : 'owner'}`)
    return message ? saveResult({ runId: message.runId, continued: message.runId !== previousRunId }) : null
  }
  if (!inserted) {
    const outcome = await readOutcome()
    if (outcome) {
      // An answered question can be durable before its VM wake succeeds. A
      // saved acknowledgement permits replay of that exact receipt only;
      // it never authorizes answering a new question or dispatching again.
      if (recorded.mode === 'continuation' && outcome.runId === previousRunId && !outcome.continued)
        await recoverQuestion?.(id, previousRunId, true)
      return outcome
    }
    const refusal = wakeRefusalSchema.safeParse(recorded.refusal)
    if (input.orchestrated && refusal.success) throw new ActionFailureError(refusal.data)
    if (recorded.error === 'threadPlanChanged') throw new ActionFailureError('threadPlanChanged')
    const answer = recorded.mode === 'continuation' ? await recoverQuestion?.(id, previousRunId, false) : null
    if (answer) return saveResult(answer)
    const standalone = input.delivery === 'afterRun' && input.issueId === null && input.botId === null && !input.orchestrated
    if ((standalone || input.systemEvent) && (recorded.mode !== 'continuation' || previousRunId !== input.previousRunId ||
      (standalone && input.requestedRunId !== previousRunId))) throw new ActionFailureError('threadReplaced')
    if (!input.systemEvent && !await pendingStandaloneClaim(pool, input, requestId))
      throw new ActionFailureError('threadSubmissionOutcomeUnconfirmed')
  }
  try { return await saveResult(await deliver(id)) }
  catch (error) {
    // afterRunEnded/notification or the response can fail after the transaction
    // committed. A host receipt can acknowledge it; a missing receipt cannot.
    const outcome = await readOutcome()
    if (outcome) return outcome
    // A legacy wake that lost its task lock can acknowledge this exact refusal on redelivery.
    const refusal = wakeRefusalSchema.safeParse(error instanceof ActionFailureError ? error.code : undefined)
    if (input.orchestrated && refusal.success) await pool.query(`UPDATE coordinator_events
      SET payload=jsonb_set(payload,'{threadSubmission,refusal}',$3::jsonb)
      WHERE id=$1 AND "userId"=$2 AND payload#>'{threadSubmission,result}' IS NULL
        AND payload#>'{threadSubmission,refusal}' IS NULL`, [id, input.userId, JSON.stringify(refusal.data)])
    if (!input.systemEvent && error instanceof ActionFailureError && error.code === 'threadPlanChanged') {
      await pool.query(`UPDATE coordinator_events SET payload=jsonb_set(payload,'{threadSubmission,error}',to_jsonb($3::text))
        WHERE id=$1 AND "userId"=$2`, [id, input.userId, error.code])
    }
    throw error
  }
}

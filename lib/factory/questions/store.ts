import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { actingContext } from '../../activity-actor'
import { wakeCoordinatorAfterCommit } from '../../coordinator/wake-after-commit'
import { withPoolTransaction } from '../../db/pool-transaction'
import { agentRuns } from '../../db/schema'
import { factoryChanged } from '../../live/factory'
import { factoryBinding, FactoryError } from '../contract'
import type { createFactoryDispatch } from '../dispatch'
import { factoryEventId } from '../event-id'
import type { createFactoryStore, FactoryTask } from '../store'
import {
  assertWaiting, legacyQuestionId, parseQuestion, PENDING_QUESTION_STATUSES, questionClosed,
  questionEscalationSchema, questionExpired, questionFingerprint, questionHandoffSchema,
  questionReference, taskStopped, type FactoryQuestion, type QuestionStatus,
} from './contract'
import { questionRuns } from './execution-continuation'
import { questionResumes, type QuestionHost } from './resume'

type Store = ReturnType<typeof createFactoryStore>
type Identity = Pick<FactoryQuestion, 'id' | 'taskId'>
type ReadScope = 'bot' | 'user'
type BotScope = { botId: string; workspaceId: string }

// Both pending collections apply the persisted eligibility before their newest-50 cap.
const pendingQuestionFilter = `q.status = ANY($4::text[])
  AND NOT (q.status IN ('open','waiting_user') AND q."expiresAt" IS NOT NULL AND q."expiresAt"<=clock_timestamp())`;

// The old null Bot namespace can appear in the owner's registered default chat.
// An origin with another recorded Bot or a different workspace never joins it.
const pendingQuestionBotScope = (botParameter: "$4" | "$5") => `EXISTS (
  SELECT 1 FROM bots b WHERE b.id=${botParameter}::uuid AND b."ownerId"=t."userId" AND b."workspaceId"=t."workspaceId"
    AND (t."botId"=b.id OR (t."botId" IS NULL
      AND EXISTS (SELECT 1 FROM coordinator_bots c WHERE c."botId"=b.id AND c."ownerId"=b."ownerId" AND c."workspaceId"=b."workspaceId")
      AND EXISTS (SELECT 1 FROM agent_runs r WHERE r.id=q."originRunId" AND r."userId"=t."userId"
        AND r."issueId"=t."issueId" AND r."workspaceId"=t."workspaceId" AND r."botId" IS NULL AND r.kind IS DISTINCT FROM 'group_chat'
        AND r."agentDefinition"#>>'{executionIdentity,botId}' IS NULL
        AND NOT EXISTS (SELECT 1 FROM computer_run_bindings cb WHERE cb."runId"=r.id
          AND (cb."botId" IS DISTINCT FROM b.id OR cb."ownerId" IS DISTINCT FROM b."ownerId" OR cb."workspaceId" IS DISTINCT FROM b."workspaceId"))))))`;

/** A task read authorizes the issue, source, workspace and (unless explicitly
 * user scoped) Bot. Recheck the question's identity after acquiring that task. */
async function owned(tx: PoolClient, store: Store, userId: string, identity: Identity,
  scope: ReadScope | 'lock', botScope?: BotScope) {
  const access = scope === 'lock' ? store.lockTask : scope === 'user' ? store.readTaskForUser : store.readTask
  const task = await access(tx, userId, identity.taskId)
  const { rows: [q] } = await tx.query<FactoryQuestion>(
    botScope
      ? `SELECT q.* FROM factory_questions q JOIN factory_tasks t ON t.id=q."taskId" AND t."userId"=q."userId" AND t."issueId"=q."issueId"
          WHERE q.id=$1 AND q."userId"=$2 AND t."workspaceId"=$3 AND t."botId" IS NOT DISTINCT FROM $5::uuid
            AND ${pendingQuestionBotScope("$4")}`
      : scope === 'lock'
        ? 'SELECT * FROM factory_questions WHERE id=$1 AND "userId"=$2 FOR UPDATE'
        : 'SELECT * FROM factory_questions WHERE id=$1 AND "userId"=$2',
    botScope ? [identity.id, userId, botScope.workspaceId, botScope.botId, task.botId] : [identity.id, userId],
  )
  if (!q || q.taskId !== task.id || q.issueId !== task.issueId) throw new FactoryError('factoryNotFound')
  return { task, q }
}

async function byId(tx: PoolClient, store: Store, userId: string, id: string, scope: 'lock' | 'bot') {
  const { rows: [identity] } = await tx.query<Identity>(
    'SELECT id, "taskId" FROM factory_questions WHERE id=$1 AND "userId"=$2', [id, userId])
  if (!identity) throw new FactoryError('factoryNotFound')
  return owned(tx, store, userId, identity, scope)
}

function effectiveStatus(task: FactoryTask, q: FactoryQuestion): QuestionStatus {
  if (q.status === 'resolved' || q.status === 'cancelled') return q.status
  if (taskStopped(task)) return 'cancelled'
  if ((q.status === 'open' || q.status === 'waiting_user') && questionExpired(q)) return 'expired'
  if (q.status !== 'expired' && task.candidateId !== q.candidateId) return 'superseded'
  return q.status
}

/** Reads project effective status without taking a write lock. Only a command
 * replay can persist a transition derived from the task or the clock. */
function view(q: FactoryQuestion, task?: FactoryTask) {
  const status = task ? effectiveStatus(task, q) : q.status
  const recoverReference = status === 'blocked' && task?.status === 'blocked' && q.answerId && q.continuationRunId
    ? { expectedFailedRunId: q.continuationRunId, reference: questionReference(q, factoryBinding(task)) }
    : null
  return {
    ...q,
    status,
    reason: status === q.status ? q.reason : `Question ${status}; continuation is not authorized`,
    reference: questionReference(q),
    thread: { taskId: q.taskId, originRunId: q.originRunId },
    ...(task && { recoverReference }),
  }
}

async function transition(tx: PoolClient, task: FactoryTask, id: string, status: QuestionStatus, reason: string) {
  const { rows: [updated] } = await tx.query<FactoryQuestion>(
    'UPDATE factory_questions SET status=$2,reason=$3,revision=revision+1,"updatedAt"=now() WHERE id=$1 RETURNING *',
    [id, status, reason])
  await factoryChanged(tx, task)
  return updated
}

async function replay(tx: PoolClient, task: FactoryTask, q: FactoryQuestion, saved: unknown, request: unknown) {
  if (questionFingerprint(saved) !== questionFingerprint(request)) throw new FactoryError('factoryReplayMismatch')
  const current = view(q, task)
  if (current.status === q.status) return current
  return view(await transition(tx, task, q.id, current.status, current.reason), task)
}

async function emit(tx: PoolClient, task: FactoryTask, runId: string, questionId: string,
  event: 'execution-question' | 'question-escalated', kind: 'run_blocked' | 'run_question', payload: object) {
  const id = factoryEventId(event, questionId)
  await tx.query(`INSERT INTO coordinator_events (id,"userId",kind,"dedupeKey","issueId","runId",payload,"botId")
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT ("dedupeKey") DO NOTHING`,
  [id, task.userId, kind, `${event}:${questionId}`, task.issueId, runId, payload, task.botId])
  wakeCoordinatorAfterCommit(tx, task.userId)
  return id
}

function finish(tx: PoolClient, store: Store, task: FactoryTask, questionId: string, output: Record<string, unknown>,
  status: 'waiting' | 'blocked', reason: string, eventId: string) {
  return store.apply(task.userId, factoryBinding(task), eventId, {
    action: 'finish', status, reason, evidence: [], output: { ...output, questionId },
  }, tx)
}

/** A repeated hand-in must find the original question even after its attempt changed. */
async function record(tx: PoolClient, store: Store, userId: string, runId: string) {
  const { rows: [link] } = await tx.query<{ taskId: string | null }>(`SELECT COALESCE(
    (SELECT "taskId" FROM factory_questions WHERE "originRunId"=$1 AND "userId"=$2),
    (SELECT t.id FROM factory_tasks t JOIN factory_attempts a ON a.id=t."attemptId" AND a."taskId"=t.id
      WHERE a."runId"=$1 AND t."userId"=$2)
  ) AS "taskId"`, [runId, userId])
  if (!link.taskId) throw new FactoryError('factoryQuestionUnbound')
  const task = await store.lockTask(tx, userId, link.taskId)
  if (taskStopped(task)) throw new FactoryError('factoryStopped')
  const [run] = await questionRuns(tx, task, [runId])
  if (!run || run.status !== 'stopped' || (run.stopReason !== 'asked_human' && run.stopReason !== 'blocked') ||
      !run.sessionId || run.stopRequestedAt) throw new FactoryError('factoryQuestionRunMismatch')
  const report = run.report as { question?: unknown; openQuestions?: string[]; blockedOn?: string; summary?: string } | null
  const blocked = run.stopReason === 'blocked'
  const handoff = parseQuestion(questionHandoffSchema, report?.question ?? {
    questionId: legacyQuestionId(runId),
    kind: blocked ? 'external' : 'decision',
    question: (report?.openQuestions?.join('\n') || report?.blockedOn || 'Missing execution input').slice(0, 4000),
    context: String(report?.summary ?? '').slice(0, 4000),
  })
  const { questionId, question } = handoff
  const request = { handoff, originRunId: runId, originSessionId: run.sessionId }
  const { rows: [prior] } = await tx.query<FactoryQuestion>(
    'SELECT * FROM factory_questions WHERE "originRunId"=$1 FOR UPDATE', [runId])
  if (prior) {
    if (prior.userId !== userId || prior.issueId !== task.issueId || prior.taskId !== task.id)
      throw new FactoryError('factoryReplayMismatch')
    return replay(tx, task, prior, prior.request, request)
  }
  if (task.status !== 'running' || !['spec', 'execute', 'review', 'verify', 'monitor'].includes(task.stage))
    throw new FactoryError('factoryTransition')
  const { rows: [attempt] } = await tx.query(
    'SELECT "candidateId",output FROM factory_attempts WHERE id=$1 AND "taskId"=$2 AND "runId"=$3',
    [task.attemptId, task.id, runId])
  if (!attempt || attempt.candidateId !== task.candidateId) throw new FactoryError('factoryQuestionRunMismatch')

  const eventId = await emit(tx, task, runId, questionId, 'execution-question', blocked ? 'run_blocked' : 'run_question', {
    ...handoff, reason: question, taskId: task.id, originRunId: runId,
    originSessionId: run.sessionId, assessment: 'orchestrator_first',
  })
  const state = await finish(tx, store, task, questionId, attempt.output, 'waiting', question, factoryEventId('question-wait', questionId))
  const { rows: [q] } = await tx.query<FactoryQuestion>(`INSERT INTO factory_questions
    (id,"userId","issueId","taskId","attemptId","candidateId",stage,"originRunId","originSessionId","originRevision",
      "waitingBinding",kind,question,context,options,request,status,reason,"sourceEventId","expiresAt")
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,'open',$13,$17,now()+interval '24 hours') RETURNING *`,
  [questionId, userId, task.issueId, task.id, task.attemptId, task.candidateId, task.stage, runId, run.sessionId,
    task.revision, factoryBinding(state.task), handoff.kind, question, handoff.context ?? '', JSON.stringify(handoff.options), request, eventId])
  return view(q)
}

async function escalate(tx: PoolClient, task: FactoryTask, q: FactoryQuestion, input: z.infer<typeof questionEscalationSchema>) {
  if (taskStopped(task)) throw new FactoryError('factoryStopped')
  if (q.escalationEventId) {
    if (q.escalationEventId !== input.eventId) throw new FactoryError('factoryReplayMismatch')
    return replay(tx, task, q, q.escalationRequest, input)
  }
  assertWaiting(task, q, input.reference)
  await emit(tx, task, q.originRunId, q.id, 'question-escalated', 'run_question', {
    questionId: q.id, question: q.question, options: q.options, taskId: q.taskId, needsUser: true, reason: input.reason,
  })
  const { rows: [updated] } = await tx.query<FactoryQuestion>(`UPDATE factory_questions SET status='waiting_user',
    reason=$2,"escalationEventId"=$3,"escalationRequest"=$4,revision=revision+1,"updatedAt"=now() WHERE id=$1 RETURNING *`,
  [q.id, input.reason, input.eventId, input])
  await factoryChanged(tx, task)
  return view(updated)
}

async function settle(tx: PoolClient, store: Store, userId: string, runId: string) {
  const { rows: [identity] } = await tx.query<Identity>(
    'SELECT id, "taskId" FROM factory_questions WHERE "continuationRunId"=$1 AND "userId"=$2', [runId, userId])
  if (!identity) return null
  const { task, q } = await owned(tx, store, userId, identity, 'lock')
  if (q.continuationRunId !== runId) return null
  const [run] = await questionRuns(tx, task, [runId])
  // Recovery is valid for a missing row, never for an out-of-scope run.
  if (!run && (await drizzle(tx).select({ id: agentRuns.id }).from(agentRuns).where(eq(agentRuns.id, runId))).length)
    throw new FactoryError('factoryNotFound')
  if (questionClosed(q.status)) return view(q, task)
  if (run && !['succeeded', 'failed', 'stopped', 'cancelled'].includes(run.status)) return view(q)
  const cancelled = taskStopped(task) || run?.stopRequestedAt || run?.status === 'cancelled' || run?.stopReason === 'cancelled'
  const completedPlan = run?.status === 'succeeded' && run.stopReason === 'plan_finished' &&
    run.agentDefinition?.followUpControl?.kind === 'plan' && ['codex', 'claude_code'].includes(run.agentDefinition.harness)
  const resumed = run?.sessionId === q.originSessionId &&
    (completedPlan || ['submitted', 'asked_human', 'blocked', 'turn_ended'].includes(run.stopReason ?? ''))
  const status = cancelled ? 'cancelled' : resumed ? 'resolved' : 'blocked'
  const reason = cancelled ? 'Continuation cancelled; no automatic resume'
    : resumed ? 'Answer delivered through the original session'
    : !run ? 'Original session continuation is unavailable; explicit recovery required'
    : 'Original session continuation failed; explicit recovery required'
  const updated = await transition(tx, task, q.id, status, reason)
  if (status === 'blocked' && task.status === 'running') {
    const { rows: [attempt] } = await tx.query(
      'SELECT output FROM factory_attempts WHERE id=$1 AND "taskId"=$2 AND "runId"=$3', [task.attemptId, task.id, runId])
    if (attempt) await finish(tx, store, task, q.id, attempt.output, 'blocked', reason,
      factoryEventId('question-resume-failed', `${q.id}:${runId}`))
  }
  return view(updated)
}

/** A question participates in the owning completion or dispatch transaction. */
export function createFactoryQuestions(pool: Pool, store: Store, dispatch: ReturnType<typeof createFactoryDispatch>, host: QuestionHost = {}) {
  async function transaction<T>(fn: (tx: PoolClient) => Promise<T>, existing?: PoolClient) {
    try {
      return await (existing ? fn(existing) : withPoolTransaction(pool, fn))
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === '23505')
        throw new FactoryError('factoryQuestionIdentityConflict', { cause: error })
      throw error
    }
  }

  return {
    ...questionResumes(pool, { store, dispatch, host }, (userId, id, action) => transaction(async tx => {
      // Policy precedes task and question locks. Validate the locked rows again
      // after any out-of-transaction recovery work.
      await host.lockAnswer?.(userId, id, tx)
      const { task, q } = await byId(tx, store, userId, id, 'lock')
      return action(tx, task, q)
    })),
    record: (userId: string, runId: string, existing?: PoolClient) =>
      transaction(tx => record(tx, store, userId, runId), existing),
    settle: (userId: string, runId: string, existing?: PoolClient) =>
      transaction(tx => settle(tx, store, userId, parseQuestion(z.uuid(), runId).toLowerCase()), existing),
    async escalate(userId: string, raw: unknown) {
      const input = parseQuestion(questionEscalationSchema, raw)
      return transaction(async tx => {
        const { task, q } = await byId(tx, store, userId, input.reference.questionId, 'lock')
        return escalate(tx, task, q, input)
      })
    },
    read(userId: string, questionId: string) {
      return transaction(async tx => {
        const { task, q } = await byId(tx, store, userId, parseQuestion(z.uuid(), questionId), 'bot')
        return view(q, task)
      })
    },
    list(userId: string, taskId: string, readScope: ReadScope = 'bot', collection: 'history' | 'pending' = 'history') {
      return transaction(async tx => {
        const task = await (readScope === 'user' ? store.readTaskForUser : store.readTask)(tx, userId, taskId)
        if (collection === 'pending' && taskStopped(task)) return []
        const { rows } = await tx.query<FactoryQuestion>(
          `SELECT q.* FROM factory_questions q WHERE q."taskId"=$1 AND q."userId"=$2 AND q."issueId"=$3
             AND ($5::boolean OR (${pendingQuestionFilter} AND q."candidateId" IS NOT DISTINCT FROM $6::uuid))
           ORDER BY q."createdAt" DESC, q.id DESC LIMIT 50`,
          [taskId, userId, task.issueId, PENDING_QUESTION_STATUSES, collection === 'history', task.candidateId],
        )
        return rows.map(q => view(q, task))
      })
    },
    /** The tenant and optional run or Bot are filtered in SQL before the newest-50 cap. */
    async pending(userId: string, runId?: string, readScope: ReadScope = 'bot', botId?: string) {
      const actor = actingContext.getStore()
      const workspaceId = actor?.userId === userId ? actor.tokenWorkspaceId : undefined
      if (botId && !workspaceId) throw new FactoryError('factoryNotFound')
      const botScope = botId && workspaceId ? { botId, workspaceId } : undefined
      const botFilter = botScope ? `AND ${pendingQuestionBotScope("$5")}` : '';
      const { rows } = await pool.query<Identity>(
        `SELECT q.id, q."taskId" FROM factory_questions q
          JOIN factory_tasks t ON t.id=q."taskId" AND t."userId"=q."userId" AND t."issueId"=q."issueId"
          JOIN issues i ON i.id=t."issueId" AND i."ownershipState"='bound' AND i."workspaceId"=t."workspaceId"
          WHERE q."userId"=$1 AND ${pendingQuestionFilter}
            AND t.status NOT IN ('cancelled','revoked') AND q."candidateId" IS NOT DISTINCT FROM t."candidateId"
            AND ($2::uuid IS NULL OR q."originRunId"=$2::uuid OR q."continuationRunId"=$2::uuid)
            AND ($3::uuid IS NULL OR t."workspaceId"=$3::uuid)
            ${botFilter}
          ORDER BY q."createdAt" DESC, q.id DESC LIMIT 50`,
        [userId, runId ?? null, workspaceId ?? null, PENDING_QUESTION_STATUSES, ...(botId ? [botId] : [])],
      )
      const result = []
      for (const row of rows) {
        try {
          const { task, q } = await transaction(tx => owned(tx, store, userId, row, readScope, botScope))
          result.push(view(q, task))
        } catch (error) {
          if (!(error instanceof FactoryError) || error.code !== 'factoryNotFound') throw error
        }
      }
      return result
    },
  }
}

import 'server-only'
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { ActionFailureError } from '../action-error'
import { db } from '../db'
import { botChatChanged } from '../live/chats'
import { snapshotDigest } from '../operations/write-target'
import type { TurnOutcome } from 'eve/events'
import type { BotGoalRead } from '@mikka/protocol/run'
import type { EveGoalAuthority } from './goal-auth'
import type { EveScope } from './scope'

type AppTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
type Executor = Pick<typeof db, 'execute'>
type GoalRow = {
  id: string
  objective: string
  generation: number
  status: 'starting' | 'active' | 'pausing' | 'paused' | 'blocked' | 'complete' | 'cleared'
  active_turn_id: string | null
  last_settled_turn_id: string | null
}
type Start = Extract<EveGoalAuthority, { kind: 'start' }>
type Operation = {
  kind: 'start' | 'pause' | 'resume' | 'clear'
  goal_id: string
  generation: number
  source_event_id: string | null
  target_turn_id: string | null
  request_digest: string
}
type GoalResult = 'complete' | 'blocked'
type TurnBinding = { sessionId: string; turnId: string }

async function withGoalLock<T>(scope: EveScope, action: (tx: AppTransaction) => Promise<T>) {
  const { botChatLockSql } = await import('./submission')
  return db.transaction(async tx => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${botChatLockSql(scope.ownerId, scope.botId)},0))`)
    return action(tx)
  })
}

function sessionBinding(scope: EveScope, sessionId: string) {
  return sql`s.session_id=${sessionId} AND s.owner_id=${scope.ownerId}
    AND s.bot_id=${scope.botId}::uuid AND s.workspace_id=${scope.workspaceId}::uuid
    AND s.surface=${scope.surface} AND s.surface='web'`
}

export async function eveGoalTurnAuthority(tx: Executor, scope: EveScope, binding: TurnBinding) {
  const { rows: [row] } = await tx.execute<{
    stopping: boolean; current: boolean
  }>(sql`
    SELECT g.status='pausing' AND g.generation=t.generation AND g.active_turn_id=t.turn_id AS stopping,
      g.status='active' AND g.generation=t.generation AND g.active_turn_id=t.turn_id AS current
    FROM eve_bot_goal_turns t
    JOIN eve_bot_goals g ON g.id=t.goal_id AND g.session_id=t.session_id
    JOIN eve_sessions s ON s.session_id=t.session_id
    WHERE ${sessionBinding(scope, binding.sessionId)} AND t.turn_id=${binding.turnId}`)
  return !row ? 'ordinary' : row.current ? 'active' : row.stopping ? 'stopping' : 'stale'
}

export async function assertEveGoalCanExecute(scope: EveScope, binding: TurnBinding) {
  if (scope.surface !== 'web') return
  const authority = await eveGoalTurnAuthority(db, scope, binding)
  if (authority === 'stopping' || authority === 'stale') throw new Error('agentExecutionClosed')
}

export async function readEveBotGoal(tx: Executor, scope: EveScope, sessionId: string): Promise<GoalRow | null> {
  const { rows: [goal] } = await tx.execute<GoalRow>(sql`
    SELECT g.* FROM eve_bot_goals g JOIN eve_sessions s USING(session_id)
    WHERE ${sessionBinding(scope, sessionId)} AND g.status <> 'cleared'`)
  return goal ?? null
}

export async function eveGoalBlocksPlan(tx: Executor, scope: EveScope, sessionId: string) {
  const goal = await readEveBotGoal(tx, scope, sessionId)
  return goal?.status === 'starting' || goal?.status === 'active' || goal?.status === 'pausing'
}

/** A reconnected client retries the recorded operation instead of opening a new generation. */
export async function readEveGoalRetryControl(tx: Executor, scope: EveScope, sessionId: string, goal: GoalRow | null): Promise<BotGoalRead['retryControl']> {
  const kind = goal?.status === 'starting' ? 'resume' : goal?.status === 'pausing' ? 'pause' : null
  if (!goal || !kind) return undefined
  const { rows: [receipt] } = await tx.execute<{ operation_id: string }>(sql`
    SELECT o.operation_id FROM eve_bot_goal_operations o JOIN eve_sessions s USING(session_id)
    JOIN eve_bot_goals g ON g.session_id=o.session_id AND g.id=o.goal_id AND g.generation=o.generation
    WHERE ${sessionBinding(scope, sessionId)} AND g.id=${goal.id}::uuid AND g.status=${goal.status}
      AND o.generation=${goal.generation} AND o.kind=${kind}
    ORDER BY o.created_at,o.operation_id LIMIT 1`)
  if (!receipt) return undefined
  return { kind, goalId: goal.id, generation: kind === 'resume' ? goal.generation - 1 : goal.generation, operationId: receipt.operation_id }
}

async function readOperation(tx: Executor, scope: EveScope, sessionId: string, operationId: string) {
  const { rows: [operation] } = await tx.execute<Operation>(sql`
    SELECT o.* FROM eve_bot_goal_operations o JOIN eve_sessions s USING(session_id)
    WHERE ${sessionBinding(scope, sessionId)} AND o.operation_id=${operationId}::uuid`)
  return operation
}

export async function recoverEveGoalStart(scope: EveScope, sourceEventId: string) {
  const { rows: [row] } = await db.execute<{ session_id: string; goal_id: string; generation: number; operation_id: string }>(sql`
    SELECT o.session_id,o.goal_id,o.generation,o.operation_id
    FROM eve_bot_goal_operations o JOIN eve_sessions s USING(session_id)
    WHERE o.source_event_id=${sourceEventId}::uuid AND o.kind='start' AND s.owner_id=${scope.ownerId}
      AND s.bot_id=${scope.botId}::uuid AND s.workspace_id=${scope.workspaceId}::uuid
      AND s.surface=${scope.surface} AND s.surface='web'`)
  if (!row) return null
  const authority: Start = {
    kind: 'start', goalId: row.goal_id, generation: row.generation, operationId: row.operation_id, sourceEventId,
  }
  return { sessionId: row.session_id, authority }
}

/** Called within the existing personal submission transaction and Bot lock. */
export async function recordEveGoalStart(tx: AppTransaction, scope: EveScope, input: {
  sessionId: string; operationId: string; sourceEventId: string; objective: string; outcome?: 'answer'
}): Promise<Start> {
  const { sessionId, operationId, sourceEventId, objective, outcome } = input
  const { acceptEveFactoryGoal } = await import('../factory/eve-goal')
  const requestDigest = snapshotDigest({ kind: 'start', sourceEventId, objective, ...(outcome ? {outcome} : {}) })
  const receipt = await readOperation(tx, scope, sessionId, operationId)
  if (receipt) {
    if (receipt.kind !== 'start' || receipt.source_event_id !== sourceEventId || receipt.request_digest !== requestDigest)
      throw new ActionFailureError('submissionConflict')
    await acceptEveFactoryGoal(tx,scope,sourceEventId,outcome)
    return { kind: 'start', goalId: receipt.goal_id, generation: receipt.generation, operationId, sourceEventId }
  }
  const goalId = randomUUID()
  const { rows: [goal] } = await tx.execute<{ generation: number }>(sql`
    INSERT INTO eve_bot_goals (session_id,id,objective,status)
    SELECT s.session_id,${goalId}::uuid,${objective},'starting'
    FROM eve_sessions s JOIN coordinator_events e ON e.id=${sourceEventId}::uuid
      AND e."userId"=s.owner_id AND e."botId"=s.bot_id AND e.kind='user_message'
    WHERE ${sessionBinding(scope, sessionId)}
    ON CONFLICT (session_id) WHERE status <> 'cleared' DO NOTHING
    RETURNING generation`)
  if (!goal) throw new ActionFailureError('submissionConflict')
  await tx.execute(sql`
    INSERT INTO eve_bot_goal_operations (session_id,operation_id,goal_id,generation,kind,source_event_id,request_digest)
    VALUES (${sessionId},${operationId}::uuid,${goalId}::uuid,${goal.generation},'start',${sourceEventId}::uuid,${requestDigest})`)
  await acceptEveFactoryGoal(tx,scope,sourceEventId,outcome)
  await botChatChanged(tx, scope.ownerId, scope.botId)
  return { kind: 'start', goalId, generation: goal.generation, operationId, sourceEventId }
}

export async function recordEveGoalControl(scope: EveScope, input: {
  sessionId: string; goalId: string; generation: number; operationId: string; kind: 'pause' | 'resume' | 'clear'
}) {
  const { sessionId, goalId, operationId, kind } = input
  const requestDigest = snapshotDigest({ kind, goalId, generation: input.generation })
  return withGoalLock(scope, async tx => {
    const receipt = await readOperation(tx, scope, sessionId, operationId)
    const goal = await readEveBotGoal(tx, scope, sessionId)
    if (receipt) {
      if (receipt.kind !== kind || receipt.goal_id !== goalId || receipt.request_digest !== requestDigest)
        throw new ActionFailureError('submissionConflict')
      const canResend = kind === 'resume' && goal?.id === goalId && goal.generation === receipt.generation &&
        goal.status === 'starting'
      return { goal, cancelTurnId: receipt.target_turn_id, resume: canResend
        ? { kind: 'resume' as const, goalId, generation: receipt.generation, operationId } : null }
    }
    if (!goal || goal.id !== goalId || goal.generation !== input.generation) throw new ActionFailureError('submissionConflict')
    let status: GoalRow['status']
    let cancelTurnId: string | null = null
    let generation = goal.generation
    if (kind === 'pause') {
      if (goal.status !== 'active' && goal.status !== 'starting' && goal.status !== 'pausing')
        throw new ActionFailureError('submissionConflict')
      cancelTurnId = goal.active_turn_id
      status = cancelTurnId ? 'pausing' : 'paused'
    } else {
      if (goal.status !== 'paused' && goal.status !== 'blocked' && (kind !== 'clear' || goal.status !== 'complete'))
        throw new ActionFailureError('submissionConflict')
      status = kind === 'clear' ? 'cleared' : 'starting'
      if (kind === 'resume') generation += 1
    }
    const { rows: [updated] } = await tx.execute<GoalRow>(sql`
      UPDATE eve_bot_goals SET status=${status},generation=${generation},updated_at=now()
      WHERE session_id=${sessionId} AND id=${goalId}::uuid RETURNING *`)
    await tx.execute(sql`
      INSERT INTO eve_bot_goal_operations (session_id,operation_id,goal_id,generation,kind,target_turn_id,request_digest)
      VALUES (${sessionId},${operationId}::uuid,${goalId}::uuid,${generation},${kind},${cancelTurnId},${requestDigest})`)
    if (status !== 'pausing') await (await import('../factory/eve-goal')).advanceEveFactoryGoal(tx,scope,{sessionId,goalId,generation},status)
    await botChatChanged(tx, scope.ownerId, scope.botId)
    return { goal: status === 'cleared' ? null : updated, cancelTurnId, resume: kind === 'resume'
      ? { kind: 'resume' as const, goalId, generation, operationId } : null }
  })
}

/** Shared with ordinary chat Stop and Eve's session controls. The caller holds the Bot lock. */
export async function stopEveGoalsForBot(tx: Executor, scope: Pick<EveScope, 'ownerId' | 'botId'>, target?: {
  sessionId: string; goal?: Pick<EveGoalAuthority, 'goalId' | 'generation'>; turnId?: string
}) {
  const { rows } = await tx.execute<{ active_turn_id: string | null; session_id:string; goal_id:string; generation:number }>(sql`
    UPDATE eve_bot_goals g SET status=CASE WHEN g.active_turn_id IS NULL THEN 'paused' ELSE 'pausing' END,updated_at=now()
    FROM eve_sessions s WHERE s.session_id=g.session_id AND s.owner_id=${scope.ownerId} AND s.bot_id=${scope.botId}::uuid
      AND s.surface='web' AND g.status IN ('starting','active','pausing')
      ${target ? sql`AND g.session_id=${target.sessionId}` : sql``}
      ${target?.goal ? sql`AND g.id=${target.goal.goalId}::uuid AND g.generation=${target.goal.generation}` : sql``}
      ${target?.turnId ? sql`AND g.active_turn_id=${target.turnId}` : sql``}
    RETURNING g.active_turn_id,g.session_id,g.id AS goal_id,g.generation`)
  for (const row of rows) if (!row.active_turn_id) await (await import('../factory/eve-goal')).advanceEveFactoryGoal(tx,scope,{
    sessionId:row.session_id,goalId:row.goal_id,generation:row.generation,
  },'paused')
  if (rows.length) await botChatChanged(tx, scope.ownerId, scope.botId)
  return rows[0]?.active_turn_id ?? null
}

export function stopEveBotGoals(scope: EveScope, sessionId: string, goal?: Pick<EveGoalAuthority, 'goalId' | 'generation'>, turnId?: string) {
  return withGoalLock(scope, tx => stopEveGoalsForBot(tx, scope, { sessionId, goal, turnId }))
}

export async function blockUnstartedEveGoal(scope: EveScope, sessionId: string, binding: {
  goalId: string; generation: number; kind: 'start' | 'resume'; operationId: string
}) {
  await withGoalLock(scope, async tx => {
    const operation = await readOperation(tx, scope, sessionId, binding.operationId)
    if (operation?.goal_id !== binding.goalId || operation.generation !== binding.generation ||
      operation.kind !== binding.kind) return
    const { rows: [blocked] } = await tx.execute(sql`
      UPDATE eve_bot_goals SET status='blocked',updated_at=now()
      WHERE session_id=${sessionId} AND id=${binding.goalId}::uuid AND generation=${binding.generation}
        AND status='starting' RETURNING id`)
    if (blocked) {
      await (await import('../factory/eve-goal')).advanceEveFactoryGoal(tx,scope,{sessionId,goalId:binding.goalId,generation:binding.generation},'blocked')
      await botChatChanged(tx, scope.ownerId, scope.botId)
    }
  })
}

/** Only a consumed delivery may activate its exact Goal generation. */
export async function admitEveGoalTurn(scope: EveScope, input: {
  sessionId: string; turnId: string; deliveryId: string; authority: EveGoalAuthority
}): Promise<GoalRow | null> {
  const { sessionId, turnId, deliveryId, authority } = input
  return withGoalLock(scope, async tx => {
    const goal = await readEveBotGoal(tx, scope, sessionId)
    if (!goal || goal.id !== authority.goalId || goal.generation !== authority.generation) return null
    if (goal.status === 'active' && goal.active_turn_id === turnId) {
      const { rows: [receipt] } = await tx.execute<{ delivery_id: string }>(sql`
        SELECT delivery_id FROM eve_bot_goal_turns
        WHERE session_id=${sessionId} AND turn_id=${turnId} AND goal_id=${goal.id}::uuid AND generation=${goal.generation}`)
      return receipt?.delivery_id === deliveryId ? goal : null
    }
    if (goal.active_turn_id) return null
    if (authority.kind === 'continue') {
      if (goal.status !== 'active' || goal.last_settled_turn_id !== authority.afterTurnId) return null
    } else {
      if (goal.status !== 'starting') return null
      const receipt = await readOperation(tx, scope, sessionId, authority.operationId)
      if (receipt?.kind !== authority.kind || receipt.goal_id !== goal.id || receipt.generation !== goal.generation ||
        (authority.kind === 'start' && receipt.source_event_id !== authority.sourceEventId)) return null
      if (authority.kind === 'start') {
        const { rows: [source] } = await tx.execute(sql`
          SELECT id FROM coordinator_events WHERE id=${authority.sourceEventId}::uuid AND "userId"=${scope.ownerId}
            AND "botId"=${scope.botId}::uuid AND payload->>'stoppedBeforeTurn' IS DISTINCT FROM 'true'
            AND payload->>'stopRequested' IS DISTINCT FROM 'true'`)
        if (!source) return null
      }
    }
    const { rows: [turn] } = await tx.execute<{ turn_id: string }>(sql`
      INSERT INTO eve_bot_goal_turns (session_id,turn_id,goal_id,generation,delivery_id)
      VALUES (${sessionId},${turnId},${goal.id}::uuid,${goal.generation},${deliveryId})
      ON CONFLICT DO NOTHING RETURNING turn_id`)
    if (!turn) return null
    const { rows: [active] } = await tx.execute<GoalRow>(sql`
      UPDATE eve_bot_goals SET status='active',active_turn_id=${turnId},updated_at=now()
      WHERE session_id=${sessionId} AND id=${goal.id}::uuid AND generation=${goal.generation} RETURNING *`)
    if (active && !await (await import('../factory/eve-goal')).advanceEveFactoryGoal(tx,scope,
      {sessionId,goalId:goal.id,generation:goal.generation,turnId},'active')) {
      throw new ActionFailureError('threadDeliveryUnavailable')
    }
    await botChatChanged(tx, scope.ownerId, scope.botId)
    return active ?? null
  })
}

/** Reporting an outcome is provisional until the native turn and its reply settle. */
export async function recordEveGoalResult(scope: EveScope, input: {
  sessionId: string; turnId: string; callId: string; goalId: string; generation: number; result: GoalResult
}) {
  const { sessionId, turnId, callId, goalId, generation, result } = input
  return withGoalLock(scope, async tx => {
    const goal = await readEveBotGoal(tx, scope, sessionId)
    if (goal?.id !== goalId || goal.status !== 'active' || goal.active_turn_id !== turnId || goal.generation !== generation)
      return false
    const { rows: [candidate] } = await tx.execute(sql`
      UPDATE eve_bot_goal_turns SET result=${result},result_call_id=${callId}
      WHERE session_id=${sessionId} AND goal_id=${goalId}::uuid AND generation=${generation}
        AND turn_id=${turnId} AND outcome IS NULL
        AND (result_call_id IS NULL OR (result_call_id=${callId} AND result=${result}))
      RETURNING turn_id`)
    return Boolean(candidate)
  })
}

/** Call after the app has durably projected the native settlement. */
export async function settleEveGoalTurn(scope: EveScope, input: {
  sessionId: string; turnId: string; outcome: TurnOutcome; resultCallId?: string; allowContinuation?: boolean
}): Promise<Extract<EveGoalAuthority, { kind: 'continue' }> | null> {
  const { sessionId, turnId, outcome, resultCallId, allowContinuation } = input
  return withGoalLock(scope, async tx => {
    const goal = await readEveBotGoal(tx, scope, sessionId)
    if (!goal || !['active', 'pausing'].includes(goal.status)) return null
    const { rows: [turn] } = await tx.execute<{
      outcome: TurnOutcome | null; result: GoalResult | null; result_call_id: string | null
    }>(sql`
      SELECT outcome,result,result_call_id FROM eve_bot_goal_turns
      WHERE session_id=${sessionId} AND turn_id=${turnId} AND goal_id=${goal.id}::uuid AND generation=${goal.generation}`)
    if (!turn) return null
    const continuation = { kind: 'continue' as const, goalId: goal.id, generation: goal.generation, afterTurnId: turnId }
    if (turn.outcome) {
      if (turn.outcome !== outcome) throw new Error('operationBindingConflict')
      return goal.status === 'active' && !goal.active_turn_id && goal.last_settled_turn_id === turnId ? continuation : null
    }
    if (goal.active_turn_id !== turnId) return null
    await tx.execute(sql`
      UPDATE eve_bot_goal_turns SET outcome=${outcome} WHERE session_id=${sessionId} AND turn_id=${turnId}`)
    const status = goal.status === 'pausing' || outcome === 'cancelled' ? 'paused'
      : outcome === 'failed' ? 'blocked'
      : turn.result && resultCallId === turn.result_call_id ? turn.result
      : allowContinuation === false ? 'paused' : 'active'
    await tx.execute(sql`
      UPDATE eve_bot_goals SET status=${status},active_turn_id=NULL,last_settled_turn_id=${turnId},updated_at=now()
      WHERE session_id=${sessionId} AND id=${goal.id}::uuid AND generation=${goal.generation}`)
    if (status !== 'active') {
      const delivery = await (await import('../factory/eve-goal')).advanceEveFactoryGoal(tx,scope,
        {sessionId,goalId:goal.id,generation:goal.generation,turnId},status)
      if (status === 'complete' && delivery !== 'passed') await tx.execute(sql`
        UPDATE eve_bot_goals SET status=${delivery === 'waiting' ? 'paused' : 'blocked'},updated_at=now()
        WHERE session_id=${sessionId} AND id=${goal.id}::uuid AND generation=${goal.generation}`)
    }
    await botChatChanged(tx, scope.ownerId, scope.botId)
    return status === 'active' ? continuation : null
  })
}

/** Native Eve has moved on without consuming the pending continuation. */
export async function pauseUnclaimedEveGoal(scope: EveScope, sessionId: string, binding: {
  id: string; generation: number
}) {
  return withGoalLock(scope, async tx => {
    const { rows: [paused] } = await tx.execute(sql`
      UPDATE eve_bot_goals g SET status='paused',updated_at=now() FROM eve_sessions s
      WHERE g.session_id=s.session_id AND ${sessionBinding(scope, sessionId)}
        AND g.id=${binding.id}::uuid AND g.generation=${binding.generation}
        AND g.status='active' AND g.active_turn_id IS NULL
      RETURNING g.id`)
    if (paused) {
      await (await import('../factory/eve-goal')).advanceEveFactoryGoal(tx,scope,{sessionId,goalId:binding.id,generation:binding.generation},'paused')
      await botChatChanged(tx, scope.ownerId, scope.botId)
    }
  })
}

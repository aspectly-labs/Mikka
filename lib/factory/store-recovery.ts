import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { agentRuns, factoryAttempts, factoryTasks } from '../db/schema';
import { pgStatement } from '../tenant-data/pg-statement';
import { resolveBlueprintIntake } from './blueprint-engine';
import { blueprintReceipt, CORE_FACTORY_BLUEPRINT } from './blueprint-spec';
import { assertRecoveredCheck, checkStartForRecovery, type FactoryCheckStartRecovery, type FrozenFactoryCheck } from './check-start-recovery';
import { completeFactoryExecution } from './completed-execution';
import { completedRunForRecovery } from './completion-recovery';
import {
  FactoryError,
  factoryRetrySchema,
  isFactoryStage,
  revisionBindingSchema,
  routeSchema,
  type FactoryBinding,
  type FactoryBindingInput,
} from './contract';
import { factoryEventId } from './event-id';
import { factoryHandoffEvidenceError } from './evidence';
import { enforceSourceFactoryExecution } from './execution-envelope';
import { factoryTransition } from './flow';
import { maskFactoryNote } from './note-mask';
import { assertQuestionExecutionRetry } from './questions/execution-continuation';
import { factoryRunBotMatches } from './run-scope';
import { factoryScopeAllows } from './scope';
import type { FactoryCompletionDispatch, createFactoryStore } from './store';
import { freshAttempt, retryingEvidenceBlockedExecution } from './store-execution-transitions';
import { allowedSource, lockedIssue, readEventReplay, readTaskSnapshot } from './store-reads';
import {
  fail,
  handoffEvidenceSchema,
  parseTransition,
  terminal,
  uuid,
  type Completion,
  type FactoryAttempt,
  type FactorySnapshot,
  type FactoryTask,
  type OwnerResult,
  type RetryInput,
  type StoreCore,
} from './store-types';
import { registerFactoryProfile } from './transaction';

/** Event-driven recovery after PR evidence was published. It can only
 * consume a host-recorded refusal for this exact candidate and request. */
export async function resumeEvidenceHandoff(core: StoreCore, userId: string, runId: string): Promise<FactorySnapshot | null> {
  uuid(runId);
  return core.transaction(async tx => {
    const { rows: [bound] } = await tx.query(`SELECT t.id FROM factory_tasks t JOIN factory_candidates c ON c.id=t."candidateId" AND c."taskId"=t.id
      WHERE t."userId"=$1 AND c."runId"=$2 AND t.status='blocked' ORDER BY t.id LIMIT 1`, [userId, runId]);
    if (!bound) return null;
    const task = await core.owned(tx, userId, bound.id);
    if (task.status !== 'blocked') return null;
    const { rows: [attempt] } = await tx.query<FactoryAttempt>('SELECT * FROM factory_attempts WHERE id=$1 AND "taskId"=$2 FOR UPDATE', [task.attemptId, task.id]);
    const parsed = handoffEvidenceSchema.safeParse(attempt?.output?.handoffEvidence);
    if (!parsed.success) return null;
    const gate = parsed.data;
    if (gate.candidateId !== task.candidateId || gate.sourceEventId !== task.sourceEventId || gate.stage !== task.stage) return null;
    const { rows: [receipt] } = await tx.query('SELECT request,result FROM factory_events WHERE "taskId"=$1 AND "eventId"=$2', [task.id, gate.eventId]);
    if (!receipt || receipt.result?.task?.revision !== task.revision || receipt.result?.task?.candidateId !== task.candidateId ||
      receipt.result?.task?.attemptId !== task.attemptId || receipt.result?.task?.status !== 'blocked' ||
      receipt.request?.change?.action !== gate.action) return null;
    if (await factoryHandoffEvidenceError(tx, task)) return readTaskSnapshot(tx, task);
    await tx.query(`UPDATE factory_attempts SET output=output-'handoffEvidence' WHERE id=$1`, [attempt.id]);
    const resumed = gate.action === 'advance' ? await factoryTransition(tx, task) : null;
    if (resumed && resumed.nextInternalStage !== 'approval') fail('factoryTransition');
    await freshAttempt(tx, task, 'approval', gate.reason, resumed?.transitionIds);
    await core.revise(tx, task);
    return core.save(tx, task, factoryEventId('evidence-handoff-resume', `${runId}:${gate.eventId}`), {
      kind: 'evidence_handoff_resumed', refusedEventId: gate.eventId, runId, candidateId: task.candidateId,
    });
  });
}

export async function routeFactoryTask(core: StoreCore, userId: string, input: unknown, existing?: PoolClient) {
  const parsed = routeSchema.safeParse(input);
  if (!parsed.success) fail('factoryInvalid');
  // Bot intake writes the same human text to the task, first attempt and replay receipt.
  const route = {
    ...parsed.data,
    rationale: maskFactoryNote(parsed.data.rationale),
    missingInformation: parsed.data.missingInformation.map(text => maskFactoryNote(text)),
    missingPermissions: parsed.data.missingPermissions.map(text => maskFactoryNote(text)),
  };
  return core.transaction(async tx => {
    // Owner/issue lock serializes competing routes before a task row exists.
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      JSON.stringify([userId, route.issueId]),
    ]);
    // Replays take task -> issue, like cancellation/dispatch. New routes
    // freeze the issue generation under the same issue lock before INSERT.
    const { rows: [prior] } = await tx.query<FactoryTask>(
      `SELECT t.* FROM factory_tasks t WHERE t."userId"=$1 AND t."issueId"=$2 AND
        (t."sourceEventId"=$3::uuid OR EXISTS(SELECT 1 FROM factory_events e WHERE e."taskId"=t.id
          AND (e.request->>'sourceEventId'=($3::uuid)::text OR e.result->'task'->>'sourceEventId'=($3::uuid)::text))
          OR EXISTS(SELECT 1 FROM coordinator_events s JOIN factory_attempts a ON a."taskId"=t.id
            AND a."runId"::text=s.payload->>'previousRunId'
            WHERE s.id=$3 AND s.payload->>'source'='thread_continuation'))
        ORDER BY (t."sourceEventId"=$3::uuid) DESC,t."createdAt" DESC LIMIT 1 FOR UPDATE OF t`,
      [userId, route.issueId, route.sourceEventId],
    );
    const issue = await lockedIssue(tx, route.issueId);
    if (!issue || issue.ownershipState !== 'bound' || !issue.workspaceId || !(await core.authorize(userId, route.issueId, tx))) fail('factoryNotFound');
    if (prior && (!isFactoryStage(prior.stage) || !factoryScopeAllows(prior, issue))) fail('factoryNotFound');
    const source = await allowedSource(tx, userId, route.sourceEventId, { issueId: route.issueId, botId: core.botId }, { withPayload: true });
    if (!source) fail('factorySourceMismatch');
    const sealed = enforceSourceFactoryExecution(source.payload, route.outcome);
    if (prior) {
      if (prior.botId !== core.botId) fail('factoryNotFound');
      if (prior.sourceEventId !== route.sourceEventId) {
        if (source.payload?.source !== 'thread_continuation') fail('factoryStale');
        const { advanceFactoryRequest } = await import('./request-epoch');
        return core.save(tx, await advanceFactoryRequest(tx, prior, route.sourceEventId), route.eventId, route);
      }
      if (terminal(prior)) fail('factoryStopped');
      return (await readEventReplay(tx, prior, route.eventId, route)) ?? fail('factoryRouteExists');
    }
    const effectiveRoute = sealed
      ? { ...route, outcome: sealed.outcome, ...(sealed.readOnly ? { readOnly: true as const } : {}), factoryExecution: sealed.envelope }
      : route;
    const { stage: initialStage, transitionIds } = resolveBlueprintIntake(CORE_FACTORY_BLUEPRINT, effectiveRoute);
    const task: FactoryTask = {
      id: randomUUID(),
      userId,
      botId: core.botId,
      issueId: route.issueId,
      threadId: null,
      workspaceId: issue.workspaceId,
      scopeVersion: issue.scopeVersion,
      sourceEventId: route.sourceEventId,
      route: effectiveRoute,
      stage: initialStage,
      status: initialStage === 'clarify' ? 'waiting' : 'pending',
      revision: 1,
      attemptId: randomUUID(),
      candidateId: null,
      reason: route.rationale,
    };
    // Seed the attempt from the inserted task, including a waiting clarification.
    const db = drizzle(tx);
    const created = db.insert(factoryTasks).values(task).returning().getSQL();
    await db.execute(sql`WITH created AS (${created})
      INSERT INTO factory_attempts (id,"taskId",stage,ordinal,position,status,reason,output)
      SELECT "attemptId",id,stage,1,1,status,reason,jsonb_build_object('requestEpoch',"sourceEventId",
        'blueprint',${JSON.stringify(blueprintReceipt(transitionIds))}::jsonb)
      FROM created`);
    return core.save(tx, task, route.eventId, route);
  }, existing);
}

/** Hold the task fence before #191 takes its dispatch-key then issue locks. */
export async function lockTaskForDispatch(
  core: StoreCore,
  userId: string,
  rawBinding: FactoryBinding,
  eventId: string,
  tx: PoolClient,
) {
  const parsed = revisionBindingSchema.safeParse(rawBinding);
  if (!parsed.success) fail('factoryInvalid');
  uuid(eventId);
  const binding = parsed.data;
  const task = await core.owned(tx, userId, binding.taskId);
  if (terminal(task)) fail('factoryStopped');
  const { rows: [prior] } = await tx.query(
    "SELECT result, request->'change' AS change, (request->'binding'->>'taskId'=$3::jsonb->>'taskId' AND request->'binding'->>'revision'=$3::jsonb->>'revision') AS same FROM factory_events WHERE \"taskId\"=$1 AND \"eventId\"=$2",
    [task.id, eventId, JSON.stringify(binding)],
  );
  if (prior) {
    if (!prior.same || prior.change.action !== 'bind_run') fail('factoryReplayMismatch');
    const previous = prior.result.task as FactoryTask;
    if (task.revision !== previous.revision || task.attemptId !== previous.attemptId || task.candidateId !== previous.candidateId) fail('factoryStale');
    return previous;
  }
  if (task.revision !== binding.revision) fail('factoryStale');
  if (task.status !== 'pending' || !['spec', 'execute', 'review'].includes(task.stage)) fail('factoryTransition');
  return task;
}

async function dispatchRecoveredCheck(
  core: StoreCore,
  store: ReturnType<typeof createFactoryStore>,
  tx: PoolClient,
  task: FactoryTask,
  source: FrozenFactoryCheck,
  dispatch: FactoryCompletionDispatch,
) {
  const { userId, id, stage, revision, attemptId, candidateId, sourceEventId } = task;
  const start = await dispatch(tx, store, task, source.run, source);
  const final = await core.owned(tx, userId, id);
  if (!start || final.stage !== stage || final.status !== 'running' || final.revision !== revision + 1 ||
      final.candidateId !== candidateId || final.sourceEventId !== sourceEventId || final.attemptId !== attemptId)
    fail('factoryCheckBindingMismatch');
  const { rows: [queued] } = await tx.query(...pgStatement(sql`SELECT r.*,a.output->'check' AS "checkAssignment" FROM ${factoryAttempts} a
    JOIN ${agentRuns} r ON r.id=a."runId" WHERE a.id=${attemptId} AND a."taskId"=${id} AND a.status='running'`));
  if (!queued) fail('factoryCheckBindingMismatch');
  assertRecoveredCheck(source, queued, queued.checkAssignment);
  return { start, final, queued };
}

async function retryRecoveredCheck(
  core: StoreCore,
  store: ReturnType<typeof createFactoryStore>,
  userId: string,
  eventId: string,
  input: RetryInput,
  observed: FactoryCheckStartRecovery,
  dispatch: FactoryCompletionDispatch,
) {
  const { refreshProfileQuota, AgentProfileAdmissionError } = await import('./profile-admission');
  await refreshProfileQuota(core.pool, {
    ownerId: userId, workspaceId: observed.run.agentDefinition.executionIdentity.workspaceId,
    agentId: observed.run.agentId, model: observed.selection.model,
    subscriptionBindingId: observed.selection.subscriptionBindingId, selection: observed.selection.agentProfile,
  });
  return core.transaction(async tx => {
    const state = await core.beginChange(tx, userId, eventId, input, 'retry');
    if ('result' in state) return state;
    const { task } = state;
    const recovery = await checkStartForRecovery(tx, task, true);
    if (!recovery || recovery.kind !== observed.kind || recovery.run.id !== observed.run.id) fail('factoryCheckBindingMismatch');
    const { id, botId } = recovery.run;
    if (!await factoryRunBotMatches(tx, task, { id, botId })) fail('factoryRunMismatch');
    // Frozen selection skips the resolver, but still participates in the
    // existing final Profile/source and membership checks at real COMMIT.
    registerFactoryProfile(tx,
      { ownerId: userId, workspaceId: recovery.run.agentDefinition.executionIdentity.workspaceId }, recovery.selection.agentProfile);
    const retryId = factoryEventId('owner-check-start-retry', eventId);
    const next = await core.applyChange(tx, userId, retryId, input, recovery);
    if (next.task.stage !== task.stage || next.task.candidateId !== task.candidateId || next.task.attemptId === task.attemptId ||
        next.task.revision !== input.binding.revision + 1) fail('factoryCheckBindingMismatch');
    const { start, final } = await dispatchRecoveredCheck(core, store, tx, next.task, recovery, dispatch);
    const result = await core.save(tx, final, eventId, {
      kind: recovery.kind === 'unsubmitted' ? 'owner_check_submission_recovery' : 'owner_check_start_recovery',
      input, sourceEventId: task.sourceEventId, attemptId: task.attemptId, candidateId: task.candidateId, runId: recovery.run.id,
    });
    return { result, start };
  }).catch(async error => {
    // These known admission refusals are deterministic rollbacks, not an
    // unknown POST outcome. Keep diagnostics on the server; never turn a
    // database/provider failure or an arbitrary 409 into a safe retry claim.
    if (error instanceof AgentProfileAdmissionError) throw new FactoryError('agentProfileUnavailable', { cause: error });
    const { ComputerError } = await import('../computer/store');
    if (error instanceof ComputerError && error.status === 409) {
      if (['Bot subscription unavailable', 'agentProfileUnavailable'].includes(error.message))
        throw new FactoryError('agentProfileUnavailable', { cause: error });
      if (['Bot computer task is unavailable', 'Execution identity or resource unavailable'].includes(error.message))
        throw new FactoryError('factoryCheckHarnessUnavailable', { cause: error });
    }
    throw error;
  });
}

/** Owner retry chooses one path under the same task and receipt lock.
 * Only quota refresh requires a second transaction. */
export async function retryFactoryTask(
  core: StoreCore,
  store: ReturnType<typeof createFactoryStore>,
  userId: string,
  rawBinding: FactoryBindingInput,
  eventId: string,
  reason: string,
  dispatch?: FactoryCompletionDispatch,
): Promise<OwnerResult> {
  const binding = revisionBindingSchema.parse(rawBinding);
  const input = { binding, change: factoryRetrySchema.parse({ action: 'retry', reason }) };
  uuid(eventId);
  const prepared = await core.transaction<OwnerResult | { check: FactoryCheckStartRecovery }>(async tx => {
    const state = await core.beginChange(tx, userId, eventId, input, 'retry');
    if ('result' in state) return state;
    const { task } = state;
    const check = await checkStartForRecovery(tx, task);
    if (check) return { check };
    const run = await completedRunForRecovery(tx, task, true);
    if (!run) {
      // A denied completion recovery must not fall through to a fresh producer.
      if (task.stage === 'execute' && task.status === 'blocked') {
        const { rows: [attempt] } = await tx.query<FactoryAttempt>(...pgStatement(sql`SELECT a.* FROM ${factoryAttempts} a JOIN ${agentRuns} r ON r.id=a."runId"
          WHERE a.id=${task.attemptId} AND a."taskId"=${task.id} AND a.output->'watchdog'->>'reasonCode'='recovery_exhausted' AND r.status='succeeded'`));
        // A consumed completion can itself be refused for missing media.
        // Its exact host receipt permits the ordinary evidence retry to
        // create a fresh producer; an unqualified recovery still fails closed.
        if (attempt && !await retryingEvidenceBlockedExecution(tx, task, attempt)) fail('factoryCompletionRecoveryUnavailable');
      }
      return { result: await core.transition(tx, task, eventId, input) };
    }
    if (!await factoryRunBotMatches(tx, task, run)) fail('factoryRunMismatch');
    const completion: Completion = { kind: 'completion', task, runId: run.id, sessionId: run.sessionId };
    const current = await completeFactoryExecution(tx, {
      apply: (_owner, nextBinding, id, action) => core.applyChange(tx, userId, id, parseTransition(nextBinding, id, action), completion),
    }, task, run);
    const start = await dispatch?.(tx, store, current, run);
    const final = await core.owned(tx, userId, task.id);
    const result = await core.save(tx, final, eventId, {
      kind: 'owner_completion_recovery', input, sourceEventId: task.sourceEventId, attemptId: task.attemptId, runId: run.id,
    });
    return { result, start };
  });
  if ('result' in prepared) return prepared;
  if (!dispatch) fail('factoryDispatchAdapterRequired');
  return retryRecoveredCheck(core, store, userId, eventId, input, prepared.check, dispatch);
}

/** Internal answer/recover entry: the existing transaction must already
 * contain a verified answer. Client mutations never receive this authority. */
export async function retryQuestionExecution(
  core: StoreCore,
  userId: string,
  rawBinding: FactoryBindingInput,
  eventId: string,
  reason: string,
  questionId: string,
  tx: PoolClient,
): Promise<FactorySnapshot> {
  const binding = revisionBindingSchema.parse(rawBinding);
  uuid(questionId);
  const task = await core.owned(tx, userId, binding.taskId);
  if (task.revision !== binding.revision) fail('factoryStale');
  const runId = await assertQuestionExecutionRetry(tx, task, questionId);
  const input = parseTransition(binding, eventId, { action: 'retry', reason });
  return core.applyChange(tx, userId, eventId, input, { kind: 'question', task, runId });
}

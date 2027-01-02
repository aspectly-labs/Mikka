import { sql } from 'drizzle-orm';
import type { PoolClient } from 'pg';
import { agentRuns, factoryAttempts, issues, issueVersions, runTokens } from '../db/schema';
import { issueListChanged } from '../live/lists';
import { pgStatement } from '../tenant-data/pg-statement';
import { blueprintStart, evaluateBlueprintNextStage, resolveBlueprintIntake } from './blueprint-engine';
import { CORE_FACTORY_BLUEPRINT } from './blueprint-spec';
import { checkFactoryRepairBudget } from './check-recovery-evidence';
import { factoryOutcome, type FactoryChange } from './contract';
import { activeOrReportedReview, factoryRepairTransition, factoryTransition, requiresSpecApproval } from './flow';
import {
  applyAdoptRetryChange,
  applyBindRunChange,
  applyCandidateChange,
  applyFinishChange,
  blockHandoff,
  freshAttempt,
  requireCurrentRequest,
  retryingEvidenceBlockedExecution,
} from './store-execution-transitions';
import { allowedSource } from './store-reads';
import {
  fail,
  type FactoryAttempt,
  type FactoryLifecycle,
  type FactoryTask,
  type Recovery,
  type Transition,
} from './store-types';

async function applyCancelOrRevokeChange(
  tx: PoolClient,
  task: FactoryTask,
  attempt: FactoryAttempt,
  change: Extract<FactoryChange, { action: 'cancel' | 'revoke' }>,
) {
  const { userId } = task;
  task.status = change.action === 'cancel' ? 'cancelled' : 'revoked';
  task.reason = change.reason;
  if (!['passed', 'failed', 'blocked'].includes(attempt.status)) {
    await tx.query('UPDATE factory_attempts SET status=$2,reason=$3,"finishedAt"=clock_timestamp() WHERE id=$1',
      [attempt.id, task.status, task.reason]);
  }
  await tx.query(...pgStatement(sql`UPDATE ${agentRuns} SET "stopRequestedAt"=coalesce("stopRequestedAt",now()),"updatedAt"=now()
    WHERE id IN (SELECT "runId" FROM ${factoryAttempts} WHERE "taskId"=${task.id}) AND "userId"=${userId} AND "issueId"=${task.issueId}
    AND status IN ('queued','preparing','running','waiting_input','finishing')`));
  await tx.query(...pgStatement(sql`UPDATE ${runTokens} SET "revokedAt"=coalesce("revokedAt",now())
    WHERE "userId"=${userId} AND "runId" IN (SELECT a."runId" FROM ${factoryAttempts} a JOIN ${agentRuns} r ON r.id=a."runId" AND r."userId"=${userId} AND r."issueId"=${task.issueId} WHERE a."taskId"=${task.id})`));
  // An open question is the task's 等待你 marker: a cancelled task cannot stay waiting.
  await tx.query(`UPDATE factory_questions SET status='cancelled',reason=$2,revision=revision+1,"updatedAt"=now()
    WHERE "taskId"=$1 AND status IN ('open','waiting_user')`, [task.id, change.reason]);
  // The person canceling the Factory work cancels its task in the same transaction (#1863); a
  // status they already closed stays. Internal cancels (e.g. a replacement thread) leave it,
  // and the issue carries its own tenant: a member stopping shared work still closes it.
  if (change.action === 'cancel' && !change.internal) {
    await tx.query(...pgStatement(sql`WITH saved AS (
        UPDATE ${issues} i SET status='canceled',revision=i.revision+1,"updatedAt"=now()
        WHERE i.id=${task.issueId} AND i.status NOT IN ('done','canceled','duplicate')
        RETURNING i.id,i."userId",i.revision,i.title,i.content,i.status,i.priority)
      INSERT INTO ${issueVersions} (id,"issueId","userId",revision,title,content,status,priority,actor_type,actor_id)
      SELECT gen_random_uuid(),id,"userId",revision,title,content,status,priority,'user',${userId} FROM saved`));
    await issueListChanged(tx, task.issueId);
  }
}

async function applyResolveChange(
  tx: PoolClient,
  task: FactoryTask,
  attempt: FactoryAttempt,
  change: Extract<FactoryChange, { action: 'resolve' }>,
) {
  if (task.stage !== 'clarify' || task.status !== 'waiting') fail('factoryTransition');
  if (!(await allowedSource(tx, task.userId, change.sourceEventId, task, { clarification: task })))
    fail('factorySourceMismatch');
  const { stage, transitionIds } = resolveBlueprintIntake(CORE_FACTORY_BLUEPRINT, { ...change, outcome: factoryOutcome(task) });
  const resolved = stage !== 'clarify';
  task.reason = change.rationale;
  const output = { ...attempt.output, sourceEventId: change.sourceEventId } as Record<string, unknown>;
  if (resolved) delete output.unresolved;
  output[resolved ? 'resolution' : 'unresolved'] = change;
  await tx.query(
    `UPDATE factory_attempts SET status=$2,reason=$3,output=$4,
       "finishedAt"=CASE WHEN $2='passed' THEN clock_timestamp() END WHERE id=$1`,
    [attempt.id, resolved ? 'passed' : 'waiting', task.reason, JSON.stringify(output)],
  );
  if (resolved) await freshAttempt(tx, task, stage, change.rationale, transitionIds.slice(blueprintStart(CORE_FACTORY_BLUEPRINT).length));
}

async function applyRetryOrRepairChange(
  tx: PoolClient,
  task: FactoryTask,
  attempt: FactoryAttempt,
  change: Extract<FactoryChange, { action: 'retry' | 'repair' }>,
  eventId: string,
  continuingQuestion: boolean,
  retryingUnfinishedCheck: boolean,
) {
  if (task.stage === 'clarify') fail('factoryTransition');
  // A completed review can lead to repair or human judgment, never a
  // second review of this request. Its authenticated question continuation,
  // or a host-qualified Owner retry without any submitted result, only
  // completes that one review and keeps its exact custody checks.
  if (change.action === 'retry' && task.stage === 'review' &&
      !continuingQuestion && !retryingUnfinishedCheck && await activeOrReportedReview(tx, task)) fail('factoryTransition');
  const pendingQuestion = await tx.query(
    'SELECT id FROM factory_questions WHERE "taskId"=$1 AND "attemptId"=$2 AND status IN (\'open\',\'waiting_user\') LIMIT 1',
    [task.id, attempt.id],
  );
  if (pendingQuestion.rows.length) fail('factoryQuestionPending');
  // The blocked question survives deletion of the run. Only owner recovery
  // verifies custody and returns it to answered in this same transaction.
  const strictQuestion = await tx.query(`SELECT 1 FROM factory_questions
    WHERE "taskId"=$1 AND status='blocked' AND "continuationRunId"=$2 LIMIT 1`, [task.id, attempt.runId]);
  if (strictQuestion.rowCount) fail('factoryQuestionContinuationUnavailable');
  const requestedRepair = change.action === 'repair' && task.status === 'pending' && ['review', 'approval'].includes(task.stage);
  if (!requestedRepair && !['failed', 'blocked', 'waiting'].includes(task.status)) fail('factoryTransition');
  if (change.action === 'repair' && !['review', 'approval'].includes(task.stage)) fail('factoryTransition');
  // A live old run must stop before another attempt can bind work.
  if (attempt.runId) {
    const { rows: [run] } = await tx.query(...pgStatement(sql`SELECT status FROM ${agentRuns} WHERE id=${attempt.runId} FOR UPDATE`));
    if (run && !['succeeded', 'completed', 'failed', 'stopped', 'cancelled'].includes(run.status)) fail('factoryRunStillActive');
  }
  // Every new repair execution, including Owner HTTP and generic retry,
  // shares this locked cap. A validated question continuation is one
  // execution and cannot be requested by the public change schema.
  if ((change.action === 'repair' || task.stage === 'execute') && !continuingQuestion)
    await checkFactoryRepairBudget(tx, task);
  if (change.action === 'retry' && task.stage === 'approval' && await blockHandoff(tx, task, eventId, 'retry', change.reason)) return;
  // Only repairs and retries of an evidence refusal replace the candidate.
  if (change.action === 'repair' || await retryingEvidenceBlockedExecution(tx, task, attempt)) task.candidateId = null;
  const repair = change.action === 'repair' ? factoryRepairTransition(task) : null;
  await freshAttempt(tx, task, repair?.nextInternalStage ?? task.stage, change.reason, repair?.transitionIds);
}

/** Only the locked transaction that verified recovery can pass its authority. */
export async function applyStoreTransition(
  tx: PoolClient,
  task: FactoryTask,
  eventId: string,
  request: Transition,
  lifecycle: FactoryLifecycle | undefined,
  recovery?: Recovery,
) {
  const { change } = request;
  const { rows: [attempt] } = await tx.query<FactoryAttempt>(
    'SELECT * FROM factory_attempts WHERE id=$1 AND "taskId"=$2 FOR UPDATE',
    [task.attemptId, task.id],
  );
  if (!attempt) fail('factoryAttemptMissing');
  if (recovery?.kind === 'question' && (recovery.task.id !== task.id || recovery.task.attemptId !== attempt.id ||
    recovery.task.sourceEventId !== task.sourceEventId || recovery.runId !== attempt.runId || change.action !== 'retry'))
    fail('factoryQuestionContinuationUnavailable');
  const completion = recovery?.kind === 'completion' ? recovery : undefined;
  if (completion && (completion.task.id !== task.id || completion.task.attemptId !== attempt.id ||
    completion.task.sourceEventId !== task.sourceEventId || completion.runId !== attempt.runId ||
    task.stage !== 'execute' || attempt.status !== 'blocked' ||
    (change.action !== 'candidate' && change.action !== 'advance' && !(change.action === 'finish' && change.status === 'passed'))))
    fail('factoryTransition');
  const check = recovery?.kind === 'unstarted' || recovery?.kind === 'unsubmitted' ? recovery : undefined;
  if (check && (check.taskId !== task.id || check.attemptId !== attempt.id || check.candidateId !== task.candidateId ||
    check.sourceEventId !== task.sourceEventId || check.run.id !== attempt.runId ||
    task.stage !== 'review' || task.status !== 'blocked' || attempt.status !== 'blocked' || change.action !== 'retry'))
    fail('factoryCheckBindingMismatch');
  await requireCurrentRequest(tx, task, attempt, change);
  if (!['resolve', 'cancel', 'revoke'].includes(change.action) && !lifecycle)
    fail('factoryTransitionUnavailable');
  switch (change.action) {
    case 'cancel':
    case 'revoke':
      await applyCancelOrRevokeChange(tx, task, attempt, change);
      break;
    case 'resolve':
      await applyResolveChange(tx, task, attempt, change);
      break;
    case 'adopt_retry':
      await applyAdoptRetryChange(tx, task, attempt, change);
      break;
    case 'bind_run':
      await applyBindRunChange(tx, task, attempt, change);
      break;
    case 'candidate':
      await applyCandidateChange(tx, task, attempt, change, Boolean(completion));
      break;
    case 'finish':
      await applyFinishChange(tx, task, attempt, change, eventId, lifecycle, completion);
      break;
    case 'revise_spec': {
      if (!requiresSpecApproval(task) || task.status !== 'passed' || attempt.status !== 'passed' || attempt.runId !== change.runId)
        fail('factoryTransition');
      const revision = evaluateBlueprintNextStage(CORE_FACTORY_BLUEPRINT, {
        currentInternalStage: task.stage, outcome: factoryOutcome(task), repair: true,
      });
      if (revision.nextInternalStage !== 'spec') fail('factoryTransition');
      await freshAttempt(tx, task, 'spec', 'The owner requested changes to the plan', revision.transitionIds);
      break;
    }
    case 'advance': {
      if (task.status !== 'passed') fail('factoryTransition');
      const decision = await factoryTransition(tx, task);
      if (change.stage !== decision.nextInternalStage) fail('factoryTransition');
      if (requiresSpecApproval(task)) {
        const approved = await tx.query('SELECT 1 FROM factory_spec_approvals WHERE specification IS NOT NULL AND "taskId"=$1 AND "attemptId"=$2 AND "sourceEventId"=$3 AND "userId"=$4',
          [task.id, task.attemptId, task.sourceEventId, task.userId]);
        if (!approved.rowCount) fail('factory_spec_approval_required');
      }
      if (change.stage === 'approval' && await blockHandoff(tx, task, eventId, 'advance', change.reason, completion)) break;
      await freshAttempt(tx, task, change.stage, change.reason, decision.transitionIds);
      break;
    }
    case 'retry':
    case 'repair':
      await applyRetryOrRepairChange(
        tx, task, attempt, change, eventId, recovery?.kind === 'question', Boolean(check),
      );
      break;
  }
}

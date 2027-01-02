import { and, desc, eq, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { agentRuns, factoryAttempts, runCaptures, runChunks } from '../db/schema';
import { sameExecutionTarget } from '../execution-identity';
import { jsonbText } from '../primitives/jsonb-predicates';
import { sameRunInput } from '../run-prompt-copy';
import { quotaContinuationMatches } from '../run-quota-continuation';
import { readAnswerIssueStart } from '../tenant-data/factory-progress';
import { pgStatement } from '../tenant-data/pg-statement';
import { completeFactoryIssue } from './acceptance';
import { AgentProfileError } from './agent-profile-definition';
import { completedPath, resumeWorker } from './blueprint-authority';
import { blueprintReceipt } from './blueprint-spec';
import { executionEvidenceEnvironment } from './completed-execution';
import { FactoryError, factoryOutcome, type FactoryChange, type FactoryFinish, type FactoryStage } from './contract';
import { factoryEventId } from './event-id';
import {
  captureIdOf,
  FACTORY_VISUAL_EVIDENCE_REQUIRED,
  factoryEvidenceBlockReason,
  factoryHandoffEvidenceError,
  hasFactoryVisualEvidence,
} from './evidence';
import { executionMatchesCandidate } from './execution-receipt';
import { factoryRunBotMatches, factoryStageAccountMatches, factoryStageExecutionMatches } from './run-scope';
import {
  answering,
  evidenceBlockBindingSchema,
  fail,
  type Completion,
  type FactoryAttempt,
  type FactoryGates,
  type FactoryLifecycle,
  type FactoryTask,
  type FinishRun,
} from './store-types';

async function lockedRun(tx: PoolClient, task: FactoryTask, runId: string) {
  const { rows: [run] } = await tx.query(
    ...pgStatement(sql`SELECT * FROM ${agentRuns} WHERE id=${runId} AND "userId"=${task.userId} AND "issueId"=${task.issueId} FOR UPDATE`),
  );
  if (!run) fail('factoryRunMismatch');
  return run;
}

async function requireActiveBinding(tx: PoolClient, task: FactoryTask, run: Pick<FinishRun, 'id' | 'botId' | 'stopRequestedAt'>) {
  if (run.stopRequestedAt || !(await factoryRunBotMatches(tx, task, run))) fail('factoryRunMismatch');
}

async function runFor(tx: PoolClient, task: FactoryTask, runId: string) {
  const run = await lockedRun(tx, task, runId);
  await requireActiveBinding(tx, task, run);
  return run;
}

export async function freshAttempt(
  tx: PoolClient,
  task: FactoryTask,
  stage: FactoryStage,
  reason: string,
  transitionIds: readonly string[] = [],
) {
  const id = randomUUID();
  let blueprint = transitionIds.length ? blueprintReceipt(transitionIds) : undefined;
  if (!blueprint && ['execute', 'review', 'spec'].includes(stage)) {
    if (stage !== task.stage) throw new FactoryError('factoryTransition');
    const { rows: [prior] } = await tx.query(`SELECT output->'blueprint' AS path FROM factory_attempts
      WHERE id=$1 AND "taskId"=$2 AND stage=$3 AND output->>'requestEpoch'=$4`, [task.attemptId, task.id, stage, task.sourceEventId]);
    blueprint = resumeWorker(stage, prior?.path);
  }
  if (stage === 'publish') blueprint = blueprintReceipt([]);
  const output = { requestEpoch: task.sourceEventId, ...(blueprint ? { blueprint } : {}) };
  await tx.query(
    `INSERT INTO factory_attempts (id,"taskId",stage,ordinal,position,status,"candidateId",reason,output)
    SELECT $1,$2,$3,coalesce(max(ordinal) FILTER (WHERE stage=$3),0)+1,coalesce(max(position),0)+1,'pending',$4,$5,$6 FROM factory_attempts WHERE "taskId"=$2`,
    [id, task.id, stage, task.candidateId, reason, JSON.stringify(output)],
  );
  task.attemptId = id;
  task.reason = reason;
  task.stage = stage;
  task.status = 'pending';
}

export async function blockHandoff(
  tx: PoolClient,
  task: FactoryTask,
  eventId: string,
  action: 'advance' | 'retry',
  reason: string,
  completedProducer?: { runId: string; sessionId: string },
) {
  const error = await factoryHandoffEvidenceError(tx, task, completedProducer);
  if (!error) return false;
  const receipt = {
    code: error.code, eventId, action, candidateId: task.candidateId,
    sourceEventId: task.sourceEventId, stage: task.stage, status: task.status, reason,
  };
  // Preserve the completed review. This is a handoff refusal, not another
  // review result; the publication completion event can resume this receipt.
  await tx.query(`UPDATE factory_attempts SET output=COALESCE(output,'{}'::jsonb)||jsonb_build_object('handoffEvidence',$2::jsonb) WHERE id=$1`,
    [task.attemptId, JSON.stringify(receipt)]);
  task.status = 'blocked';
  task.reason = factoryEvidenceBlockReason(error.code);
  return true;
}

export async function retryingEvidenceBlockedExecution(tx: PoolClient, task: FactoryTask, attempt: FactoryAttempt) {
  if (task.stage !== 'execute' || task.status !== 'blocked' || !task.candidateId) return false;
  const parsed = evidenceBlockBindingSchema.safeParse(attempt.output.handoffEvidence ?? attempt.output.evidenceGate);
  if (!parsed.success || parsed.data.candidateId !== task.candidateId || parsed.data.sourceEventId !== task.sourceEventId) return false;
  const { rows: [receipt] } = await tx.query('SELECT request,result FROM factory_events WHERE "taskId"=$1 AND "eventId"=$2', [task.id, parsed.data.eventId]);
  const recorded = receipt?.result?.task, requested = receipt?.request?.change;
  if (!recorded || recorded.revision !== task.revision || recorded.attemptId !== task.attemptId || recorded.candidateId !== task.candidateId ||
    recorded.sourceEventId !== task.sourceEventId || recorded.stage !== 'execute' || recorded.status !== 'blocked' || receipt.result.refusal?.code !== parsed.data.code) return false;
  return requested?.action === 'advance' && requested.stage === 'approval' ||
    requested?.action === 'finish' && requested.status === 'passed' && parsed.data.code === FACTORY_VISUAL_EVIDENCE_REQUIRED;
}

export async function applyAdoptRetryChange(
  tx: PoolClient,
  task: FactoryTask,
  attempt: FactoryAttempt,
  change: Extract<FactoryChange, { action: 'adopt_retry' }>,
) {
  if (!['spec', 'execute', 'review'].includes(task.stage) || !attempt.runId || !['running', 'failed'].includes(task.status))
    fail('factoryTransition');
  const prior = await runFor(tx, task, attempt.runId);
  const retry = await runFor(tx, task, change.runId);
  const quotaRetry = prior.stopReason === 'quota_exhausted' && ['failed', 'paused'].includes(prior.status);
  if (
    (!quotaRetry && (prior.stopReason !== 'device_lost' || prior.status !== 'failed')) ||
    retry.retryOf !== prior.id || !sameExecutionTarget(prior, retry) || !sameRunInput(prior, retry) ||
    retry.kind !== prior.kind || retry.baseBranch !== prior.baseBranch ||
    (quotaRetry ? !quotaContinuationMatches(prior, retry) : retry.agentDefinition?.definitionDigest !== prior.agentDefinition?.definitionDigest)
  )
    fail('factoryRunMismatch');
  await tx.query(
    'UPDATE factory_attempts SET status=\'failed\',reason=$2,"sessionId"=$3,"finishedAt"=clock_timestamp() WHERE id=$1',
    [attempt.id, String(prior.error ?? (quotaRetry ? 'Quota exhausted' : 'Device lost')).slice(0, 4000), prior.sessionId],
  );
  if (task.stage === 'execute') task.candidateId = null;
  await freshAttempt(tx, task, task.stage, change.reason);
  await tx.query('UPDATE factory_attempts SET status=\'running\',"runId"=$2,"sessionId"=$3 WHERE id=$1', [task.attemptId, retry.id, retry.sessionId]);
  if (task.stage === 'review') {
    // A review retry keeps the admitted thread and candidate. Its fresh
    // worker cannot resume the failed CLI session or use its observations.
    if (!task.workspaceId || retry.workspaceId !== task.workspaceId || prior.workspaceId !== task.workspaceId ||
        !prior.thread_id || retry.thread_id !== prior.thread_id || retry.continuesRunId || retry.questionContinuation)
      fail('factoryRunMismatch');
    const database = drizzle(tx);
    if (!retry.agentDefinition) fail('factoryRunMismatch');
    const updated = await database.update(agentRuns).set({
      retryOf: null, sessionId: null,
    }).where(and(
      eq(agentRuns.id, retry.id), eq(agentRuns.retryOf, prior.id), eq(agentRuns.userId, task.userId),
      eq(agentRuns.workspaceId, task.workspaceId), eq(agentRuns.issueId, task.issueId),
    ));
    if (updated.rowCount !== 1) fail('factoryRunMismatch');
    const assignment = { check: attempt.output.check };
    await tx.query('UPDATE factory_attempts SET "sessionId"=NULL,output=output || $2::jsonb WHERE id=$1', [task.attemptId, JSON.stringify(assignment)]);
    await tx.query('INSERT INTO factory_events ("taskId","eventId",request,result) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [task.id, factoryEventId('quota-check-continuation', prior.id), JSON.stringify({ priorRunId: prior.id }), JSON.stringify({ runId: retry.id })]);
  }
  task.status = 'running';
}

export async function applyBindRunChange(
  tx: PoolClient,
  task: FactoryTask,
  attempt: FactoryAttempt,
  change: Extract<FactoryChange, { action: 'bind_run' }>,
) {
  if (task.status !== 'pending' || attempt.runId) fail('factoryTransition');
  const run = await runFor(tx, task, change.runId);
  const expectedKind = task.stage === 'spec' ? 'plan' : task.stage === 'execute' ? 'implement' : task.stage === 'review' ? 'acceptance' : null;
  if (!expectedKind || run.kind !== expectedKind) fail('factoryRunMismatch');
  if (!['queued', 'preparing', 'running', 'waiting_input', 'finishing'].includes(run.status)) fail('factoryRunMismatch');
  if (task.stage === 'review') {
    const { rows } = await tx.query('SELECT 1 FROM factory_attempts WHERE "taskId"=$1 AND "runId"=$2', [task.id, run.id]);
    if (rows.length) fail('factoryIndependentRunRequired');
  }
  // Select the last binding before looking up its run. Deleting it cannot
  // turn a retry or repair into a fresh dispatch or revive an older account.
  const database = drizzle(tx);
  const [bound] = attempt.position === 1 ? [] : await database.select({ runId: factoryAttempts.runId }).from(factoryAttempts).where(and(
    eq(factoryAttempts.taskId, task.id), eq(factoryAttempts.stage, task.stage),
    eq(jsonbText(factoryAttempts.output, 'requestEpoch'), task.sourceEventId),
    lt(factoryAttempts.position, attempt.position), isNotNull(factoryAttempts.runId),
  )).orderBy(desc(factoryAttempts.position)).limit(1);
  if (bound?.runId) {
    const [prior] = await database.select({ id: agentRuns.id, deviceId: agentRuns.deviceId, deviceRepoId: agentRuns.deviceRepoId, agentId: agentRuns.agentId, agentDefinition: agentRuns.agentDefinition })
      .from(agentRuns).where(and(eq(agentRuns.id, bound.runId), eq(agentRuns.userId, task.userId),
        eq(agentRuns.issueId, task.issueId), eq(agentRuns.workspaceId, run.workspaceId), isNull(agentRuns.deletedAt))).for('share');
    if (!prior || !(await factoryStageExecutionMatches(tx, task, attempt.id, prior, run)) ||
        !(await factoryStageAccountMatches(tx, task, prior, run)))
      throw new AgentProfileError('agentProfileModelUnavailable');
  }
  await tx.query(`UPDATE factory_attempts SET "runId"=$2,"sessionId"=$3,status='running',reason=$4,"finishedAt"=NULL WHERE id=$1`,
    [attempt.id, run.id, run.sessionId, task.reason]);
  if (task.stage === 'review') {
    // Binding changes this run's role, not the Task executor's role.
    // Its durable fence is SQL-atomic; push close only after commits.
    await (await import('../coding-workspace/review-sessions')).reviewRunBecameChecker(tx, run.id);
  }
  task.status = 'running';
}

export async function applyCandidateChange(
  tx: PoolClient,
  task: FactoryTask,
  attempt: FactoryAttempt,
  change: Extract<FactoryChange, { action: 'candidate' }>,
  recovering: boolean,
) {
  if (
    task.stage !== 'execute' ||
    factoryOutcome(task) === 'answer' ||
    task.candidateId !== null || attempt.candidateId !== null ||
    (task.status !== 'running' && !(recovering && task.status === 'blocked')) ||
    attempt.runId !== change.runId
  )
    fail('factoryTransition');
  const producingRun = await runFor(tx, task, change.runId);
  const machine = (await tx.query('SELECT name FROM devices WHERE id=$1 AND "ownerId"=$2', [producingRun.deviceId, task.userId])).rows[0];
  const branch = typeof producingRun.report?.previewDatabaseBranch === 'string' ? producingRun.report.previewDatabaseBranch.trim().slice(0, 500) || null : null;
  const { candidate } = change;
  const candidateId = randomUUID();
  await tx.query(
    'INSERT INTO factory_candidates (id,"taskId",sha,repository,environment,scope,"runId","previewDatabaseBranch","machineName",kind) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
    [candidateId, task.id, candidate.sha, candidate.repository, candidate.environment, candidate.scope, change.runId, branch, machine?.name ?? null, 'kind' in candidate ? candidate.kind : 'repository'],
  );
  task.candidateId = candidateId;
  if (!recovering) await tx.query('UPDATE factory_attempts SET "candidateId"=$2 WHERE id=$1', [attempt.id, candidateId]);
}

/** A question about another task must not close it. Only the original request
 * and its own primary attempts can finish the board item. */
async function completeAnswerIssue(tx: PoolClient, task: FactoryTask, runId: string) {
  const since = await readAnswerIssueStart(tx, task, runId);
  if (since) await completeFactoryIssue(tx, task, since);
}

async function verifyPassedFinish(
  tx: PoolClient,
  task: FactoryTask,
  attempt: FactoryAttempt,
  change: FactoryFinish,
  lifecycle: FactoryLifecycle | undefined,
  run: FinishRun | undefined,
) {
  const answer = answering(task);
  if (run) {
    if (answer && attempt.sessionId !== null && attempt.sessionId !== run.sessionId) fail('factoryRunMismatch');
    attempt.sessionId = run.sessionId;
  }
  const check = task.stage === 'review';
  if (check || ['approval', 'publish'].includes(task.stage)) {
    const gate = lifecycle?.gates?.[task.stage as keyof FactoryGates];
    if (!gate || !(await gate(tx, task, attempt, change, run))) fail('factoryConsumerGateRequired');
  }
  // An answer is the current execution's report. It has no candidate to
  // supply the environment, or to send to visual review and handoff.
  if (answer) {
    if (attempt.output.requestEpoch !== task.sourceEventId) fail('factoryStale');
    if (task.candidateId || attempt.candidateId || attempt.stage !== task.stage || attempt.status !== task.status ||
        run?.workspaceId !== task.workspaceId) fail('factoryRunMismatch');
    if (!run?.startedAt || !run.finishedAt || !run.report || !change.evidence.some(ref => ref.kind === 'report'))
      fail('factoryEvidenceRequired');
  } else if ((!task.candidateId && task.stage !== 'spec') || (!change.evidence.length && task.stage !== 'execute'))
    fail('factoryEvidenceRequired');
  const candidate = task.candidateId
    ? (await tx.query('SELECT * FROM factory_candidates WHERE id=$1 AND "taskId"=$2', [task.candidateId, task.id])).rows[0]
    : undefined;
  const environment = answer && run ? executionEvidenceEnvironment(run.deviceId, answer) : candidate?.environment;
  for (const evidence of change.evidence) {
    if (run && (evidence.runId !== run.id || evidence.sessionId !== run.sessionId))
      fail(check ? 'factoryConsumerGateRequired' : 'factoryEvidenceMismatch');
    if (evidence.candidateId !== task.candidateId || evidence.sha !== (candidate?.sha ?? null) || (environment != null && evidence.environment !== environment))
      fail('factoryEvidenceMismatch');
  }
  if (!run) return;
  await requireActiveBinding(tx, task, run);
  if (run.status !== 'succeeded' || !run.sessionId) fail(check ? 'factoryConsumerGateRequired' : 'factoryEvidenceRequired');
  if (task.stage === 'execute' && (run.stopReason !== 'submitted' || (!answer && !executionMatchesCandidate(run.report, candidate))))
    fail('factoryEvidenceMismatch');
  const db = drizzle(tx);
  const logs = change.evidence.map(({ kind, artifact }) => kind === 'log' && artifact.startsWith('run-chunk:')
    ? z.uuid().safeParse(artifact.slice('run-chunk:'.length)) : null);
  const chunkIds = logs.flatMap(log => log?.success ? [log.data] : []);
  const captureIds = change.evidence.map(e => captureIdOf(e.artifact)).filter((id): id is string => !!id && z.guid().safeParse(id).success);
  const chunks = chunkIds.length ? await db.select({ id: runChunks.id }).from(runChunks)
    .where(and(eq(runChunks.runId, run.id), inArray(runChunks.id, chunkIds))) : [];
  const captures = captureIds.length ? await db.select({ id: runCaptures.id, kind: runCaptures.kind }).from(runCaptures).where(and(
    inArray(runCaptures.id, captureIds), eq(runCaptures.runId, run.id), eq(runCaptures.userId, task.userId),
    eq(runCaptures.status, 'ready'), or(isNull(runCaptures.issueId), eq(runCaptures.issueId, task.issueId)))) : [];
  const found = new Set(chunks.map(row => row.id));
  const media = new Map(captures.map(row => [row.id, row.kind]));
  for (const [index, { kind, artifact }] of change.evidence.entries()) {
    if (kind === 'report' && artifact === `run-report:${run.id}` && run.report) continue;
    const log = logs[index];
    if (log && !log.success) fail('factoryInvalid');
    if (log && found.has(log.data.toLowerCase())) continue;
    const id = captureIdOf(artifact);
    if (id && (kind === 'screenshot' || kind === 'video') && media.get(id) === (kind === 'video' ? 'video' : 'image')) continue;
    fail('factoryArtifactMissing');
  }
  return { runId: run.id, sessionId: run.sessionId, answer, requiresVisualEvidence: task.stage === 'execute' && !answer };
}

/** A lost execution with a missing binding cannot authorize recovery.
 * It may only be marked blocked from its own, already failed run. No
 * request epoch is manufactured and a replacement attempt is untouched. */
export async function requireCurrentRequest(tx: PoolClient, task: FactoryTask, attempt: FactoryAttempt, change: FactoryChange) {
  if (change.action === 'cancel' || change.action === 'revoke' || attempt.output.requestEpoch === task.sourceEventId) return;
  if (change.action === 'finish' && change.status === 'blocked' && task.status === 'running' && attempt.status === 'running' &&
      attempt.stage === task.stage && attempt.runId && attempt.runId === change.output.runId &&
      !attempt.output.requestEpoch && change.output.reasonCode === 'device_recovery_unavailable') {
    const { rowCount } = await drizzle(tx).execute(sql`SELECT 1 FROM ${agentRuns} r WHERE r.id=${attempt.runId} AND r."userId"=${task.userId}
      AND r."workspaceId"=${task.workspaceId} AND r."issueId"=${task.issueId} AND r."finishedAt" IS NOT NULL
      AND r.status='failed' AND r."stopReason"='device_lost'
      AND NOT EXISTS(SELECT 1 FROM ${agentRuns} child WHERE child."retryOf"=r.id)
      FOR UPDATE OF r`);
    if (rowCount === 1) return;
  }
  fail('factoryStale');
}

export async function applyFinishChange(
  tx: PoolClient,
  task: FactoryTask,
  attempt: FactoryAttempt,
  change: FactoryFinish,
  eventId: string,
  lifecycle: FactoryLifecycle | undefined,
  completion?: Completion,
) {
  if (!['pending', 'running', 'waiting'].includes(task.status) && !(completion && task.status === 'blocked'))
    fail('factoryTransition');
  // Approval and publication verify their own receipts. All other
  // passes share the same locked run from the stage gate through artifact checks.
  const needsRun = change.status === 'passed' && !['approval', 'publish'].includes(task.stage);
  const run: FinishRun | undefined = needsRun && attempt.runId ? await lockedRun(tx, task, attempt.runId) : undefined;
  if (!run && attempt.runId) {
    const { rows: [source] } = await tx.query(
      ...pgStatement(sql`SELECT "sessionId" FROM ${agentRuns} WHERE id=${attempt.runId} AND "userId"=${task.userId} AND "issueId"=${task.issueId}`),
    );
    if (!source && change.status !== 'blocked') fail('factoryRunMismatch');
    if (source) attempt.sessionId = source.sessionId;
  }
  if (task.stage === 'review' && ['passed', 'failed'].includes(change.status)) {
    if (!attempt.runId || !lifecycle?.independent || !(await lifecycle.independent(tx, task, attempt.runId)))
      fail('factoryIndependentRunRequired');
  }
  if (needsRun && !run) fail('factoryEvidenceRequired');
  const producer = change.status === 'passed' ? await verifyPassedFinish(tx, task, attempt, change, lifecycle, run) : undefined;
  task.status = change.status;
  task.reason = change.reason;
  for (const key of ['blueprint', 'requestEpoch', 'delegation', 'foremanEventId', 'botDelegation', 'executionRoute', 'handoff', 'workerRoute']) {
    if (Object.hasOwn(change.output, key)) fail('factoryInvalid');
  }
  const finishedOutput = { ...attempt.output, ...change.output };
  // Even a successful test report cannot substitute for the current
  // implementation's actual screenshot or recording.
  if (producer?.requiresVisualEvidence && !(await hasFactoryVisualEvidence(tx, task, completion ?? producer))) {
    task.status = 'blocked';
    task.reason = factoryEvidenceBlockReason(FACTORY_VISUAL_EVIDENCE_REQUIRED);
    finishedOutput.evidenceGate = { code: FACTORY_VISUAL_EVIDENCE_REQUIRED, candidateId: task.candidateId, sourceEventId: task.sourceEventId, eventId };
    // Recovery retains the historical attempt's status, session and
    // submitted evidence. Append only the host refusal so the committed
    // snapshot returns 409 and a later ordinary retry has its exact fence.
    if (completion) await tx.query(`UPDATE factory_attempts SET output=COALESCE(output,'{}'::jsonb)||jsonb_build_object('evidenceGate',$2::jsonb) WHERE id=$1`,
      [attempt.id, JSON.stringify(finishedOutput.evidenceGate)]);
  }
  if (task.status === 'passed' && !change.evidence.length) fail('factoryEvidenceRequired');
  const accepted = task.stage === 'approval' && typeof change.output.deliverableAcceptanceId === 'string';
  if (task.status === 'passed' && (producer?.answer || accepted || task.stage === 'publish')) {
    const blueprint = completedPath(attempt.output.blueprint, task.stage, factoryOutcome(task), accepted);
    finishedOutput.blueprint = blueprint;
    if (completion) await tx.query(`UPDATE factory_attempts SET output=output || jsonb_build_object('blueprint',$2::jsonb)
      WHERE id=$1 AND "taskId"=$3`, [attempt.id, JSON.stringify(blueprint), task.id]);
  }
  if (!completion) await tx.query(
    `UPDATE factory_attempts SET status=$2,reason=$3,"sessionId"=$4,output=$5,evidence=$6,
       "finishedAt"=CASE WHEN $2<>'waiting' THEN clock_timestamp() END WHERE id=$1`,
    [attempt.id, task.status, task.reason, attempt.sessionId, JSON.stringify(finishedOutput), JSON.stringify(change.evidence)],
  );
  if (producer?.answer) await completeAnswerIssue(tx, task, producer.runId);
}

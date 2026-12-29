import { reportedCandidateShaSql, resolveFactoryCandidateSha } from './deliverable-snapshot';
import { questionExecutionContinuation } from './questions/execution-continuation';
import type { PoolClient } from "pg";
import { isDeepStrictEqual } from "node:util";
import { FactoryError } from "./contract";
import { factoryEventId } from "./event-id";
import type { FactoryTask } from "./store";
export function recoveryFail(code: string): never {
  throw new FactoryError(code);
}
const fail = recoveryFail;
export async function readFactoryCheckFailure(
  tx: PoolClient,
  task: FactoryTask,
) {
  if (
    !["failed", "blocked"].includes(task.status) ||
    task.stage !== "review" ||
    !task.candidateId
  )
    throw new FactoryError("factoryTransition");
  const {
    rows: [attempt],
  } = await tx.query(
    'SELECT * FROM factory_attempts WHERE id=$1 AND "taskId"=$2 FOR UPDATE',
    [task.attemptId, task.id],
  );
  const {
    rows: [finish],
  } = await tx.query(
    'SELECT result FROM factory_events WHERE "taskId"=$1 AND "eventId"=$2',
    [task.id, factoryEventId("check-completion", attempt?.runId ?? "")],
  );
  const {
    rows: [run],
  } = await tx.query(
    'SELECT * FROM agent_runs WHERE id=$1 AND "userId"=$2 AND "issueId"=$3 FOR UPDATE',
    [attempt?.runId, task.userId, task.issueId],
  );
  const {
    rows: [candidate],
  } = await tx.query(
    `SELECT c.*,${reportedCandidateShaSql()} AS "executionSha" FROM factory_candidates c
      JOIN agent_runs producer ON producer.id=c."runId" AND producer."userId"=$3 AND producer."issueId"=$4
      WHERE c.id=$1 AND c."taskId"=$2`,
    [task.candidateId, task.id, task.userId, task.issueId],
  );
  const sha = candidate ? await resolveFactoryCandidateSha(tx, task, candidate, candidate.executionSha) : null;
  const check = attempt?.output?.check,
    report = run?.report,
    receipt = finish?.result?.task;
  // Mechanical provenance only: the recorded failed finish already passed the
  // shared strict ancestry predicate. Do not reinterpret its failure's cause.
  if (
    !attempt ||
    attempt.status !== task.status ||
    attempt.stage !== task.stage ||
    attempt.candidateId !== task.candidateId ||
    !run ||
    !["succeeded", "failed", "stopped"].includes(run.status) ||
    run.stopRequestedAt ||
    ["cancelled", "revoked"].includes(run.stopReason) ||
    run.retryOf ||
    run.botId !== task.botId ||
    !run.sessionId ||
    run.sessionId !== attempt.sessionId ||
    !candidate ||
    receipt?.id !== task.id ||
    receipt.attemptId !== attempt.id ||
    receipt.candidateId !== candidate.id ||
    receipt.stage !== task.stage ||
    receipt.status !== task.status ||
    attempt.output?.completion?.trustedFailureProvenance !== true ||
    attempt.output.completion.runId !== run.id ||
    check?.stage !== task.stage ||
    check.requestEpoch !== task.sourceEventId ||
    attempt.output.requestEpoch !== task.sourceEventId ||
    check.candidateId !== candidate.id ||
    run.kind !== "acceptance" ||
    run.baseBranch !== sha ||
    check.sha !== sha ||
    check.repository !== candidate.repository ||
    check.environment !== `device:${run.deviceId}` ||
    check.candidateEnvironment !== candidate.environment ||
    check.deviceRepoId !== run.deviceRepoId ||
    report?.check?.sha !== sha ||
    report.check.readOnly !== true ||
    check.reportOnly !== true || check.command !== null || check.inferCommand !== false ||
    !isDeepStrictEqual(
      attempt.output,
      finish.result.attempts.find((a: { id: string }) => a.id === attempt.id)
        ?.output,
    ) ||
    !isDeepStrictEqual(report.check, attempt.output.completion.check) ||
    !isDeepStrictEqual(report.verify, attempt.output.completion.verify) ||
    run.stopReason !== attempt.output.completion.stopReason ||
    run.error !== attempt.output.completion.error
  )
    fail("factoryCheckBindingMismatch");

  return { task, attempt, run, candidate };
}

export const MAX_FIX_ATTEMPTS = 3;

/** At most MAX_FIX_ATTEMPTS new execute attempts beyond the first per
 * authenticated request. Host-verified question resume/recovery segments are
 * one execution; unreceipted attempts keep counting conservatively. */
export async function checkFactoryRepairBudget(tx: PoolClient, task: Pick<FactoryTask, "id">) {
  const { rows } = await tx.query<Pick<FactoryTask, 'id' | 'userId' | 'issueId' | 'sourceEventId' | 'botId'> & { attemptId: string; continuation: boolean }>(
    `SELECT t.id,t."userId",t."issueId",t."sourceEventId",t."botId",a.id AS "attemptId",r."questionContinuation" IS NOT NULL AS continuation
      FROM factory_attempts a JOIN factory_tasks t ON t.id=a."taskId" LEFT JOIN agent_runs r ON r.id=a."runId"
      WHERE a."taskId"=$1 AND a.stage='execute'
        AND (a.output->>'requestEpoch' IS NULL OR a.output->>'requestEpoch'=t."sourceEventId"::text)
        AND NOT (COALESCE(a.output->>'recovery','')='provider_failure' AND EXISTS (
          SELECT 1 FROM agent_runs failed WHERE failed.id=a."runId" AND failed."userId"=t."userId" AND failed."issueId"=t."issueId"
            AND failed.status='failed' AND failed."stopReason"='provider_failure' AND failed."stopRequestedAt" IS NULL))`, [task.id]);
  const parents = new Map(rows.map(row => [row.attemptId, row.attemptId]));
  const root = (id: string): string => {
    const parent = parents.get(id)!;
    if (parent === id) return id;
    const result = root(parent);
    parents.set(id, result);
    return result;
  };
  for (const row of rows) {
    if (!row.continuation) continue;
    const edge = await questionExecutionContinuation(tx, row, row.attemptId);
    if (!edge) continue;
    // A recovery binds the original question, failed direct predecessor
    // and recovered child. This union affects budget only, never command reads.
    const group = [edge.questionOriginAttemptId, edge.originAttemptId, edge.continuationAttemptId];
    if (group.some(id => !parents.has(id))) continue;
    const first = root(group[0]);
    for (const id of group.slice(1)) parents.set(root(id), first);
  }
  const executions = new Set([...parents.keys()].map(root)).size;
  if (executions > MAX_FIX_ATTEMPTS)
    throw new FactoryError("factoryRecoveryBudgetExceeded");
}

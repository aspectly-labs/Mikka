import { criterionVerificationStatus } from '@mikka/protocol/run';
import { factoryReviewVerdict } from './validation';
import { factoryDecisionWarnings } from "../project-decision-warnings";
import type { PoolClient } from "pg";
import type { RunReport } from "@mikka/protocol/run";
import {
  FactoryError,
  factoryBinding,
  type FactoryEvidence,
} from "./contract";
import { factoryCheckAssignment } from "./checks";
import { factoryNextStage } from "./flow";
import { factoryCheckIndependent } from "./check-independence";
import { factoryEventId } from "./event-id";
import { runCaptureEvidence } from "./evidence";
import type { FactoryTask, createFactoryStore } from "./store";

type CheckRunRow = {
  id: string;
  sessionId: string | null;
  report: RunReport | null;
  status: string;
  stopReason: string;
  stopRequestedAt: Date | null;
  error: string | null;
  finishedAt: Date | null;
  startedAt: Date | null;
};

type CheckAttemptCandidate = {
  candidateId: string | null;
  sha: string | null;
  environment: string;
};

type CheckOutcomeStatus = "passed" | "failed" | "blocked" | "waiting";
type ReviewVerdict = ReturnType<typeof factoryReviewVerdict> | undefined;

const GATE_REFUSAL_CODES = [
  "factoryConsumerGateRequired",
  "factoryCheckBindingMismatch",
  "factoryEvidenceMismatch",
  "factoryEvidenceRequired",
  "factoryIndependentRunRequired",
];

function classifyCheckOutcome(
  task: FactoryTask,
  run: CheckRunRow,
  attempt: CheckAttemptCandidate | undefined,
  reviewVerdict: ReviewVerdict,
  validTiming: boolean,
): { status: CheckOutcomeStatus; reason: string } {
  if (
    !run.sessionId ||
    !validTiming ||
    !run.report?.verify?.status ||
    !attempt?.candidateId ||
    (run.status === "stopped" && run.stopReason !== "asked_human") ||
    ["blocked", "device_lost", "timeout"].includes(run.stopReason)
  ) {
    return {
      status: "blocked",
      reason: `Independent check blocked: ${run.error ?? run.report?.blockedOn ?? run.stopReason ?? "missing session/report/candidate"}`,
    };
  }
  if (run.stopReason === "asked_human") {
    return {
      status: "waiting",
      reason: "Independent check awaits question assessment; gate remains closed",
    };
  }
  if (run.status !== "succeeded" || reviewVerdict === "changes_requested") {
    return {
      status: "failed",
      reason: `Independent ${task.stage} failed: ${run.error ?? run.report.criteria?.find((c) => !c.passed)?.text ?? run.report.verify?.output ?? run.stopReason}`,
    };
  }
  const reason = reviewVerdict === 'needs_judgment'
    ? 'Single review completed; the person must judge its ambiguous findings'
    : run.report?.criteria?.some(c => criterionVerificationStatus(c) === 'unverified')
      ? 'Single review completed with unverified observations and their reasons'
      : 'Single review passed on the fixed candidate';
  return { status: "passed", reason };
}

async function verifyFailureProvenance(
  tx: PoolClient,
  task: FactoryTask,
  run: CheckRunRow,
  validTiming: boolean,
  status: CheckOutcomeStatus,
  reason: string,
): Promise<{ status: CheckOutcomeStatus; reason: string; trustedFailureProvenance: boolean }> {
  // Failed results must be bound to the same independent session/candidate too.
  // Missing auth, old daemons or corrupted provenance need recovery, not an automatic repair.
  if (status !== "failed" && status !== "blocked") {
    return { status, reason, trustedFailureProvenance: false };
  }
  try {
    const assignment = await factoryCheckAssignment(tx, task.userId, run.id);
    if (
      !(await factoryCheckIndependent(tx, task, run.id)) ||
      run.report?.check?.sha !== assignment.baseBranch ||
      run.report.check.readOnly !== true ||
      run.report.filesChanged?.length !== 0 ||
      !validTiming
    )
      throw new FactoryError("factoryCheckBindingMismatch");
    return { status, reason, trustedFailureProvenance: true };
  } catch (error) {
    if (!(error instanceof FactoryError)) throw error;
    if (status === "failed") {
      return {
        status: "blocked",
        reason: `Independent check failure provenance rejected: ${error.code}; trusted recovery required`,
        trustedFailureProvenance: false,
      };
    }
    return { status, reason, trustedFailureProvenance: false };
  }
}

async function applyCheckFinishWithSavepoint(
  tx: PoolClient,
  store: ReturnType<typeof createFactoryStore>,
  task: FactoryTask,
  runId: string,
  initialStatus: CheckOutcomeStatus,
  reason: string,
  evidence: FactoryEvidence[],
  receiptFor: (status: CheckOutcomeStatus) => Record<string, unknown>,
) {
  const event = factoryEventId("check-completion", runId);
  try {
    // Failed gate validation makes no writes after this savepoint.
    await tx.query("SAVEPOINT factory_check_finish");
    const finished = await store.apply(
      task.userId,
      factoryBinding(task),
      event,
      { action: "finish", status: initialStatus, reason: reason.slice(0, 4000), evidence, output: receiptFor(initialStatus) },
      tx,
    );
    await tx.query("RELEASE SAVEPOINT factory_check_finish");
    return { status: initialStatus, finished };
  } catch (error) {
    await tx.query("ROLLBACK TO SAVEPOINT factory_check_finish");
    if (!(error instanceof FactoryError) || !GATE_REFUSAL_CODES.includes(error.code))
      throw error;
    const blocked: CheckOutcomeStatus = "blocked";
    const finished = await store.apply(
      task.userId,
      factoryBinding(task),
      event,
      {
        action: "finish",
        status: blocked,
        reason: `Independent check evidence rejected: ${error.code}; trusted recovery required`,
        evidence,
        output: receiptFor(blocked),
      },
      tx,
    );
    return { status: blocked, finished };
  }
}

/** Uses the same completion records and transaction as spec/execute reconciliation. */
export async function reconcileFactoryCheck(
  tx: PoolClient,
  store: ReturnType<typeof createFactoryStore>,
  task: FactoryTask,
  input: Record<string, unknown>,
) {
  const { rows: [run] } = await tx.query<CheckRunRow>(
    'SELECT r.* FROM factory_attempts a JOIN agent_runs r ON r.id=a."runId" WHERE a.id=$1 AND a."taskId"=$2 AND r.id=$3 AND r."userId"=$4 AND r."issueId"=$5 FOR UPDATE OF r',
    [task.attemptId, task.id, input.id, task.userId, task.issueId],
  );
  if (!run || task.stage !== "review")
    throw new FactoryError("factoryCheckBindingMismatch");
  if (run.stopRequestedAt || run.stopReason === "cancelled" || run.status === "cancelled") {
    await store.apply(
      task.userId,
      factoryBinding(task),
      factoryEventId("check-cancel", run.id),
      { action: "cancel", reason: "Independent check cancelled", internal: true },
      tx,
    );
    return;
  }
  // The store merges the completion into the locked attempt, preserving its assignment and route.
  const { rows: [attempt] } = await tx.query<CheckAttemptCandidate>(
    `SELECT c.id AS "candidateId", c.sha, c.environment
     FROM factory_attempts a LEFT JOIN factory_candidates c ON c.id=$3 AND c."taskId"=a."taskId"
     WHERE a.id=$1 AND a."taskId"=$2`,
    [task.attemptId, task.id, task.candidateId],
  );
  const startedAt = run.startedAt ? new Date(run.startedAt).getTime() : NaN;
  const finishedAt = run.finishedAt ? new Date(run.finishedAt).getTime() : NaN;
  const validTiming = Number.isFinite(startedAt) && Number.isFinite(finishedAt) && startedAt <= finishedAt;
  const evidence: FactoryEvidence[] =
    run.sessionId && run.report && attempt?.candidateId && Number.isFinite(finishedAt)
      ? [{
          artifact: `run-report:${run.id}`,
          kind: "report",
          runId: run.id,
          sessionId: run.sessionId,
          candidateId: attempt.candidateId,
          sha: attempt.sha,
          environment: attempt.environment,
          recordedAt: new Date(finishedAt).toISOString(),
        }]
      : [];
  const reviewVerdict = run.report?.verify?.status ? factoryReviewVerdict(run.report) : undefined;
  const output = {
    runId: run.id,
    decisionWarnings: await factoryDecisionWarnings(tx, task),
    stopReason: run.stopReason,
    error: run.error,
    verify: run.report?.verify,
    check: run.report?.check,
    summary: run.report?.summary?.slice(0, 2000),
    findings: run.report?.criteria?.filter((c) => !c.passed).slice(0, 3).map((c) => ({ ...c, evidence: c.evidence?.slice(0, 8000) })),
    knownIssues: run.report?.knownIssues?.slice(0, 5),
    trustedFailureProvenance: false,
  };
  // Screenshots and recordings the check took are run captures; reference them.
  if (evidence.length) {
    evidence.push(...(await runCaptureEvidence(tx, { id: run.id, userId: task.userId }, evidence[0], 100 - evidence.length)));
  }
  const initial = classifyCheckOutcome(task, run, attempt, reviewVerdict, validTiming);
  const verified = await verifyFailureProvenance(tx, task, run, validTiming, initial.status, initial.reason);
  output.trustedFailureProvenance = verified.trustedFailureProvenance;
  // A rejected receipt may retain the reported data for diagnosis, but it
  // cannot advertise a verdict. Build it after each gate decision.
  const receiptFor = (status: CheckOutcomeStatus) => ({
    completion: {
      ...output,
      ...(status === 'passed' || (status === 'failed' && reviewVerdict === 'changes_requested') ? { reviewVerdict } : {}),
    },
  });
  const { status, finished } = await applyCheckFinishWithSavepoint(
    tx, store, task, run.id, verified.status, verified.reason, evidence, receiptFor,
  );
  if (status === "passed") {
    const stage = await factoryNextStage(tx, finished.task);
    if (stage !== "approval") throw new FactoryError("factoryTransition");
    await store.apply(
      task.userId,
      factoryBinding(finished.task),
      factoryEventId("check-advance", run.id),
      { action: "advance", stage, reason: "Review complete; the candidate and implementation validation are ready for the person" },
      tx,
    );
  }
}

import { and, desc, eq, inArray, isNull, lt } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { agentRuns as runs, factoryAttempts as attempts } from "../db/schema";
import { withPoolTransaction } from "../db/pool-transaction";
import type { FactoryWorkspaceBoundary } from './background-workspace';
import { randomUUID } from "node:crypto";
import { wakeCoordinatorAfterCommit } from "../coordinator/wake-after-commit";
import { factoryCheckIndependent } from "./check-independence";
import { recordMonitorFailure, recoverMonitorIncidents } from "./monitor-incidents";
import { factoryScopeAllows, type FactoryIssueScope } from "./scope";
import { lockSkillPublication } from "../self-improvement/activation";
import { withPoolTransaction } from "../db/pool-transaction";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { factoryBinding, bindingSchema, FactoryError } from "./contract";
import { factoryEventId } from "./event-id";
import { monitorFingerprint } from "./monitor-fingerprint";
import { readFactoryPublicationReceiptV2 } from "./publication-receipt";
import { digest } from "./evidence";
import {
  createMonitorProbeRecorder,
  monitorProbeOutcome,
  validatedMonitorProof,
  type MonitorProbeAdapter,
} from "./monitor-probe";
import type {
  createFactoryStore,
  FactoryAuthorize,
  FactoryAttempt,
  FactoryGate,
  FactoryTask,
} from "./store";

const inputSchema = z
  .object({ binding: bindingSchema, sourceEventId: z.uuid() })
  .strict();
export type MonitorInput = z.infer<typeof inputSchema>;
export type MonitorNotice = {
  observationId: string;
  sourceEventId: string;
  taskId: string;
  issueId: string;
  candidateId: string;
  runId: string;
  sessionId: string;
  sha: string;
  environment: string;
  outcome: "failed" | "passed" | "blocked";
  incidentId: string | null;
  fingerprint: string | null;
  occurrences: number;
  transitionBlocked: boolean;
  publicationId?: string;
  target?: string;
  targetEnvironment?: string;
  operationId?: string;
  checkedReference?: string;
  kind?: string;
};
function fail(code: string): never {
  throw new FactoryError(code);
}
type MonitorAttempt = Pick<FactoryAttempt, "position" | "runId" | "output">;

async function publicationFor(tx: PoolClient, task: FactoryTask) {
  if (!task.candidateId) return;
  try {
    return await readFactoryPublicationReceiptV2(tx, task.userId, task.id, task.candidateId);
  } catch (error) {
    if (!(error instanceof FactoryError)) throw error;
  }
}

export async function monitorGate(tx: PoolClient, task: FactoryTask, attempt: MonitorAttempt, change: Parameters<FactoryGate>[3]) {
  if (task.stage !== "monitor" || !task.candidateId || !attempt.runId || !(await factoryCheckIndependent(tx, task, attempt.runId))) return false;
  const { rows: [observation] } = await tx.query(
    `SELECT o.*,r.report,r.status AS "runStatus",r."stopReason",r."stopRequestedAt",r."startedAt",r."finishedAt",
      c.sha,c.environment,c."runId" AS "executeRunId",execution."sessionId" AS "executeSessionId"
     FROM factory_monitor_observations o
     JOIN factory_candidates c ON c.id=o."candidateId" AND c."taskId"=o."taskId"
     JOIN agent_runs execution ON execution.id=c."runId" AND execution."userId"=o."userId" AND execution."issueId"=$5
     JOIN agent_runs r ON r.id=o."runId" AND r."userId"=o."userId" AND r."issueId"=$5 AND r."sessionId"=o."sessionId"
     JOIN coordinator_events e ON e.id=o."sourceEventId" AND e.kind='run_finished' AND e."userId"=o."userId" AND e."runId"=r.id AND e."issueId"=r."issueId"
     WHERE o.id=$1 AND o."userId"=$2 AND o."taskId"=$3 AND o."candidateId"=$4 AND o.evidence=$6::jsonb`,
    [change.output.monitorObservationId, task.userId, task.id, task.candidateId, task.issueId, JSON.stringify(change.evidence)],
  );
  if (
    !observation ||
    observation.outcome !== "passed" ||
    attempt.runId !== observation.runId ||
    observation.runStatus !== "succeeded" ||
    observation.stopRequestedAt ||
    observation.stopReason !== "submitted" ||
    observation.report?.verify?.status !== "passed" ||
    !observation.report?.verify?.command ||
    observation.report?.verify?.exitCode !== 0 ||
    observation.report?.verify?.timedOut !== false ||
    observation.report?.verify?.signal !== null ||
    (observation.report?.check && (observation.report.check.sha !== observation.sha || observation.report.check.readOnly !== true)) ||
    observation.report?.filesChanged?.length !== 0
  )
    return false;
  const publication = await publicationFor(tx, task);
  if (!publication) return false;
  const proof = await validatedMonitorProof(tx, task, attempt.output, publication, {
    id: observation.runId,
    sessionId: observation.sessionId,
    startedAt: observation.startedAt,
    finishedAt: observation.finishedAt,
  });
  if (
    !proof ||
    monitorProbeOutcome(proof.audit, publication) !== "passed" ||
    !change.output.monitorAudit ||
    digest(change.output.monitorAudit) !== digest(proof.audit)
  )
    return false;
  // Preserve the newest attempt even when its run no longer qualifies. An inner join
  // could silently resurrect an older pass if the latest verifier was stopped.
  const stages = await drizzle(tx).selectDistinctOn([attempts.stage], {
    stage: attempts.stage, status: attempts.status, evidence: attempts.evidence,
    runId: runs.id, sessionId: runs.sessionId, finishedAt: attempts.finishedAt,
  }).from(attempts).leftJoin(runs, and(
    eq(runs.id, attempts.runId), eq(runs.sessionId, attempts.sessionId),
    eq(runs.userId, task.userId), eq(runs.issueId, task.issueId),
    eq(runs.status, "succeeded"), isNull(runs.stopRequestedAt),
  )).where(and(
    eq(attempts.taskId, task.id), eq(attempts.candidateId, task.candidateId),
    inArray(attempts.stage, ["review", "verify", "approval", "publish"]), lt(attempts.position, attempt.position),
  )).orderBy(attempts.stage, desc(attempts.position));
  if (stages.length !== 4 || stages.some(s => s.status !== "passed" || !s.evidence.length)) return false;
  const review = stages.find(s => s.stage === "review")!;
  const verify = stages.find(s => s.stage === "verify")!;
  const publish = stages.find(s => s.stage === "publish")!;
  // A passed daemon report alone cannot bypass independent verification or human publication gates.
  const runIds = [observation.executeRunId, review.runId, verify.runId, observation.runId];
  const sessionIds = [observation.executeSessionId, review.sessionId, verify.sessionId, observation.sessionId];
  return Boolean(
    runIds.every(Boolean) && new Set(runIds).size === 4 &&
    sessionIds.every(Boolean) && new Set(sessionIds).size === 4 &&
    publish.finishedAt && observation.finishedAt && observation.finishedAt >= publish.finishedAt &&
    [review, verify].every(stage => stage.evidence.every(e =>
      e.candidateId === task.candidateId && e.sha === observation.sha && e.environment === observation.environment,
    )),
  );
}

type WorkspaceKeyFn = (userId: string, issueId: string, tx: PoolClient) => Promise<string>;
type AppendEvidenceFn = (tx: PoolClient, notice: MonitorNotice) => Promise<void>;
type MonitorKeys = ReturnType<typeof monitorFingerprint>;

async function recordFailedMonitorIncident(
  tx: PoolClient,
  authorize: FactoryAuthorize,
  workspaceKey: WorkspaceKeyFn,
  userId: string,
  scope: string,
  task: FactoryTask,
  keys: MonitorKeys,
) {
  // The event consumer deduplicates failures onto their original issue.
  // The receipt-bound ledger still rejects caller-selected issue changes.
  // Read a hint first, then fence the original issue before taking the
  // ledger's incident advisory/row locks (the same issue -> incident order).
  const { rows: [original] } = await tx.query<{ id: string; issueId: string; taskId: string }>(
    'SELECT id,"issueId","taskId" FROM factory_monitor_incidents WHERE "userId"=$1 AND "workspaceKey"=$2 AND fingerprint=$3',
    [userId, scope, keys.fingerprint],
  );
  if (original) {
    let current: (FactoryIssueScope & { taskScopeVersion: number | null; taskWorkspaceId: string | null }) | undefined;
    try {
      ({ rows: [current] } = await tx.query<FactoryIssueScope & { taskScopeVersion: number | null; taskWorkspaceId: string | null }>(
        'SELECT i."userId",i.scope,i."scopeVersion",i."workspaceId",i."ownershipState",t."scopeVersion" AS "taskScopeVersion",t."workspaceId" AS "taskWorkspaceId" FROM issues i JOIN factory_tasks t ON t."issueId"=i.id AND t.id=$2 AND t."userId"=$3 WHERE i.id=$1 FOR UPDATE OF i NOWAIT',
        [original.issueId, original.taskId, userId],
      ));
    } catch (error) {
      // Different actors can hold A -> B and B -> A. Do not wait for a
      // second issue lock: both reconcilers roll back factoryStale and
      // leave the durable input pending, without finishing its task.
      if (error && typeof error === "object" && "code" in error && error.code === "55P03") fail("factoryStale");
      throw error;
    }
    if (
      !current ||
      !factoryScopeAllows({ userId, workspaceId: current.taskWorkspaceId }, current) ||
      !(await authorize(userId, original.issueId, tx)) ||
      (await workspaceKey(userId, original.issueId, tx)) !== scope
    )
      fail("factoryNotFound");
  }
  const incident = await recordMonitorFailure(tx, {
    ownerId: userId,
    workspaceKey: scope,
    fingerprint: keys.fingerprint,
    checkKey: keys.checkKey,
    issueId: original?.issueId ?? task.issueId,
    taskId: task.id,
    candidateId: task.candidateId!,
  });
  if (original && incident.id !== original.id) throw Error("factoryMonitorIncidentConflict");
  if (!(await authorize(userId, incident.issueId, tx))) fail("factoryNotFound");
  return incident;
}

async function assessMonitorEvent(
  tx: PoolClient, task: FactoryTask, input: MonitorInput, scope: string, authorize: FactoryAuthorize, workspaceKey: WorkspaceKeyFn,
) {
  const { userId } = task;
  if (task.stage !== "monitor" || !task.candidateId) fail("factoryTransition");
  const { rows: [skillPublication] } = await tx.query(
    `SELECT action FROM factory_publications WHERE "taskId"=$1 AND "candidateId"=$2 AND status='succeeded' ORDER BY "finishedAt" DESC LIMIT 1`,
    [task.id, task.candidateId],
  );
  if (skillPublication?.action === "activate_skill")
    await lockSkillPublication(tx, { taskId: task.id, candidateId: task.candidateId, issueId: task.issueId, action: skillPublication.action }, userId);
  const { rows: [source] } = await tx.query<{
    id: string; sessionId: string | null; startedAt: Date | null; finishedAt: Date | null;
    report: { verify?: { status?: string } } | null; status: string; stopReason: string | null; stopRequestedAt: Date | null;
    sha: string; environment: string; repository: string; scope: string; monitorPosition: number; monitorOutput: FactoryAttempt["output"];
  }>(
    `SELECT r.*,e.id AS "sourceEventId",c.sha,c.repository,c.environment,c.scope,
      a.id AS "monitorAttemptId",a.position AS "monitorPosition",a.output AS "monitorOutput"
     FROM coordinator_events e JOIN agent_runs r ON r.id=e."runId" AND r."userId"=e."userId" AND r."issueId"=e."issueId"
     JOIN factory_attempts a ON a."runId"=r.id AND a.id=$4 AND a."taskId"=$3
     JOIN factory_candidates c ON c.id=$5 AND c."taskId"=$3
     WHERE e.id=$1 AND e."userId"=$2 AND e."issueId"=$6 AND e.kind='run_finished' FOR SHARE OF r`,
    [input.sourceEventId, userId, task.id, task.attemptId, task.candidateId, task.issueId],
  );
  if (!source?.report || !source.sessionId || !source.finishedAt || source.stopRequestedAt ||
    !["succeeded", "failed"].includes(source.status) ||
    !["submitted", "error", "timeout"].includes(source.stopReason ?? "")
  )
    fail("factoryMonitorSourceMismatch");
  const publication = await publicationFor(tx, task);
  const attempt = { runId: source.id, position: source.monitorPosition, output: source.monitorOutput };
  const proof = publication ? await validatedMonitorProof(tx, task, attempt.output, publication, source) : undefined;
  const independent = await factoryCheckIndependent(tx, task, source.id);
  const result = independent && proof && publication ? monitorProbeOutcome(proof.audit, publication) : "blocked";
  const initialOutcome: MonitorNotice["outcome"] = result === "passed" && (source.status !== "succeeded" || source.report.verify?.status !== "passed")
    ? "blocked" : result;
  const keys = monitorFingerprint({
    userId,
    workspaceKey: scope,
    repository: source.repository,
    environment: publication?.targetEnvironment ?? "unverified",
    target: publication ? JSON.stringify([publication.verifiedTarget.kind, publication.target]) : `unverified:${task.id}:${task.candidateId}`,
    component: source.scope,
    check: "registered-target-readback-v1",
    failure: proof?.audit.errorCode ?? "probe-or-publication-unverified",
  });
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [JSON.stringify([userId, scope, keys.checkKey])]);
  const incident = initialOutcome === "failed"
    ? await recordFailedMonitorIncident(tx, authorize, workspaceKey, userId, scope, task, keys)
    : null;
  const report = {
    artifact: `run-report:${source.id}`, kind: "report" as const, recordedAt: source.finishedAt.toISOString(),
    runId: source.id, sessionId: source.sessionId, candidateId: task.candidateId, sha: source.sha, environment: source.environment,
  };
  return { report, attempt, publication, proof, initialOutcome, incident, checkKey: keys.checkKey };
}

async function recordMonitorObservation(
  tx: PoolClient, store: ReturnType<typeof createFactoryStore>, authorize: FactoryAuthorize, appendEvidence: AppendEvidenceFn,
  task: FactoryTask, input: MonitorInput, scope: string, assessment: Awaited<ReturnType<typeof assessMonitorEvent>>,
) {
  const { report, attempt, publication, proof, initialOutcome, incident, checkKey } = assessment;
  const { userId } = task;
  const id = randomUUID();
  const evidence: import("./contract").FactoryEvidence[] = [report];
  if (proof) evidence.push({ ...report, artifact: proof.artifact, kind: "log" });
  await tx.query(
    `INSERT INTO factory_monitor_observations (id,"userId","workspaceKey","sourceEventId","runId","sessionId","taskId","candidateId","incidentId","checkKey",request,evidence,outcome)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [id, userId, scope, input.sourceEventId, report.runId, report.sessionId, task.id, report.candidateId, incident?.id ?? null, checkKey, JSON.stringify(input), JSON.stringify(evidence), initialOutcome],
  );
  const output = { ...attempt.output, monitorObservationId: id, ...(proof ? { monitorAudit: proof.audit } : {}) };
  const change = {
    action: "finish" as const, evidence, output, status: initialOutcome,
    reason: initialOutcome === "failed"
      ? "Persisted monitor failure; original issue retained"
      : "Same-candidate recovery checked after independent verification and approved publication",
  };
  if (change.status === "passed" && !(await monitorGate(tx, task, attempt, change))) {
    change.status = "blocked";
    await tx.query("UPDATE factory_monitor_observations SET outcome='blocked' WHERE id=$1", [id]);
  }
  const outcome = change.status;
  if (outcome === "blocked") change.reason = "Recovery lacks exact candidate, independent verification or approved publication evidence";
  const transitionBlocked = !["pending", "running", "waiting"].includes(task.status);
  if (!transitionBlocked)
    await store.apply(userId, input.binding, factoryEventId("monitor", input.sourceEventId), change, tx);
  const passed = outcome === "passed" && !transitionBlocked;
  const recoveredIssueIds = passed
    ? await recoverMonitorIncidents(tx, authorize, { ownerId: userId, workspaceKey: scope, checkKey }, id)
    : [];
  const notice: MonitorNotice = {
    observationId: id, sourceEventId: input.sourceEventId, taskId: task.id,
    issueId: incident?.followupIssueId ?? incident?.issueId ?? task.issueId,
    candidateId: report.candidateId, runId: report.runId, sessionId: report.sessionId,
    sha: report.sha, environment: report.environment, outcome, transitionBlocked,
    incidentId: incident?.id ?? null, fingerprint: incident?.fingerprint ?? null,
    occurrences: incident?.occurrences ?? 0,
  };
  if (publication) {
    notice.publicationId = publication.publicationId;
    notice.target = publication.target;
    notice.targetEnvironment = publication.targetEnvironment;
    notice.operationId = publication.verifiedTarget.operationId;
    notice.checkedReference = publication.reference;
    notice.kind = publication.verifiedTarget.kind;
  }
  if (!(await authorize(userId, notice.issueId, tx))) fail("factoryNotFound");
  await tx.query("UPDATE factory_monitor_observations SET result=$2 WHERE id=$1", [id, JSON.stringify(notice)]);
  await tx.query(
    `INSERT INTO coordinator_events (id,"userId",kind,"dedupeKey","issueId","runId",payload,tier,"botId")
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT ("dedupeKey") DO NOTHING`,
    [
      factoryEventId("monitor-notice", id),
      userId,
      passed ? "run_report" : "run_blocked",
      `factory-monitor:${id}`,
      notice.issueId,
      notice.runId,
      JSON.stringify({
        ...notice,
        origin: "factory-monitor",
        text: `Factory monitor ${outcome}; evidence ${id}`,
        reason: transitionBlocked ? "factoryMonitorTransitionBlocked: contract coordination required" : `Factory monitor ${outcome}`,
      }),
      passed ? "result" : "attention",
      task.botId,
    ],
  );
  wakeCoordinatorAfterCommit(tx, userId);
  await appendEvidence(tx, notice);
  for (const issueId of recoveredIssueIds)
    if (issueId !== notice.issueId) await appendEvidence(tx, { ...notice, issueId });
  return notice;
}

async function consumeMonitorInTx(
  tx: PoolClient,
  store: ReturnType<typeof createFactoryStore>,
  authorize: FactoryAuthorize,
  workspaceKey: WorkspaceKeyFn,
  appendEvidence: AppendEvidenceFn,
  userId: string,
  input: MonitorInput,
): Promise<MonitorNotice & { replayed: boolean }> {
  // Serialize document writes before the canonical store takes issue SHARE locks.
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [JSON.stringify(["factory-monitor-owner", userId])]);
  const task = await store.lockTask(tx, userId, input.binding.taskId);
  if (task) await tx.query("SELECT id FROM issues WHERE id=$1 FOR UPDATE", [task.issueId]);
  if (!task || task.issueId !== input.binding.issueId || !(await authorize(userId, task.issueId, tx))) fail("factoryNotFound");
  if (["cancelled", "revoked"].includes(task.status)) fail("factoryStopped");
  const scope = await workspaceKey(userId, task.issueId, tx);
  const { rows: [prior] } = await tx.query(
    'SELECT *,request=$3::jsonb AS same FROM factory_monitor_observations WHERE "userId"=$1 AND "sourceEventId"=$2 FOR UPDATE',
    [userId, input.sourceEventId, JSON.stringify(input)],
  );
  if (prior) {
    if (!prior.same || prior.workspaceKey !== scope) fail("factoryReplayMismatch");
    const notice = prior.result as MonitorNotice;
    if (!(await authorize(userId, notice.issueId, tx))) fail("factoryNotFound");
    await tx.query("UPDATE factory_monitor_observations SET deliveries=deliveries+1 WHERE id=$1", [prior.id]);
    return { ...notice, replayed: true };
  }
  if (digest(factoryBinding(task)) !== digest(input.binding)) fail("factoryStale");
  const assessment = await assessMonitorEvent(tx, task, input, scope, authorize, workspaceKey);
  const notice = await recordMonitorObservation(tx, store, authorize, appendEvidence, task, input, scope, assessment);
  return { ...notice, replayed: false };
}

/** Existing events + existing Factory store. No timers, external writes, dispatch or wake implementation. */
export function createFactoryMonitor(
  pool: Pool,
  store: ReturnType<typeof createFactoryStore>,
  authorize: FactoryAuthorize,
  workspaceKey: WorkspaceKeyFn,
  appendEvidence: AppendEvidenceFn = async () => {},
  probes: MonitorProbeAdapter[] = [],
  botId: string | null = null,
  withWorkspace?: FactoryWorkspaceBoundary,
) {
  async function consume(
    userId: string,
    raw: MonitorInput,
    existing?: PoolClient,
  ): Promise<MonitorNotice & { replayed: boolean }> {
    const parsed = inputSchema.safeParse(raw);
    if (!parsed.success) fail("factoryInvalid");
    const input = parsed.data;
    const run = (tx: PoolClient) => consumeMonitorInTx(tx, store, authorize, workspaceKey, appendEvidence, userId, input);
    const transact = () => (existing ? run(existing) : withPoolTransaction(pool, run));
    return withWorkspace ? withWorkspace(userId, input.binding.taskId, transact, existing) : transact();
  }
  return {
    consume,
    probeRun: createMonitorProbeRecorder(authorize, probes),
    /** Called by the existing Coordinator reconciliation; #176 retains ownership of waking it. */
    async reconcile(userId: string) {
      const { rows } = await pool.query(
        `SELECT t.*,e.id AS "monitorEventId" FROM factory_tasks t
         JOIN factory_attempts a ON a.id=t."attemptId" AND a."taskId"=t.id
         JOIN coordinator_events e ON e."runId"=a."runId" AND e."userId"=t."userId" AND e."issueId"=t."issueId" AND e.kind='run_finished'
         WHERE t."userId"=$1 AND t."botId" IS NOT DISTINCT FROM $2::uuid AND t.stage='monitor' AND t.status NOT IN ('cancelled','revoked')
          AND EXISTS (SELECT 1 FROM "user" u WHERE u.id=t."userId")
         AND NOT EXISTS (SELECT 1 FROM factory_monitor_observations o WHERE o."userId"=$1 AND o."sourceEventId"=e.id)
         ORDER BY e."createdAt" LIMIT 50`,
        [userId, botId],
      );
      let observed = 0;
      for (const task of rows) {
        try {
          await consume(userId, { binding: factoryBinding(task), sourceEventId: task.monitorEventId });
          observed++;
        } catch (error) {
          if (
            !(error instanceof FactoryError) ||
            !["factoryNotFound", "factoryStopped", "factoryStale", "factoryMonitorSourceMismatch"].includes(error.code)
          )
            throw error;
        }
      }
      return { observed };
    },
  };
}

/** Same authorized reconciliation transaction, using its persisted completion event. */
export function createFactoryMonitorRunConsumer(monitor: ReturnType<typeof createFactoryMonitor>) {
  return async (tx: PoolClient, _store: ReturnType<typeof createFactoryStore>, task: FactoryTask, run: Record<string, unknown>) => {
    const {rows:[event]}=await tx.query(`SELECT id FROM coordinator_events WHERE "userId"=$1 AND "issueId"=$2 AND "runId"=$3 AND "botId" IS NOT DISTINCT FROM $4::uuid AND kind='run_finished' ORDER BY "createdAt" DESC LIMIT 1`,[task.userId,task.issueId,run.id,task.botId]);
    if (!event) throw new FactoryError("factoryMonitorSourceMismatch");
    return monitor.consume(task.userId,{binding:factoryBinding(task),sourceEventId:event.id},tx);
  };
}

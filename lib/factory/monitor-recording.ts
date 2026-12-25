import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { wakeCoordinatorAfterCommit } from "../coordinator/wake-after-commit";
import { FactoryError } from "./contract";
import { factoryEventId } from "./event-id";
import type { monitorFingerprint } from "./monitor-fingerprint";
import type { MonitorPublication, validatedMonitorProof } from "./monitor-probe";
import type { MonitorInput, MonitorNotice } from "./monitor";
import type { createFactoryStore, FactoryAuthorize, FactoryGate, FactoryTask } from "./store";

type AppendEvidenceFn = (tx: PoolClient, notice: MonitorNotice) => Promise<void>;
type MonitorKeys = ReturnType<typeof monitorFingerprint>;

function fail(code: string): never {
  throw new FactoryError(code);
}

async function noticeFor(
  tx: PoolClient,
  observation: {
    id: string;
    sourceEventId: string;
    taskId: string;
    candidateId: string;
    runId: string;
    sessionId: string;
    incidentId: string | null;
    outcome: MonitorNotice["outcome"];
    evidence: { sha: string; environment: string }[];
  },
): Promise<MonitorNotice> {
  const {
    rows: [incident],
  } = await tx.query("SELECT * FROM factory_monitor_incidents WHERE id=$1", [
    observation.incidentId,
  ]);
  const {
    rows: [task],
  } = await tx.query('SELECT "issueId",status FROM factory_tasks WHERE id=$1', [
    observation.taskId,
  ]);
  return {
    observationId: observation.id,
    sourceEventId: observation.sourceEventId,
    taskId: observation.taskId,
    issueId: incident?.followupIssueId ?? incident?.issueId ?? task.issueId,
    candidateId: observation.candidateId,
    runId: observation.runId,
    sessionId: observation.sessionId,
    sha: observation.evidence[0].sha,
    environment: observation.evidence[0].environment,
    outcome: observation.outcome,
    incidentId: incident?.id ?? null,
    fingerprint: incident?.fingerprint ?? null,
    occurrences: incident?.occurrences ?? 0,
    transitionBlocked: false,
  };
}

export async function recordMonitorObservation(
  tx: PoolClient,
  store: ReturnType<typeof createFactoryStore>,
  authorize: FactoryAuthorize,
  gate: FactoryGate,
  userId: string,
  scope: string,
  input: MonitorInput,
  task: FactoryTask,
  source: Record<string, any>,
  attempt: Parameters<typeof validatedMonitorProof>[2],
  proof: Awaited<ReturnType<typeof validatedMonitorProof>>,
  keys: MonitorKeys,
  initialOutcome: MonitorNotice["outcome"],
  failed: boolean,
  incidentId: string | null,
) {
  const id = randomUUID();
  const evidence: import("./contract").FactoryEvidence[] = [
    {
      artifact: `run-report:${source.id}`,
      kind: "report" as const,
      runId: source.id,
      sessionId: source.sessionId,
      candidateId: task.candidateId,
      sha: source.sha,
      environment: source.environment,
      recordedAt: source.finishedAt.toISOString(),
    },
  ];
  if (proof)
    evidence.push({
      ...evidence[0],
      artifact: proof.artifact,
      kind: "log",
      // The persisted reference is recorded after the raw chunk was inserted.
      recordedAt: source.finishedAt.toISOString(),
    });
  await tx.query(
    `INSERT INTO factory_monitor_observations (id,"userId","workspaceKey","sourceEventId","runId","sessionId","taskId","candidateId","incidentId","checkKey",request,evidence,outcome)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [id, userId, scope, input.sourceEventId, source.id, source.sessionId, task.id, task.candidateId, incidentId, keys.checkKey, JSON.stringify(input), JSON.stringify(evidence), initialOutcome],
  );
  const change = {
    action: "finish" as const,
    status: failed ? ("failed" as const) : ("passed" as const),
    reason: failed
      ? "Persisted monitor failure; original issue retained"
      : "Same-candidate recovery checked after independent verification and approved publication",
    evidence,
    output: { ...source.monitorOutput, monitorObservationId: id, ...(proof ? { monitorAudit: proof.audit } : {}) },
  };
  let outcome: MonitorNotice["outcome"] = initialOutcome;
  if (outcome === "passed" && !(await gate(tx, task, attempt, change))) {
    outcome = "blocked";
    await tx.query("UPDATE factory_monitor_observations SET outcome='blocked' WHERE id=$1", [id]);
  }
  const transitionBlocked = !["pending", "running", "waiting"].includes(task.status);
  if (!transitionBlocked)
    await store.apply(
      userId,
      input.binding,
      factoryEventId("monitor", input.sourceEventId),
      {
        ...change,
        status: outcome,
        reason:
          outcome === "blocked"
            ? "Recovery lacks exact candidate, independent verification or approved publication evidence"
            : change.reason,
      },
      tx,
    );
  let recoveredIssueIds: string[] = [];
  if (outcome === "passed" && !transitionBlocked) {
    const { rows: open } = await tx.query(
      'SELECT coalesce("followupIssueId","issueId") AS "issueId" FROM factory_monitor_incidents WHERE "userId"=$1 AND "workspaceKey"=$2 AND "checkKey"=$3 AND status=\'open\' FOR UPDATE',
      [userId, scope, keys.checkKey],
    );
    for (const row of open)
      if (!(await authorize(userId, row.issueId, tx))) fail("factoryNotFound");
    recoveredIssueIds = [...new Set(open.map((row) => String(row.issueId)))];
    await tx.query(
      'UPDATE factory_monitor_incidents SET status=\'recovered\',"recoveredObservationId"=$4,"updatedAt"=now() WHERE "userId"=$1 AND "workspaceKey"=$2 AND "checkKey"=$3 AND status=\'open\'',
      [userId, scope, keys.checkKey, id],
    );
  }
  return { id, outcome, transitionBlocked, recoveredIssueIds };
}

export async function publishMonitorNotice(
  tx: PoolClient,
  authorize: FactoryAuthorize,
  appendEvidence: AppendEvidenceFn,
  userId: string,
  task: FactoryTask,
  sourceRunId: string,
  publication: MonitorPublication | undefined,
  recorded: { id: string; outcome: MonitorNotice["outcome"]; transitionBlocked: boolean; recoveredIssueIds: string[] },
): Promise<MonitorNotice> {
  const { id, outcome, transitionBlocked, recoveredIssueIds } = recorded;
  const { rows: [observation] } = await tx.query("SELECT * FROM factory_monitor_observations WHERE id=$1", [id]);
  const notice: MonitorNotice = {
    ...(await noticeFor(tx, observation)),
    transitionBlocked,
    ...(publication
      ? {
          publicationId: publication.publicationId,
          target: publication.target,
          targetEnvironment: publication.targetEnvironment,
          operationId: publication.verifiedTarget.operationId,
          checkedReference: publication.reference,
          kind: publication.verifiedTarget.kind,
        }
      : {}),
  };
  if (!(await authorize(userId, notice.issueId, tx))) fail("factoryNotFound");
  await tx.query("UPDATE factory_monitor_observations SET result=$2 WHERE id=$1", [id, JSON.stringify(notice)]);
  await tx.query(
    `INSERT INTO coordinator_events (id,"userId",kind,"dedupeKey","issueId","runId",payload,tier,"botId")
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT ("dedupeKey") DO NOTHING`,
    [
      factoryEventId("monitor-notice", id),
      userId,
      outcome === "passed" && !transitionBlocked ? "run_report" : "run_blocked",
      `factory-monitor:${id}`,
      notice.issueId,
      sourceRunId,
      JSON.stringify({
        ...notice,
        origin: "factory-monitor",
        text: `Factory monitor ${outcome}; evidence ${id}`,
        reason: transitionBlocked ? "factoryMonitorTransitionBlocked: contract coordination required" : `Factory monitor ${outcome}`,
      }),
      outcome === "passed" && !transitionBlocked ? "result" : "attention",
      task.botId,
    ],
  );
  wakeCoordinatorAfterCommit(tx, userId);
  await appendEvidence(tx, notice);
  for (const issueId of recoveredIssueIds)
    if (issueId !== notice.issueId) await appendEvidence(tx, { ...notice, issueId });
  return notice;
}

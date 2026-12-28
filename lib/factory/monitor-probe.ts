import { randomUUID } from "node:crypto";
import {
  lockSkillPublication,
  probeSkillActivation,
} from "../self-improvement/activation";
import type { PoolClient } from "pg";
import { z } from "zod";
import { factoryBinding, bindingSchema, FactoryError, type FactoryBinding } from "./contract";
import type { FactoryAuthorize, FactoryTask, FactoryAttempt } from "./store";
import { digest } from "./evidence";
import {
  readFactoryPublicationReceiptV2,
  skillActivationProof,
} from "./publication-receipt";
import { factoryEventId } from "./event-id";

type MonitorPublication = Awaited<
  ReturnType<typeof readFactoryPublicationReceiptV2>
>;
const iso = z.iso.datetime();
const monitorAuditSchema = z
  .object({
    version: z.literal(1),
    publicationId: z.uuid(),
    approvalId: z.uuid(),
    candidateId: z.uuid(),
    sha: z.string().regex(/^[a-f0-9]{40}$/),
    repository: z.string(),
    environment: z.string(),
    scope: z.string(),
    action: z.enum(["deploy_preview", "deploy_production", "activate_skill"]),
    target: z.string(),
    targetEnvironment: z.string(),
    kind: z.enum([
      "local-artifact",
      "preview-deployment",
      "production-deployment",
      "skill-activation",
    ]),
    skill: skillActivationProof
      .extend({ runId: z.uuid(), mountReceiptId: z.uuid().nullable() })
      .strict()
      .optional(),
    operationId: z.string(),
    checkedReference: z.string(),
    requestId: z.uuid(),
    runId: z.uuid(),
    sessionId: z.string(),
    startedAt: iso,
    finishedAt: iso,
    command: z.string(),
    exitCode: z.number().int().nullable(),
    signal: z.string().nullable(),
    timedOut: z.boolean(),
    observedSha: z.string(),
    observedTarget: z.string(),
    observedEnvironment: z.string(),
    observedOperationId: z.string(),
    observedReference: z.string(),
    errorCode: z.string().nullable(),
    logArtifacts: z.array(z.string()).length(1),
  })
  .strict();
export type MonitorAudit = z.infer<typeof monitorAuditSchema>;
const proofSchema = z
  .object({
    binding: bindingSchema,
    eventId: z.uuid(),
    audit: monitorAuditSchema,
    artifact: z.string().regex(/^run-chunk:[a-f0-9-]{36}$/),
    artifactHash: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
type MonitorProof = z.infer<typeof proofSchema>;
type ProbeResult = Pick<MonitorAudit, "command" | "exitCode" | "signal" | "timedOut" | "observedSha" |
  "observedTarget" | "observedEnvironment" | "observedOperationId" | "observedReference" | "errorCode" |
  "skill"> & { stdout: string; stderr: string };

export interface MonitorProbeAdapter {
  kind: "local-artifact" | "preview-deployment" | "production-deployment";
  target: string;
  environment: string;
  repository: string;
  execute(receipt: MonitorPublication): Promise<ProbeResult>;
}

function buildMonitorProof(
  candidateId: string,
  receipt: MonitorPublication,
  binding: FactoryBinding,
  eventId: string,
  runId: string,
  sessionId: string,
  startedAt: string,
  finishedAt: string,
  { stdout, stderr, ...observed }: ProbeResult,
) {
  const artifactId = randomUUID();
  const artifact = `run-chunk:${artifactId}`;
  const defined = Object.fromEntries(Object.entries(observed).filter(([, value]) => value !== undefined));
  const audit = monitorAuditSchema.parse({
    ...defined,
    version: 1,
    publicationId: receipt.publicationId,
    approvalId: receipt.approvalId,
    candidateId,
    ...receipt.candidate,
    action: receipt.action,
    target: receipt.target,
    targetEnvironment: receipt.targetEnvironment,
    kind: receipt.verifiedTarget.kind,
    operationId: receipt.verifiedTarget.operationId,
    checkedReference: receipt.reference,
    requestId: randomUUID(),
    runId,
    sessionId,
    startedAt,
    finishedAt,
    logArtifacts: [artifact],
  });
  const chunk = { type: "factory-monitor-probe", version: 1, binding, audit, stdout, stderr };
  const proof: MonitorProof = { binding, eventId, audit, artifact, artifactHash: digest(chunk) };
  return { artifactId, audit, chunk, proof };
}

/** Completion owns the transaction. Sequence zero is reserved for the same-run probe. */
export function createMonitorProbeRecorder(authorize: FactoryAuthorize, adapters: MonitorProbeAdapter[]) {
  return async (userId: string, runId: string, tx: PoolClient, completionReport?: unknown) => {
    const { rows: [task] } = await tx.query<FactoryTask>(
      `SELECT t.* FROM factory_tasks t JOIN factory_attempts a ON a.id=t."attemptId" WHERE a."runId"=$1 AND t."userId"=$2 AND t.stage='monitor' FOR UPDATE OF t`,
      [runId, userId],
    );
    if (!task) return;
    if (!(await authorize(userId, task.issueId, tx)) || task.status !== "running" || !task.candidateId)
      throw new FactoryError("factoryMonitorProbeStopped");
    const receipt = await readFactoryPublicationReceiptV2(tx, userId, task.id, task.candidateId);
    await lockSkillPublication(tx, receipt, userId);
    const { rows: [run] } = await tx.query(
      `SELECT * FROM agent_runs WHERE id=$1 AND "userId"=$2 AND "issueId"=$3 FOR UPDATE`,
      [runId, userId, task.issueId],
    );
    if (!run || !["running", "finishing"].includes(run.status) || !run.sessionId || !run.startedAt || run.stopRequestedAt)
      throw new FactoryError("factoryMonitorProbeRunRequired");
    if (!monitorPublicationSupported(receipt))
      throw new FactoryError("factoryMonitorProbeUnavailable");
    // Read after the task lock. A concurrent replay may have committed its proof while we waited.
    const { rows: [attempt] } = await tx.query<Pick<FactoryAttempt, "output">>("SELECT output FROM factory_attempts WHERE id=$1", [task.attemptId]);
    const eventId = factoryEventId("monitor-probe", runId);
    const binding = factoryBinding(task);
    if (attempt.output.monitorProof) {
      const prior = proofSchema.parse(attempt.output.monitorProof);
      if (prior.eventId !== eventId || digest(prior.binding) !== digest(binding) || prior.audit.publicationId !== receipt.publicationId)
        throw new FactoryError("factoryReplayMismatch");
      return prior.audit;
    }
    const adapter = adapters.find(
      (a) =>
        a.kind === receipt.verifiedTarget.kind &&
        a.target === receipt.target &&
        a.environment === receipt.targetEnvironment &&
        a.repository === receipt.candidate.repository,
    );
    if (!adapter && receipt.action !== "activate_skill")
      throw new FactoryError("factoryMonitorProbeUnavailable");
    const startedAt = new Date().toISOString();
    const result =
      receipt.action === "activate_skill"
        ? await probeSkillActivation(tx, receipt, runId, userId, completionReport)
        : await adapter!.execute(receipt);
    const finishedAt = new Date().toISOString();
    const { artifactId, audit, chunk, proof } = buildMonitorProof(
      task.candidateId, receipt, binding, eventId, runId, run.sessionId, startedAt, finishedAt, result,
    );
    await tx.query('INSERT INTO run_chunks (id,"runId",seq,chunk,"createdAt") VALUES ($1,$2,0,$3,clock_timestamp())', [
      artifactId, runId, JSON.stringify(chunk),
    ]);
    await tx.query("UPDATE factory_attempts SET output=output || $2::jsonb WHERE id=$1", [
      task.attemptId, JSON.stringify({ monitorProof: proof }),
    ]);
    return audit;
  };
}

export async function validatedMonitorProof(
  tx: PoolClient,
  task: FactoryTask,
  output: FactoryAttempt["output"],
  receipt: MonitorPublication,
  run: {
    id: string;
    sessionId: string | null;
    startedAt: Date | null;
    finishedAt: Date | null;
  },
) {
  const parsed = proofSchema.safeParse(output.monitorProof);
  if (!parsed.success || !monitorPublicationSupported(receipt)) return;
  const proof = parsed.data,
    a = proof.audit,
    v = receipt.verifiedTarget;
  if (
    proof.eventId !== factoryEventId("monitor-probe", run.id) ||
    digest(proof.binding) !== digest(factoryBinding(task)) ||
    a.publicationId !== receipt.publicationId ||
    a.approvalId !== receipt.approvalId ||
    a.candidateId !== task.candidateId ||
    a.sha !== receipt.candidate.sha ||
    a.repository !== receipt.candidate.repository ||
    a.environment !== receipt.candidate.environment ||
    a.scope !== receipt.candidate.scope ||
    a.action !== receipt.action ||
    a.target !== receipt.target ||
    a.targetEnvironment !== receipt.targetEnvironment ||
    a.kind !== v.kind ||
    a.operationId !== v.operationId ||
    a.checkedReference !== receipt.reference ||
    a.runId !== run.id ||
    a.sessionId !== run.sessionId ||
    a.logArtifacts[0] !== proof.artifact
  )
    return;
  if (v.provider || a.version !== 1) return;
  if (v.skill) {
    if (!skillAuditMatches(a, receipt)) return;
    const observed = await probeSkillActivation(tx, receipt, run.id, task.userId);
    if (digest(observed.skill) !== digest(a.skill) || observed.errorCode !== a.errorCode) return;
  } else if (a.skill) return;
  const start = Date.parse(a.startedAt),
    end = Date.parse(a.finishedAt);
  if (
    !run.startedAt ||
    !run.finishedAt ||
    start < Date.parse(receipt.publishedAt) ||
    start < Date.parse(v.observedAt) ||
    start < new Date(run.startedAt).getTime() ||
    end < start ||
    end > new Date(run.finishedAt).getTime()
  )
    return;
  const { rows: [row] } = await tx.query('SELECT * FROM run_chunks WHERE id=$1 AND "runId"=$2 AND seq=0', [
    proof.artifact.slice("run-chunk:".length),
    run.id,
  ]);
  if (
    !row ||
    new Date(row.createdAt).getTime() > new Date(run.finishedAt).getTime() ||
    row.chunk?.type !== "factory-monitor-probe" ||
    !monitorAuditSchema.safeParse(row.chunk.audit).success ||
    !bindingSchema.safeParse(row.chunk.binding).success ||
    digest(row.chunk) !== proof.artifactHash ||
    digest(row.chunk.audit) !== digest(a) ||
    digest(row.chunk.binding) !== digest(proof.binding)
  )
    return;
  return proof;
}
function skillAuditMatches(a: MonitorAudit, r: MonitorPublication) {
  if (!a.skill || !a.skill.mountReceiptId || a.skill.runId !== a.runId) return false;
  const { runId: _runId, mountReceiptId: _receiptId, ...proof } = a.skill;
  return digest(proof) === digest(r.verifiedTarget.skill);
}
/** Only an established target fault triggers repair. Missing or uncertain evidence blocks. */
export function monitorProbeOutcome(a: MonitorAudit, r: MonitorPublication): "passed" | "failed" | "blocked" {
  if (a.timedOut || a.signal || !monitorPublicationSupported(r) || r.verifiedTarget.provider) return "blocked";
  const cleanExit = a.exitCode === 0 && !a.errorCode;
  if (r.verifiedTarget.kind === "skill-activation") {
    if (!skillAuditMatches(a, r)) return "blocked";
    if (a.errorCode === "skill-run-failed") return "failed";
  } else if (a.errorCode === "content-mismatch" || a.errorCode === "missing") return "failed";
  const matches = a.observedSha === r.candidate.sha && a.observedTarget === r.target &&
    a.observedEnvironment === r.targetEnvironment && a.observedOperationId === r.verifiedTarget.operationId &&
    a.observedReference === r.reference;
  return cleanExit && matches ? "passed" : "blocked";
}

/** Explicit V2 adoption; old preview/local receipts can never represent production. */
export function monitorPublicationSupported(r: MonitorPublication): boolean {
  const v = r.verifiedTarget;
  if (v.kind === "skill-activation")
    return (
      r.version === 2 &&
      r.action === "activate_skill" &&
      !!v.skill &&
      !v.provider &&
      r.target === "mikka-builtin:run-report" &&
      ["preview", "production"].includes(r.targetEnvironment)
    );
  if (v.kind === "local-artifact")
    return r.action === "deploy_preview" && !v.provider;
  if (!v.provider || r.version !== 2) return false;
  return (
    (r.action === "deploy_production" &&
      v.kind === "production-deployment" &&
      r.targetEnvironment === "production" &&
      v.provider.environment === "production") ||
    (r.action === "deploy_preview" &&
      v.kind === "preview-deployment" &&
      r.targetEnvironment === "preview" &&
      v.provider.environment === "preview")
  );
}

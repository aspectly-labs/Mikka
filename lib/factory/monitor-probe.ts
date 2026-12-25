import { randomUUID } from "node:crypto";
import {
  lockSkillPublication,
  probeSkillActivation,
} from "../self-improvement/activation";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { bindingSchema, FactoryError, type FactoryBinding } from "./contract";
import type { FactoryAuthorize, FactoryTask, FactoryAttempt } from "./store";
import { digest } from "./evidence";
import {
  readFactoryPublicationReceiptV2,
  verifiedPublicationTarget,
  skillActivationProof,
} from "./publication-receipt";
import { configuredVercelMonitorProbes } from "./vercel-monitor";
import { configuredLocalPublicationAdapters } from "./local-publication";
import { factoryEventId } from "./event-id";
import type { MonitorV2Observation } from "./monitor-v2-binding";
import { executeLocalMonitorProbe } from "./monitor-probe-local";
import {
  buildMonitorV2Observation,
  evaluateMonitorProbeFailed,
  evaluateMonitorProbePassed,
  evaluateMonitorPublicationSupported,
  skillAuditMatches,
} from "./monitor-probe-eval";

export type MonitorPublication = Awaited<
  ReturnType<typeof readFactoryPublicationReceiptV2>
>;
const iso = z.iso.datetime();
export const monitorAuditSchema = z
  .object({
    version: z.union([z.literal(1), z.literal(2)]),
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
    provider: verifiedPublicationTarget.shape.provider,
    skill: skillActivationProof
      .extend({ runId: z.uuid(), mountReceiptId: z.uuid().nullable() })
      .strict()
      .optional(),
    health: z
      .object({
        path: z.literal("/mikka/api/health"),
        immutableStatus: z.number().int(),
        immutableBodyValid: z.boolean().optional(),
        aliasBodyValid: z.boolean().nullable().optional(),
        aliasOrigin: z.string().nullable(),
        aliasBefore: z.string().nullable(),
        aliasAfter: z.string().nullable(),
        aliasStatus: z.number().int().nullable(),
      })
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
export type MonitorProof = z.infer<typeof proofSchema>;
export interface MonitorProbeAdapter {
  kind: "local-artifact" | "preview-deployment" | "production-deployment";
  target: string;
  environment: string;
  repository: string;
  execute(receipt: MonitorPublication): Promise<{
    command: string;
    exitCode: number | null;
    signal: string | null;
    timedOut: boolean;
    observedSha: string;
    observedTarget: string;
    observedEnvironment: string;
    observedOperationId: string;
    observedReference: string;
    errorCode: string | null;
    stdout: string;
    stderr: string;
    provider?: MonitorAudit["provider"];
    health?: MonitorAudit["health"];
  }>;
}
const bindingFor = (t: FactoryTask): FactoryBinding => ({
  taskId: t.id,
  issueId: t.issueId,
  attemptId: t.attemptId,
  revision: t.revision,
  candidateId: t.candidateId,
});

export function createLocalMonitorProbe(config: {
  root: string;
  target: string;
  environment: string;
  repository: string;
}): MonitorProbeAdapter {
  if (!config.root.startsWith("/") || !/^local(?:-|$)/.test(config.environment))
    throw new FactoryError("factoryMonitorTargetInvalid");
  return {
    kind: "local-artifact",
    ...config,
    execute: (receipt) => executeLocalMonitorProbe(config.root, receipt),
  };
}
export function configuredMonitorProbes(
  env: Record<string, string | undefined>,
): MonitorProbeAdapter[] {
  const publication = configuredLocalPublicationAdapters(env);
  const cloud = configuredVercelMonitorProbes(env);
  if (!publication.length) return cloud;
  return [
    ...cloud,
    createLocalMonitorProbe({
      root: env.FACTORY_LOCAL_PUBLICATION_ROOT!,
      target: publication[0].target,
      environment: publication[0].environment,
      repository: env.FACTORY_LOCAL_PUBLICATION_REPOSITORY!,
    }),
  ];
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
  result: Awaited<ReturnType<MonitorProbeAdapter["execute"]>> & { skill?: MonitorAudit["skill"] },
) {
  const artifactId = randomUUID();
  const artifact = `run-chunk:${artifactId}`;
  const audit = monitorAuditSchema.parse({
    version: receipt.verifiedTarget.provider ? 2 : 1,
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
    command: result.command,
    exitCode: result.exitCode,
    signal: result.signal,
    timedOut: result.timedOut,
    observedSha: result.observedSha,
    observedTarget: result.observedTarget,
    observedEnvironment: result.observedEnvironment,
    observedOperationId: result.observedOperationId,
    observedReference: result.observedReference,
    errorCode: result.errorCode,
    ...("skill" in result ? { skill: result.skill } : {}),
    ...(result.provider ? { provider: result.provider } : {}),
    ...(result.health ? { health: result.health } : {}),
    logArtifacts: [artifact],
  });
  const chunk = { type: "factory-monitor-probe", version: 1, binding, audit, stdout: result.stdout, stderr: result.stderr };
  const proof: MonitorProof = { binding, eventId, audit, artifact, artifactHash: digest(chunk) };
  return { artifactId, audit, chunk, proof };
}

/** Private backend producer. Existing daemon batches start at seq 1; seq 0 is a same-run artifact slot. */
export function createMonitorProbeRecorder(
  pool: Pool,
  authorize: FactoryAuthorize,
  adapters: MonitorProbeAdapter[],
) {
  return async (
    userId: string,
    runId: string,
    existing?: PoolClient,
    completionReport?: unknown,
  ) => {
    const tx = existing ?? (await pool.connect());
    try {
      if (!existing) await tx.query("BEGIN");
      const { rows: [task] } = await tx.query<FactoryTask>(
        `SELECT t.* FROM factory_tasks t JOIN factory_attempts a ON a.id=t."attemptId" WHERE a."runId"=$1 AND t."userId"=$2 AND t.stage='monitor' FOR UPDATE OF t`,
        [runId, userId],
      );
      if (!task) {
        if (!existing) await tx.query("COMMIT");
        return;
      }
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
      const { rows: [attempt] } = await tx.query<FactoryAttempt>("SELECT * FROM factory_attempts WHERE id=$1", [task.attemptId]);
      const eventId = factoryEventId("monitor-probe", runId);
      const binding = bindingFor(task);
      if (attempt.output.monitorProof) {
        const prior = proofSchema.parse(attempt.output.monitorProof);
        if (prior.eventId !== eventId || digest(prior.binding) !== digest(binding) || prior.audit.publicationId !== receipt.publicationId)
          throw new FactoryError("factoryReplayMismatch");
        if (!existing) await tx.query("COMMIT");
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
      if (!existing) await tx.query("COMMIT");
      return audit;
    } catch (error) {
      if (!existing) await tx.query("ROLLBACK");
      throw error;
    } finally {
      if (!existing) tx.release();
    }
  };
}

export async function validatedMonitorProof(
  tx: PoolClient,
  task: FactoryTask,
  attempt: FactoryAttempt,
  receipt: MonitorPublication,
  run: {
    id: string;
    sessionId: string | null;
    startedAt: Date | null;
    finishedAt: Date | null;
  },
) {
  const parsed = proofSchema.safeParse(attempt.output.monitorProof);
  if (!parsed.success || !monitorPublicationSupported(receipt)) return;
  const proof = parsed.data,
    a = proof.audit,
    v = receipt.verifiedTarget;
  if (
    proof.eventId !== factoryEventId("monitor-probe", run.id) ||
    digest(proof.binding) !== digest(bindingFor(task)) ||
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
  if (v.provider && (!a.provider || a.version !== 2 || digest(a.provider) !== digest(v.provider) || !a.health)) return;
  if (!v.provider && (a.version !== 1 || a.provider || a.health)) return;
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
/** Translate only the persisted host probe fields into the shared V2 binding check. */
export function monitorV2ObservationFromAudit(a: MonitorAudit, r: MonitorPublication): MonitorV2Observation | undefined {
  return buildMonitorV2Observation(a, r);
}

export function monitorProbePassed(a: MonitorAudit, r: MonitorPublication) {
  return evaluateMonitorProbePassed(a, r);
}

/** Only established target health faults trigger repair. Unknown identity,
 * moved production aliases, missing credentials and transport uncertainty block. */
export function monitorProbeFailed(a: MonitorAudit, r: MonitorPublication): boolean {
  return evaluateMonitorProbeFailed(a, r);
}

/** Explicit V2 adoption; old preview/local receipts can never represent production. */
export function monitorPublicationSupported(r: MonitorPublication): boolean {
  return evaluateMonitorPublicationSupported(r);
}

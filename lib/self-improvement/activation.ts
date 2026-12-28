import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { FactoryError } from "../factory/contract";
import type { FactoryTask } from "../factory/store";
import type { PublicationAdapter } from "../factory/approval";
import {
  publicationBindingHash,
  type PublicationInput,
} from "../factory/publication-operation";
import type { PublicationAdapterReceipt } from "../factory/publication-receipt";
import { digest } from "./contract";
import { isModelEvaluationResult } from "./evaluation-comparison";
import { lockSkillScope, resolveSkillVersion } from "./registry";

const SKILL_ACTIVATION_TARGET = "mikka-builtin:run-report";
type Registered = Awaited<ReturnType<typeof resolveSkillVersion>>;
export type SkillActivationDependencies = {
  readRegisteredCandidate(
    tx: PoolClient,
    userId: string,
    taskId: string,
    candidateId: string,
  ): Promise<Registered>;
  passingEvaluation(
    tx: PoolClient,
    userId: string,
    proposalId: string,
    versionId: string,
    evaluationId: string,
  ): Promise<{ evaluationId: string; digest: string; result: unknown }>;
};
function fail(): never {
  throw new FactoryError("factorySkillActivationEvidenceRequired");
}

/** Bind the exact immutable bytes/result into the existing authenticated evidence read. */
export async function readSkillApprovalEvidence(
  tx: PoolClient,
  task: Pick<FactoryTask, "id" | "userId" | "issueId" | "candidateId">,
) {
  const {
    rows: [metadata],
  } = await tx.query(
    'SELECT * FROM improvement_skill_candidates WHERE "factoryTaskId"=$1 AND "candidateId"=$2 AND "userId"=$3',
    [task.id, task.candidateId, task.userId],
  );
  if (!metadata) return undefined;
  if (metadata.issueId !== task.issueId) fail();
  await tx.query("SELECT id FROM issues WHERE id=$1 FOR SHARE", [task.issueId]);
  await lockSkillScope(tx, task.userId, task.issueId, metadata.repoId);
  const version = await resolveSkillVersion(
    tx,
    task.userId,
    {
      issueId: task.issueId,
      agentId: metadata.agentId,
      deviceRepoId: metadata.repoId,
    },
    metadata.versionId,
  );
  const {
    rows: [evaluation],
  } = await tx.query(
    `SELECT e.id,e.scope,r.result,r.digest FROM improvement_skill_evaluations e
    JOIN improvement_evaluation_results r ON r."evaluationId"=e.id
    WHERE e."userId"=$1 AND e."proposalId"=$2 AND e."candidateVersionId"=$3 ORDER BY e."createdAt" DESC,e.id DESC LIMIT 1`,
    [task.userId, metadata.proposalId, metadata.versionId],
  );
  if (
    !evaluation ||
    !isModelEvaluationResult(evaluation.result) ||
    evaluation.result.passed !== true ||
    evaluation.digest !== digest(evaluation.result) ||
    evaluation.result.evaluationId !== evaluation.id ||
    evaluation.result.proposalId !== metadata.proposalId ||
    evaluation.result.candidateVersionId !== metadata.versionId ||
    evaluation.scope?.factoryTaskId !== task.id ||
    evaluation.scope?.candidateId !== task.candidateId ||
    evaluation.scope?.issueId !== task.issueId ||
    evaluation.scope?.agentId !== metadata.agentId ||
    evaluation.scope?.repoId !== metadata.repoId ||
    digest(evaluation.scope) !== digest(evaluation.result.scope)
  )
    fail();
  return {
    artifact: version.artifact,
    markdown: version.markdown,
    metadata: version.metadata!,
    evaluation: {
      evaluationId: evaluation.id as string,
      digest: evaluation.digest as string,
      result: evaluation.result as unknown,
    },
  };
}

type ActivationEnvironment = "preview" | "production";
type ActivationAuth = NonNullable<PublicationInput["authorization"]>;

async function loadAuthorizedActivationTask(
  tx: PoolClient | undefined,
  input: PublicationInput,
  environment: ActivationEnvironment,
): Promise<{ tx: PoolClient; auth: ActivationAuth; task: FactoryTask }> {
  const auth = input.authorization;
  if (!tx || !auth || auth.action !== "activate_skill" || auth.target !== SKILL_ACTIVATION_TARGET || auth.targetEnvironment !== environment || !auth.binding.candidateId) fail();
  const { rows: [task] } = await tx.query<FactoryTask>(
    'SELECT * FROM factory_tasks WHERE id=$1 AND "userId"=$2 FOR UPDATE',
    [auth.binding.taskId, auth.ownerId],
  );
  if (!task || task.issueId !== auth.binding.issueId || task.candidateId !== auth.binding.candidateId
    || task.attemptId !== auth.binding.attemptId || task.revision !== auth.binding.revision
    || task.stage !== "publish" || task.status !== "pending") fail();
  return { tx, auth, task };
}

async function verifyActivationEvidence(
  tx: PoolClient,
  dependencies: SkillActivationDependencies,
  input: PublicationInput,
  auth: ActivationAuth,
  task: FactoryTask,
) {
  const evidence = await readSkillApprovalEvidence(tx, task);
  if (!evidence) fail();
  const registered = await dependencies.readRegisteredCandidate(tx, auth.ownerId, task.id, task.candidateId!);
  const metadata = registered.metadata;
  if (!metadata || metadata.commitSha !== input.candidate.sha || metadata.repository !== input.candidate.repository
    || metadata.candidateId !== task.candidateId || digest(registered.artifact) !== digest(evidence.artifact)
    || registered.markdown !== evidence.markdown) fail();
  const evaluation = await dependencies.passingEvaluation(tx, auth.ownerId, metadata.proposalId, metadata.versionId, evidence.evaluation.evaluationId);
  if (digest(evaluation) !== digest(evidence.evaluation)) fail();
  const { rows: [withdrawn] } = await tx.query(
    `SELECT id FROM improvement_skill_lifecycle WHERE "versionId"=$1 AND operation='withdraw'`,
    [metadata.versionId],
  );
  if (withdrawn) fail();
  return { registered, metadata, evaluation };
}

async function recordAndVerifyActivation(
  tx: PoolClient,
  input: PublicationInput,
  auth: ActivationAuth,
  registered: Registered,
  metadata: NonNullable<Registered["metadata"]>,
  readOnly: boolean,
) {
  if (!readOnly) {
    if (!input.beforeCreate) fail();
    await input.beforeCreate();
    await tx.query(
      `INSERT INTO improvement_skill_lifecycle(id,"userId","issueId","repoId","versionId",operation,"publicationId","approvalId")
      VALUES($1,$2,$3,$4,$5,'activate',$6,$7) ON CONFLICT ("publicationId",operation) DO NOTHING`,
      [randomUUID(), auth.ownerId, metadata.issueId, metadata.repoId, metadata.versionId, input.idempotencyKey, auth.approvalId],
    );
  }
  const { rows: [activation] } = await tx.query(
    `SELECT * FROM improvement_skill_lifecycle WHERE "publicationId"=$1 AND operation='activate'`,
    [input.idempotencyKey],
  );
  const { rows: [latest] } = await tx.query(
    `SELECT * FROM improvement_skill_lifecycle WHERE "userId"=$1 AND "issueId"=$2 AND "repoId"=$3 ORDER BY "createdAt" DESC,id DESC LIMIT 1`,
    [auth.ownerId, metadata.issueId, metadata.repoId],
  );
  if (!activation || activation.userId !== auth.ownerId || activation.issueId !== metadata.issueId
    || activation.repoId !== metadata.repoId || activation.versionId !== metadata.versionId
    || activation.approvalId !== auth.approvalId || latest?.id !== activation.id) fail();
  const observed = await resolveSkillVersion(
    tx,
    auth.ownerId,
    { issueId: metadata.issueId, agentId: metadata.agentId, deviceRepoId: metadata.repoId },
    metadata.versionId,
  );
  if (digest(observed.artifact) !== digest(registered.artifact) || observed.markdown !== registered.markdown) fail();
  return observed;
}

async function executeSkillActivation(
  dependencies: SkillActivationDependencies,
  environment: ActivationEnvironment,
  input: PublicationInput,
  tx: PoolClient | undefined,
  readOnly = false,
): Promise<PublicationAdapterReceipt> {
  const { tx: activeTx, auth, task } = await loadAuthorizedActivationTask(tx, input, environment);
  const { registered, metadata, evaluation } = await verifyActivationEvidence(activeTx, dependencies, input, auth, task);
  const observed = await recordAndVerifyActivation(activeTx, input, auth, registered, metadata, readOnly);
  const reference = `skill-activation:${input.idempotencyKey}:${metadata.versionId}:sha256:${observed.artifact.sha256}`;
  return {
    reference,
    verifiedTarget: {
      kind: "skill-activation",
      operationId: input.idempotencyKey,
      target: SKILL_ACTIVATION_TARGET,
      environment,
      repository: metadata.repository,
      sha: metadata.commitSha,
      reference,
      observedAt: new Date().toISOString(),
      skill: {
        version: 1,
        publicationId: input.idempotencyKey,
        bindingHash: publicationBindingHash(input),
        versionId: metadata.versionId,
        sha256: observed.artifact.sha256,
        proposalId: metadata.proposalId,
        evaluationId: evaluation.evaluationId,
      },
    },
  };
}

export function createSkillActivationAdapters(dependencies: SkillActivationDependencies): PublicationAdapter[] {
  return (["preview", "production"] as const).map((environment) => ({
    action: "activate_skill",
    target: SKILL_ACTIVATION_TARGET,
    environment,
    execute: (input, tx) => executeSkillActivation(dependencies, environment, input, tx),
    reconcile: (input, _checkpoint, tx) => executeSkillActivation(dependencies, environment, input, tx, true),
  }));
}

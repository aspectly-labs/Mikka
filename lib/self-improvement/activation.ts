import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { FactoryError } from "../factory/contract";
import type { FactoryTask } from "../factory/store";
import type { ActivateFactorySkill } from "../factory/approval";
import {
  publicationBindingHash,
  type PublicationInput,
} from "../factory/publication-operation";
import type { SkillPublicationReceipt } from "../factory/publication-receipt";
import { digest, ImprovementError } from "./contract";
import { resolveSkillVersion } from "./registry";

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
  // The registry locks the task, issue and skill scope, and revalidates the
  // candidate's live source and immutable bytes. The evaluation owner alone
  // verifies the result, complete comparison snapshot and withdrawal state.
  // Select the latest completed assessment, including one which did not pass.
  try {
    const registered = await dependencies.readRegisteredCandidate(tx, auth.ownerId, task.id, task.candidateId!);
    const metadata = registered.metadata;
    if (!metadata || metadata.commitSha !== input.candidate.sha || metadata.repository !== input.candidate.repository
      || metadata.candidateId !== task.candidateId || metadata.issueId !== task.issueId) fail();
    const {rows:[latest]} = await tx.query<{id: string}>(`
      SELECT e.id FROM improvement_skill_evaluations e JOIN improvement_evaluation_results r ON r."evaluationId"=e.id
      WHERE e."userId"=$1 AND e."proposalId"=$2 AND e."candidateVersionId"=$3
      ORDER BY e."createdAt" DESC,e.id DESC LIMIT 1`, [auth.ownerId, metadata.proposalId, metadata.versionId]);
    if (!latest) fail();
    const evaluation = await dependencies.passingEvaluation(tx, auth.ownerId, metadata.proposalId, metadata.versionId, latest.id);
    return { registered, metadata, evaluation };
  } catch (error) {
    if (error instanceof ImprovementError) fail();
    throw error;
  }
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
): Promise<SkillPublicationReceipt> {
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

export function createSkillActivation(dependencies: SkillActivationDependencies): ActivateFactorySkill {
  return (tx, input, readOnly) => {
    const environment = input.authorization?.targetEnvironment;
    if (environment !== "preview" && environment !== "production") fail();
    return executeSkillActivation(dependencies, environment, input, tx, readOnly);
  };
}

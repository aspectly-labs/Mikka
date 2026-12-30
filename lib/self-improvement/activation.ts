import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { FactoryError } from "../factory/contract";
import type { FactoryTask } from "../factory/approval-dependencies";
import { skillTarget } from "../factory/approval-contract";
import {
  publicationBindingHash,
  type PublicationInput,
} from "../factory/publication-operation";
import type { SkillReceipt } from "../factory/publication-receipt";
import { digest } from "./contract";
import type { createSkillEvaluations } from "./evaluations";
import { type createSkillRegistry, resolveSkillVersion } from "./registry";

type Registered = Awaited<ReturnType<SkillActivationDependencies["readRegisteredCandidate"]>>;
export type SkillActivationDependencies = {
  readRegisteredCandidate: ReturnType<typeof createSkillRegistry>["readRegisteredCandidate"];
  passingEvaluation: ReturnType<typeof createSkillEvaluations>["passingEvaluation"];
};
function fail(): never {
  throw new FactoryError("factorySkillActivationEvidenceRequired");
}

type ActivationAuth = PublicationInput["authorization"];
type ActivationMode = "inspect" | (() => Promise<void>);

async function verifyActivationEvidence(
  tx: PoolClient,
  dependencies: SkillActivationDependencies,
  input: PublicationInput,
  auth: ActivationAuth,
  task: FactoryTask,
) {
  const registered = await dependencies.readRegisteredCandidate(tx, auth.ownerId, task.id, task.candidateId!);
  const { metadata, artifact } = registered;
  if (metadata.commitSha !== input.candidate.sha || metadata.repository !== input.candidate.repository ||
    metadata.factoryTaskId !== task.id || metadata.candidateId !== task.candidateId ||
    metadata.userId !== auth.ownerId || metadata.issueId !== task.issueId || metadata.versionId !== artifact.versionId) fail();

  // Select the latest assessed evaluation, including failures. Never fall back to an older pass.
  const { rows: [latest] } = await tx.query<{ id: string }>(
    `SELECT e.id FROM improvement_skill_evaluations e JOIN improvement_evaluation_results r ON r."evaluationId"=e.id
    WHERE e."userId"=$1 AND e."proposalId"=$2 AND e."candidateVersionId"=$3
    ORDER BY e."createdAt" DESC,e.id DESC LIMIT 1`,
    [auth.ownerId, metadata.proposalId, metadata.versionId],
  );
  if (!latest) fail();
  const evaluation = await dependencies.passingEvaluation(tx, auth.ownerId, metadata.proposalId, metadata.versionId, latest.id);
  const { scope, semantic } = evaluation.result;
  if (scope.factoryTaskId !== task.id || scope.candidateId !== task.candidateId || scope.issueId !== task.issueId ||
    scope.agentId !== metadata.agentId || scope.repoId !== metadata.repoId || semantic.artifactCandidateSha256 !== artifact.sha256) fail();
  return { registered, metadata, evaluation };
}

async function recordAndVerifyActivation(
  tx: PoolClient,
  input: PublicationInput,
  auth: ActivationAuth,
  registered: Registered,
  metadata: Registered["metadata"],
  mode: ActivationMode,
) {
  if (mode !== "inspect") {
    await mode();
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

/** The approval owner holds this task lock until the receipt and result commit.
 * Inspection of a pre-cutover publication may only observe an existing activation. */
export async function activateSkill(
  tx: PoolClient,
  dependencies: SkillActivationDependencies,
  task: FactoryTask,
  input: PublicationInput,
  mode: ActivationMode,
): Promise<SkillReceipt> {
  const auth = input.authorization;
  const target = skillTarget.safeParse(auth);
  if (!target.success || !auth.binding.candidateId || task.id !== auth.binding.taskId ||
    task.userId !== auth.ownerId || task.issueId !== auth.binding.issueId || task.candidateId !== auth.binding.candidateId ||
    task.attemptId !== auth.binding.attemptId || task.revision !== auth.binding.revision ||
    task.stage !== "publish" || task.status !== "pending") fail();
  const { registered, metadata, evaluation } = await verifyActivationEvidence(tx, dependencies, input, auth, task);
  const observed = await recordAndVerifyActivation(tx, input, auth, registered, metadata, mode);
  const reference = `skill-activation:${input.idempotencyKey}:${metadata.versionId}:sha256:${observed.artifact.sha256}`;
  return {
    reference,
    verifiedTarget: {
      kind: "skill-activation",
      operationId: input.idempotencyKey,
      target: target.data.target,
      environment: target.data.targetEnvironment,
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

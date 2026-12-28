import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import type { PoolClient } from "pg";
import { BASELINE_ARTIFACT } from "./builtin-skill";
import { digest } from "./contract";
import { syntheticModelResult } from "../../tests/support/self-improvement/evaluation-result-fixture";
import { SKILL_PATH } from "./regression";
import { canonicalSkill } from "./source";
import {
  createSkillActivationAdapters,
  readSkillApprovalEvidence,
} from "./activation";
import { assertPublicationTarget } from "../factory/publication-receipt";
import {
  publicationBindingHash,
  type PublicationInput,
} from "../factory/publication-operation";

function fixture(environment = "preview") {
  const userId = "synthetic-owner",
    taskId = randomUUID(),
    candidateId = randomUUID(),
    issueId = randomUUID(),
    agentId = randomUUID(),
    repoId = randomUUID(),
    proposalId = randomUUID(),
    evaluationId = randomUUID();
  const markdown =
    "---\nname: Run report\n---\n\nCandidate report instructions.\n";
  const artifact = {
    ...BASELINE_ARTIFACT,
    versionId: candidateId,
    sha256: createHash("sha256").update(markdown).digest("hex"),
  };
  const metadata = {
    versionId: candidateId,
    userId,
    issueId,
    agentId,
    repoId,
    proposalId,
    factoryTaskId: taskId,
    candidateId,
    repository: "fixture/Mikka",
    commitSha: "a".repeat(40),
    path: SKILL_PATH,
    baselineVersionId: BASELINE_ARTIFACT.versionId,
    createdAt: new Date(),
  };
  const scope = {
    sourceCommit: "c".repeat(40),
    factoryTaskId: taskId,
    candidateId,
    issueId,
    agentId,
    repoId,
  };
  const result = syntheticModelResult({evaluationId,instanceId:randomUUID(),proposalId,candidateVersionId:candidateId,
    scope,instanceDigest:"5".repeat(64),baselineSha256:BASELINE_ARTIFACT.sha256,candidateSha256:artifact.sha256,evidenceDigest:"6".repeat(64)});
  const evaluation = {
    id: evaluationId,
    scope,
    result,
    digest: digest(result),
  };
  const task = {
    id: taskId,
    userId,
    issueId,
    candidateId,
    attemptId: randomUUID(),
    revision: 8,
    stage: "publish",
    status: "pending",
  };
  const lifecycle: Array<Record<string, unknown>> = [];
  let before = 0,
    registered = true,
    passing = true;
  const input: PublicationInput = {
    idempotencyKey: randomUUID(),
    candidate: {
      repository: metadata.repository,
      sha: metadata.commitSha,
      environment: "device:fixture",
      scope: "Skill",
    },
    authorization: {
      approvalId: randomUUID(),
      ownerId: userId,
      humanSessionId: "human",
      expiresAt: "2026-10-28T00:00:00.000Z",
      binding: {
        taskId,
        issueId,
        candidateId,
        attemptId: task.attemptId,
        revision: task.revision,
      },
      eventId: randomUUID(),
      action: "activate_skill",
      target: "mikka-builtin:run-report",
      targetEnvironment: environment,
    },
    beforeCreate: async () => {
      before++;
    },
  };
  const tx = {
    query: async (sql: string, values: unknown[] = []) => {
      if (sql.includes("INSERT INTO improvement_skill_lifecycle") && sql.includes("'activate'")) {
        lifecycle.push({
          id: values[0],
          userId: values[1],
          issueId: values[2],
          repoId: values[3],
          versionId: values[4],
          operation: "activate",
          publicationId: values[5],
          approvalId: values[6],
        });
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("improvement_skill_lifecycle")) {
        if (sql.includes("operation='withdraw'"))
          return {
            rows: lifecycle.filter((row) => row.operation === "withdraw" && row.versionId === values[0]),
          };
        if (sql.includes("ORDER BY")) return { rows: lifecycle.slice(-1) };
        return {
          rows: lifecycle.filter(
            (row) =>
              row.operation === "activate" && row.publicationId === values[0],
          ),
        };
      }
      if (sql.includes("FROM factory_tasks")) return { rows: [task] };
      if (sql.includes("FROM improvement_skill_versions"))
        return { rows: [{ artifact, markdown }] };
      if (sql.includes("FROM improvement_skill_candidates"))
        return { rows: [metadata] };
      if (sql.includes("FROM improvement_skill_evaluations"))
        return { rows: [evaluation] };
      return { rows: [] };
    },
  } as unknown as PoolClient;
  const adapter = createSkillActivationAdapters({
    readRegisteredCandidate: async () => {
      if (!registered) throw Error("source revoked");
      return {
        artifact,
        markdown,
        metadata,
        skill: canonicalSkill(markdown),
      };
    },
    passingEvaluation: async () => {
      if (!passing) throw Error("not passing");
      return { evaluationId, digest: evaluation.digest, result };
    },
  }).find((a) => a.environment === environment)!;
  return {
    input,
    tx,
    adapter,
    task,
    metadata,
    artifact,
    evaluation,
    get before() {
      return before;
    },
    lifecycle,
    set registered(v: boolean) {
      registered = v;
    },
    set passing(v: boolean) {
      passing = v;
    },
  };
}

for (const environment of ["preview", "production"])
  test(`activation reads back the exact digest and refuses replay after withdrawal in ${environment}`, async () => {
    const f = fixture(environment);
    const receipt = await f.adapter.execute(f.input, f.tx);
    assert.equal(f.before, 1);
    assert.equal(f.lifecycle.length, 1);
    assertPublicationTarget(
      receipt,
      f.input.candidate,
      "activate_skill",
      "mikka-builtin:run-report",
      environment,
      f.input.idempotencyKey,
      publicationBindingHash(f.input),
    );
    assert.equal(receipt.verifiedTarget.skill?.sha256, f.artifact.sha256);
    const replay = await f.adapter.reconcile!(f.input, null, f.tx);
    assert.equal(replay.reference, receipt.reference);
    assert.equal(f.lifecycle.length, 1);
    f.lifecycle.push({ ...f.lifecycle[0], id: randomUUID(), operation: "withdraw" });
    await assert.rejects(
      f.adapter.reconcile!(f.input, null, f.tx),
      { code: "factorySkillActivationEvidenceRequired" },
    );
    await assert.rejects(
      f.adapter.execute(f.input, f.tx),
      { code: "factorySkillActivationEvidenceRequired" },
    );
    assert.equal(f.before, 1);
    assert.deepEqual(f.lifecycle.map(row => row.operation), ["activate", "withdraw"]);
  });

test("activation fails before effect for absent transaction, stale binding, revoked source, failing comparison and missing final human fence", async () => {
  const f = fixture();
  await assert.rejects(f.adapter.execute(f.input), /factorySkillActivation/);
  f.input.authorization!.binding.revision++;
  await assert.rejects(
    f.adapter.execute(f.input, f.tx),
    /factorySkillActivation/,
  );
  f.input.authorization!.binding.revision--;
  f.registered = false;
  await assert.rejects(f.adapter.execute(f.input, f.tx), /source revoked/);
  f.registered = true;
  f.passing = false;
  await assert.rejects(f.adapter.execute(f.input, f.tx), /not passing/);
  f.passing = true;
  f.input.beforeCreate = undefined;
  await assert.rejects(
    f.adapter.execute(f.input, f.tx),
    /factorySkillActivation/,
  );
  assert.equal(f.lifecycle.length, 0);
});

test("approval evidence binds canonical bytes and immutable model assessment", async () => {
  const f = fixture();
  const manifest = await readSkillApprovalEvidence(f.tx, f.task as never);
  assert.equal(manifest?.markdown.includes("Candidate report"), true);
  assert.equal(manifest?.evaluation.digest, f.evaluation.digest);
  f.evaluation.result.passed = false;
  await assert.rejects(
    readSkillApprovalEvidence(f.tx, f.task as never),
    /factorySkillActivation/,
  );
});

test("historical CPU pass cannot stand in for a model assessment or rewrite the result ledger", async () => {
  const f=fixture();
  const legacy={passed:true,evaluationId:f.evaluation.id,proposalId:f.metadata.proposalId,candidateVersionId:f.metadata.versionId,scope:f.evaluation.scope};
  f.evaluation.result=legacy as never;f.evaluation.digest=digest(legacy);
  await assert.rejects(readSkillApprovalEvidence(f.tx,f.task as never),/factorySkillActivationEvidenceRequired/);
  assert.equal(f.lifecycle.length,0);
});

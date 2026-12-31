import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { FactoryError } from "./contract";
import { publicationBindingHash } from "./publication-operation";
import { checkedSkillReceipt } from "./publication-receipt";

function fixture(environment: "preview" | "production" = "preview") {
  const candidate = {
    repository: "fixture/Mikka",
    sha: "a".repeat(40),
    environment: "device:fixture",
    scope: "run-report Skill",
  };
  const publicationId = randomUUID();
  const authorization = {
    approvalId: randomUUID(),
    ownerId: "fixture-owner",
    humanSessionId: "fixture-session",
    expiresAt: "2026-10-27T00:00:00.000Z",
    binding: {
      taskId: randomUUID(),
      issueId: randomUUID(),
      candidateId: randomUUID(),
      attemptId: randomUUID(),
      revision: 8,
    },
    eventId: randomUUID(),
    action: "activate_skill" as const,
    target: "mikka-builtin:run-report" as const,
    targetEnvironment: environment,
  };
  const bindingHash = publicationBindingHash({
    idempotencyKey: publicationId,
    candidate,
    authorization,
  });
  const versionId = randomUUID();
  const receipt = {
    reference: `skill-activation:${publicationId}:${versionId}:sha256:${"b".repeat(64)}`,
    verifiedTarget: {
      kind: "skill-activation",
      operationId: publicationId,
      target: authorization.target,
      environment,
      repository: candidate.repository,
      sha: candidate.sha,
      reference: "",
      observedAt: "2026-10-26T20:30:00.000Z",
      skill: {
        version: 1,
        publicationId,
        bindingHash,
        versionId,
        sha256: "b".repeat(64),
        proposalId: randomUUID(),
        evaluationId: randomUUID(),
      },
    },
  };
  receipt.verifiedTarget.reference = receipt.reference;
  const check = () => checkedSkillReceipt(receipt, { idempotencyKey: publicationId, candidate, authorization });
  return { candidate, publicationId, authorization, bindingHash, receipt, check };
}

for (const environment of ["preview", "production"] as const)
  test(`accepts exact candidate-bound Skill publication for ${environment}`, () => {
    fixture(environment).check();
  });

test("Skill publication rejects wrong action, kind, source, operation, target and environment", async () => {
  const mutations: Array<(f: ReturnType<typeof fixture>) => void> = [
    (f) => {
      Object.assign(f.authorization, { action: "deploy_preview" });
    },
    (f) => {
      f.receipt.verifiedTarget.kind = "preview-deployment";
    },
    (f) => {
      Reflect.deleteProperty(f.receipt.verifiedTarget, "skill");
    },
    (f) => {
      f.receipt.verifiedTarget.sha = "c".repeat(40);
    },
    (f) => {
      f.receipt.verifiedTarget.repository = "other/Mikka";
    },
    (f) => {
      f.receipt.verifiedTarget.operationId = randomUUID();
    },
    (f) => {
      f.receipt.verifiedTarget.skill.publicationId = randomUUID();
    },
    (f) => {
      f.receipt.verifiedTarget.skill.bindingHash = "c".repeat(64);
    },
    (f) => {
      f.receipt.verifiedTarget.skill.bindingHash = "malformed";
    },
    (f) => {
      Object.assign(f.authorization, { target: "mikka-builtin:other" });
      Object.assign(f.receipt.verifiedTarget, { target: "mikka-builtin:other" });
    },
    (f) => {
      Object.assign(f.authorization, { targetEnvironment: "local-acceptance" });
      Object.assign(f.receipt.verifiedTarget, { environment: "local-acceptance" });
    },
    (f) => {
      f.receipt.verifiedTarget.reference = "other-reference";
    },
  ];
  for (const mutate of mutations) {
    const f = fixture();
    mutate(f);
    assert.throws(f.check, FactoryError);
  }
});

test("shared assertion validates proof version and strict fields and requires trusted binding", () => {
  for (const mutation of [
    { version: 2 },
    { versionId: "invalid" },
    { versionId: randomUUID() },
    { sha256: "bad" },
    { sha256: "c".repeat(64) },
    { proposalId: "invalid" },
    { evaluationId: "invalid" },
    { extra: "untrusted" },
  ]) {
    const f = fixture();
    Object.assign(f.receipt.verifiedTarget.skill, mutation);
    assert.throws(f.check, FactoryError);
  }
  const f = fixture();
  Object.assign(f.receipt.verifiedTarget, { provider: { name: "vercel" } });
  assert.throws(f.check, FactoryError);
});

test("authorization hash rejects unsupported actions and targets", () => {
  const f = fixture();
  for (const change of [{ action: "deploy_preview" }, { target: "other" }, { targetEnvironment: "other" }]) {
    const authorization = structuredClone(f.authorization);
    Object.assign(authorization, change);
    assert.throws(() => publicationBindingHash({
      idempotencyKey: f.publicationId, candidate: f.candidate, authorization,
    }), { code: "factoryPublicationBindingRequired" });
  }
});

test("authorization hash binds candidate, owner, session, environment and publication", () => {
  const f = fixture();
  for (const change of [
    { idempotencyKey: randomUUID() },
    { authorization: { ...f.authorization, humanSessionId: "another-session" } },
    { authorization: { ...f.authorization, expiresAt: "2026-10-28T00:00:00.000Z" } },
    { candidate: { ...f.candidate, sha: "c".repeat(40) } },
    { candidate: { ...f.candidate, scope: "changed" } },
    { authorization: { ...f.authorization, ownerId: "another-owner" } },
    { authorization: { ...f.authorization, targetEnvironment: "production" as const } },
    {
      authorization: {
        ...f.authorization,
        binding: { ...f.authorization.binding, candidateId: randomUUID() },
      },
    },
  ]) {
    const changedHash = publicationBindingHash({
      idempotencyKey: f.publicationId,
      candidate: f.candidate,
      authorization: f.authorization,
      ...change,
    });
    assert.notEqual(changedHash, f.bindingHash);
    f.receipt.verifiedTarget.skill.bindingHash = changedHash;
    assert.throws(f.check, FactoryError);
  }
});

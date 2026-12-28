import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { FactoryError } from "./contract";
import { publicationBindingHash } from "./publication-operation";
import {
  assertPublicationTarget,
  type PublicationAdapterReceipt,
} from "./publication-receipt";

function fixture(environment = "preview") {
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
    target: "mikka-builtin:run-report",
    targetEnvironment: environment,
  };
  const bindingHash = publicationBindingHash({
    idempotencyKey: publicationId,
    candidate,
    authorization,
  });
  const receipt: PublicationAdapterReceipt = {
    reference: `skill:${randomUUID()}`,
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
        versionId: randomUUID(),
        sha256: "b".repeat(64),
        proposalId: randomUUID(),
        evaluationId: randomUUID(),
      },
    },
  };
  receipt.verifiedTarget.reference = receipt.reference;
  const row = {
    action: authorization.action as string,
    target: authorization.target,
    targetEnvironment: authorization.targetEnvironment,
  };
  const check = () =>
    assertPublicationTarget(
      receipt,
      candidate,
      row.action,
      row.target,
      row.targetEnvironment,
      publicationId,
      bindingHash,
    );
  return {
    candidate,
    publicationId,
    authorization,
    bindingHash,
    receipt,
    row,
    check,
  };
}

for (const environment of ["preview", "production"])
  test(`accepts exact candidate-bound Skill publication for ${environment}`, () => {
    fixture(environment).check();
  });

test("Skill publication rejects wrong action, kind, source, operation, target and environment", async () => {
  const mutations: Array<(f: ReturnType<typeof fixture>) => void> = [
    (f) => {
      f.row.action = "deploy_preview";
    },
    (f) => {
      f.receipt.verifiedTarget.kind = "preview-deployment";
    },
    (f) => {
      f.receipt.verifiedTarget.skill = undefined;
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
      f.receipt.verifiedTarget.skill!.publicationId = randomUUID();
    },
    (f) => {
      f.receipt.verifiedTarget.skill!.bindingHash = "c".repeat(64);
    },
    (f) => {
      f.receipt.verifiedTarget.skill!.bindingHash = "malformed";
    },
    (f) => {
      f.row.target = f.receipt.verifiedTarget.target = "mikka-builtin:other";
    },
    (f) => {
      f.row.targetEnvironment = f.receipt.verifiedTarget.environment =
        "local-acceptance";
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
    { sha256: "bad" },
    { proposalId: "invalid" },
    { evaluationId: "invalid" },
    { extra: "untrusted" },
  ]) {
    const f = fixture();
    Object.assign(f.receipt.verifiedTarget.skill!, mutation);
    assert.throws(f.check, FactoryError);
  }
  const f = fixture();
  assert.throws(
    () =>
      assertPublicationTarget(
        f.receipt,
        f.candidate,
        "activate_skill",
        f.row.target,
        "preview",
        f.publicationId,
      ),
    FactoryError,
  );
  assert.throws(
    () =>
      assertPublicationTarget(
        f.receipt,
        f.candidate,
        "activate_skill",
        f.row.target,
        "preview",
        undefined,
        f.bindingHash,
      ),
    FactoryError,
  );
});

test("a deployment receipt cannot activate a Skill or carry a Skill proof", () => {
  const f = fixture();
  const receipt = f.receipt;
  receipt.reference = receipt.verifiedTarget.reference =
    "https://fixed.example.com";
  receipt.verifiedTarget.kind = "preview-deployment";
  receipt.verifiedTarget.target = "preview-target";
  receipt.verifiedTarget.skill = undefined;
  const check = (action: string) =>
    assertPublicationTarget(
      receipt,
      f.candidate,
      action,
      "preview-target",
      "preview",
      f.publicationId,
      f.bindingHash,
    );
  check("deploy_preview");
  assert.throws(() => check("activate_skill"), FactoryError);
  assert.throws(() => check("deploy_production"), FactoryError);
  assert.throws(() => check("merge"), FactoryError);
  receipt.verifiedTarget.skill = fixture().receipt.verifiedTarget.skill;
  assert.throws(() => check("deploy_preview"), FactoryError);
});

test("authorization hash binds candidate, action, target, environment and publication", () => {
  const f = fixture();
  for (const change of [
    { idempotencyKey: randomUUID() },
    { candidate: { ...f.candidate, sha: "c".repeat(40) } },
    { candidate: { ...f.candidate, scope: "changed" } },
    {
      authorization: { ...f.authorization, action: "deploy_preview" as const },
    },
    { authorization: { ...f.authorization, target: "other" } },
    { authorization: { ...f.authorization, targetEnvironment: "production" } },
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
    f.receipt.verifiedTarget.skill!.bindingHash = changedHash;
    assert.throws(f.check, FactoryError);
  }
});

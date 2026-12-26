import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  bindingSchema,
  factoryBinding,
  revisionBindingSchema,
  routeSchema,
  routeStage,
  nextStage,
  nextStageForOutcome,
  factoryFlowVersion,
  factoryOutcome,
  factoryOutcomeAllowsGitHubWrite,
  FACTORY_OUTCOMES,
  FactoryError,
  changeSchema,
  type FactoryOutcome,
} from "./contract";
import { factoryScopeAllows } from "./scope";
import { handleFactory } from "./http";
import type { FactoryStore } from "./http";
import { createFactoryHumanStore } from "./human-store";

test("Factory projects only the five binding fields, including an absent candidate", () => {
  for (const candidateId of [null, randomUUID()]) {
    const task = { id: randomUUID(), issueId: randomUUID(), attemptId: randomUUID(), revision: 4, candidateId, scopeVersion: 3 };
    const { id: taskId, issueId, attemptId, revision } = task;
    assert.deepEqual(factoryBinding(task), { taskId, issueId, attemptId, revision, candidateId });
  }
});

test("mutation requests need only the owned task id and revision", () => {
  const binding = { taskId: randomUUID(), revision: 1 };
  assert.deepEqual(revisionBindingSchema.parse(binding), binding);
  assert.deepEqual(revisionBindingSchema.parse({ ...binding, issueId: randomUUID(), attemptId: randomUUID(), candidateId: randomUUID() }), binding);
  for (const input of [{ ...binding, revision: 0 }, { ...binding, revision: 1.5 }, { ...binding, taskId: 'invalid' }])
    assert.equal(revisionBindingSchema.safeParse(input).success, false);
});

test("clear authorization routes directly; only missing items clarify, spec is optional", () => {
  const base = routeSchema.parse({
    issueId: randomUUID(),
    eventId: randomUUID(),
    sourceEventId: randomUUID(),
    rationale: "Requested task",
  });
  assert.equal(routeStage(base), "execute");
  assert.equal(routeStage({ ...base, needsSpec: true }), "spec");
  assert.equal(
    routeStage({
      ...base,
      missingInformation: ["Target repository?"],
      needsSpec: true,
    }),
    "clarify",
  );
  assert.equal(
    routeStage({ ...base, missingPermissions: ["Target write grant"] }),
    "clarify",
  );
});
test("Factory authority follows its immutable task workspace across provider policy changes", () => {
  const task = { userId: "member", workspaceId: "shared", scopeVersion: 1 };
  const issue = { userId: "owner", workspaceId: "shared", ownershipState: "bound", scope: "workspace", scopeVersion: 1 };
  assert.equal(factoryScopeAllows(task, issue), true);
  assert.equal(factoryScopeAllows(task, { ...issue, scope: "personal", scopeVersion: 2 }), true);
  assert.equal(factoryScopeAllows(task, { ...issue, scopeVersion: 3 }), true);
  assert.equal(factoryScopeAllows({ ...task, scopeVersion: null }, issue), true);
  assert.equal(factoryScopeAllows(task, { ...issue, workspaceId: "other" }), false);
  assert.equal(factoryScopeAllows(task, { ...issue, ownershipState: "pending" }), false);
  assert.equal(factoryScopeAllows({ userId: "member" }, issue), false);
  assert.equal(factoryScopeAllows(task, undefined), false);
});
test("Factory owners cannot bypass missing or mismatched tenant bindings", () => {
  for (const scope of ["personal", "workspace"]) {
    const issue = { userId: "owner", workspaceId: "shared", ownershipState: "bound", scope, scopeVersion: 3 };
    for (const scopeVersion of [1, null, undefined]) {
      assert.equal(factoryScopeAllows({ userId: "owner", scopeVersion }, issue), false);
      assert.equal(factoryScopeAllows({ userId: "owner", workspaceId: "other", scopeVersion }, issue), false);
      assert.equal(factoryScopeAllows({ userId: "owner", workspaceId: "shared", scopeVersion }, issue), true);
      assert.equal(factoryScopeAllows({ userId: "member", scopeVersion }, issue), false);
    }
  }
});
test("Factory scope generation is captured by the host, never accepted from route or binding input", () => {
  assert.equal(routeSchema.safeParse({ issueId: randomUUID(), eventId: randomUUID(), sourceEventId: randomUUID(), rationale: "Requested task", scopeVersion: 3 }).success, false);
  assert.equal(bindingSchema.safeParse({ taskId: randomUUID(), issueId: randomUUID(), attemptId: randomUUID(), revision: 1, candidateId: null, scopeVersion: 3 }).success, false);
});
const noDatabase = new Proxy(
  {},
  {
    get() {
      throw new Error("must reject before store");
    },
  },
) as FactoryStore;
const req = {
  userId: "owner",
  method: "POST",
  taskId: randomUUID(),
  origin: "https://preview.invalid",
  url: "https://preview.invalid/api/factory/tasks/id",
  body: {},
};
test('same-candidate recheck is an explicit Owner operation and never a runtime stage-change instruction', async () => {
  let rechecks = 0, retries = 0, started = 0;
  const result = { task: { id: req.taskId, stage: 'review', status: 'running' } };
  const store = { recheckCandidate: async () => { rechecks++; return { result, start: async () => { started++; } }; },
    apply: async () => { retries++; } } as unknown as FactoryStore;
  const human = createFactoryHumanStore({ query: async () => ({ rows: [{ botId: null }] }) } as never, () => store);
  const response = await handleFactory(human, { ...req, body: { binding: { taskId: req.taskId, revision: 12 }, eventId: randomUUID(), action: 'recheck', reason: 'Inspect all criteria again' } });
  assert.equal(response.status, 200); assert.deepEqual(response.body, result);
  assert.deepEqual({ rechecks, retries, started }, { rechecks: 1, retries: 0, started: 1 });
  assert.equal(changeSchema.safeParse({ action: 'recheck', reason: 'Inspect all criteria again' }).success, false);
});
test("Owner Retry consumes an admitted completed run before ordinary execution retry", async () => {
  let retried = 0, recovered = 0, started = 0;
  const result = { task: { id: req.taskId, stage: "review", status: "running" } };
  const store = { retryCheckStart: async () => null, apply: async () => { retried++; return {}; }, retryCompletion: async () => {
    recovered++; return { result, start: async () => { started++; } };
  } } as unknown as FactoryStore;
  const pool = { query: async () => ({ rows: [{ botId: null }] }) };
  const human = createFactoryHumanStore(pool as never, () => store);
  const response = await handleFactory(human, { ...req, body: {
    binding: { taskId: req.taskId, revision: 16 }, eventId: randomUUID(), action: "retry", reason: "Retry",
  } });
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, result);
  assert.deepEqual({ recovered, retried, started }, { recovered: 1, retried: 0, started: 1 });
});
test("an unavailable completion recovery cannot fall through to ordinary Retry", async () => {
  let retries = 0;
  const store = { retryCheckStart: async () => null, apply: async () => { retries++; }, retryCompletion: async () => { throw new FactoryError('factoryCompletionRecoveryUnavailable'); } } as unknown as FactoryStore;
  const human = createFactoryHumanStore({ query: async () => ({ rows: [{ botId: null }] }) } as never, () => store);
  const response = await handleFactory(human, { ...req, body: {
    binding: { taskId: req.taskId, revision: 16 }, eventId: randomUUID(), action: 'retry', reason: 'Retry',
  } });
  assert.equal(response.status, 409);
  assert.equal(retries, 0);
});
test("ordinary failed-run Retry keeps its existing store path", async () => {
  let retries = 0;
  const store = { retryCheckStart: async () => null, apply: async () => { retries++; return { normalRetry: true }; }, retryCompletion: async () => null } as unknown as FactoryStore;
  const human = createFactoryHumanStore({ query: async () => ({ rows: [{ botId: null }] }) } as never, () => store);
  const response = await handleFactory(human, { ...req, body: {
    binding: { taskId: req.taskId, revision: 16 }, eventId: randomUUID(), action: 'retry', reason: 'Retry',
  } });
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { normalRetry: true });
  assert.equal(retries, 1);
});
test("API rejects missing session, invalid ids, cross origin, missing origin and unsupported methods before DB", async () => {
  assert.equal(
    (await handleFactory(noDatabase, { ...req, userId: null })).status,
    401,
  );
  assert.equal(
    (await handleFactory(noDatabase, { ...req, taskId: "invalid" })).status,
    404,
  );
  for (const origin of [
    null,
    "null",
    "malformed",
    "https://evil.invalid",
    "http://preview.invalid",
    "https://preview.invalid:444",
  ]) {
    assert.equal(
      (await handleFactory(noDatabase, { ...req, origin })).status,
      403,
    );
  }
  assert.equal(
    (await handleFactory(noDatabase, { ...req, method: "DELETE" })).status,
    405,
  );
  assert.equal((await handleFactory(noDatabase, req)).status, 422);
  assert.equal(
    (
      await handleFactory(noDatabase, {
        ...req,
        body: { action: "finish", status: "passed" },
      })
    ).status,
    422,
  );
});


test("the host flow version keeps old Verify history while new tasks hand off after one review", () => {
  assert.equal(factoryFlowVersion({}), 1);
  assert.equal(factoryFlowVersion({ route: { flowVersion: 2 } }), 2);
  assert.equal(nextStage('review'), 'verify');
  assert.equal(nextStage('verify'), 'approval');
  assert.equal(nextStage('review', 2), 'approval');
  assert.equal(nextStage('execute', 2, false), 'review');
  assert.equal(nextStage('execute', 2, true), 'approval');
  const input = { issueId: randomUUID(), eventId: randomUUID(), sourceEventId: randomUUID(), rationale: 'Task requested' };
  for (const flowVersion of [1, 2, 3]) assert.equal(routeSchema.safeParse({ ...input, flowVersion }).success, false);
});

test("Warp Factory unified outcomes: answer short-circuits execute -> terminal completion and fails closed on GitHub writes", () => {
  assert.deepEqual([...FACTORY_OUTCOMES], ["answer", "pull_request", "deliverable", "detect"]);
  assert.equal(factoryOutcome({}), "detect");
  assert.equal(factoryOutcome({ route: { outcome: "answer" } }), "answer");
  assert.equal(factoryOutcome({ route: { outcome: "pull_request" } }), "pull_request");
  assert.equal(factoryOutcome({ route: { outcome: "deliverable" } }), "deliverable");
  assert.equal(factoryOutcome({ route: { outcome: "unknown_outcome" } }), "detect");

  // Answer short-circuits clarify -> execute and execute -> undefined (no forced spec, review, or approval).
  assert.equal(nextStageForOutcome("clarify", { flowVersion: 2, outcome: "answer" }), "execute");
  assert.equal(nextStageForOutcome("spec", { flowVersion: 2, outcome: "answer" }), "execute");
  assert.equal(nextStageForOutcome("execute", { flowVersion: 1, outcome: "answer" }), undefined);
  assert.equal(nextStageForOutcome("execute", { flowVersion: 2, outcome: "answer", reviewed: false }), undefined);
  assert.equal(nextStageForOutcome("execute", { flowVersion: 2, outcome: "answer", reviewed: true }), undefined);
  for (const postExecute of ["review", "verify", "approval", "publish", "monitor"] as const) {
    assert.equal(nextStageForOutcome(postExecute, { flowVersion: 2, outcome: "answer" }), undefined);
  }

  // Pull request and detect preserve review -> approval -> publish progression.
  for (const outcome of ["pull_request", "detect", "deliverable"] as const) {
    assert.equal(nextStageForOutcome("execute", { flowVersion: 2, outcome, reviewed: false }), "review");
    assert.equal(nextStageForOutcome("execute", { flowVersion: 2, outcome, reviewed: true }), "approval");
    assert.equal(nextStageForOutcome("review", { flowVersion: 2, outcome }), "approval");
    assert.equal(nextStageForOutcome("approval", { flowVersion: 2, outcome }), "publish");
  }

  // GitHub write permission fails closed on answer, deliverable, and unknown runtime values.
  assert.equal(factoryOutcomeAllowsGitHubWrite("answer"), false);
  assert.equal(factoryOutcomeAllowsGitHubWrite("deliverable"), false);
  assert.equal(factoryOutcomeAllowsGitHubWrite("pull_request"), true);
  assert.equal(factoryOutcomeAllowsGitHubWrite("detect"), true);
  assert.equal(factoryOutcomeAllowsGitHubWrite("forged" as FactoryOutcome), false);

  // routeSchema accepts validated optional outcome and rejects unknown outcomes; routeStage skips spec for answer.
  const baseRoute = { issueId: randomUUID(), eventId: randomUUID(), sourceEventId: randomUUID(), rationale: 'Quick answer' };
  const parsedAnswer = routeSchema.parse({ ...baseRoute, outcome: "answer", needsSpec: true });
  assert.equal(parsedAnswer.outcome, "answer");
  assert.equal(routeStage(parsedAnswer), "execute");
  assert.equal(routeStage({ ...parsedAnswer, missingInformation: ["Need context"] }), "clarify");
  assert.equal(routeSchema.safeParse({ ...baseRoute, outcome: "forged" }).success, false);
});

test("completeFactoryExecution completes repo-less/SHA-less answer runs without candidates or review advance, and still blocks repo-less PR runs", async () => {
  const { completeFactoryExecution } = await import("./completed-execution");
  const tx = { query: async () => ({ rows: [] }) } as unknown as import("pg").PoolClient;
  const makeTask = (stage: "execute" | "spec", outcome: FactoryOutcome) => ({
    id: randomUUID(),
    userId: "owner-1",
    botId: null,
    issueId: randomUUID(),
    workspaceId: randomUUID(),
    scopeVersion: 1,
    sourceEventId: randomUUID(),
    route: { flowVersion: 2, outcome },
    stage: stage as "clarify" | "spec" | "execute" | "review" | "approval",
    status: "running" as "pending" | "running" | "passed" | "blocked",
    revision: 1,
    attemptId: randomUUID(),
    candidateId: null,
    reason: "test",
  });
  const makeStore = (initialTask: ReturnType<typeof makeTask>) => {
    const actions: Array<{ action: string; status?: string; stage?: string }> = [];
    let current = { ...initialTask };
    const store = {
      apply: async (_userId: string, _binding: unknown, _eventId: string, change: Record<string, unknown>) => {
        actions.push({
          action: String(change.action),
          ...(typeof change.status === "string" ? { status: change.status } : {}),
          ...(typeof change.stage === "string" ? { stage: change.stage } : {}),
        });
        current = {
          ...current,
          revision: current.revision + 1,
          ...(change.action === "finish" ? { status: change.status as typeof current.status } : {}),
          ...(change.action === "advance" ? { stage: change.stage as typeof current.stage, status: "pending" as const } : {}),
        };
        return { task: current, replayed: false, eventId: randomUUID() };
      },
    };
    return { store, actions };
  };

  // 1. Answer execute run with NO remoteUrl, NO repoPath, NO git SHA -> passes directly with ZERO candidate & ZERO advance!
  const answerTask = makeTask("execute", "answer");
  const answerHarness = makeStore(answerTask);
  const completedAnswer = await completeFactoryExecution(tx, answerHarness.store as never, answerTask as never, {
    id: randomUUID(),
    sessionId: "sess-answer-1",
    report: { summary: "The answer is 42." },
    deviceId: null,
    remoteUrl: null,
    repoPath: null,
    finishedAt: new Date("2026-12-25T07:00:00Z"),
  });
  assert.equal(completedAnswer.stage, "execute");
  assert.equal(completedAnswer.status, "passed");
  assert.equal(completedAnswer.candidateId, null);
  assert.deepEqual(answerHarness.actions, [{ action: "finish", status: "passed" }]);

  // 2. Answer run missing sessionId or report -> blocks fail-closed.
  const incompleteTask = makeTask("execute", "answer");
  const incompleteHarness = makeStore(incompleteTask);
  const blockedAnswer = await completeFactoryExecution(tx, incompleteHarness.store as never, incompleteTask as never, {
    id: randomUUID(),
    sessionId: null,
    report: null,
  });
  assert.equal(blockedAnswer.status, "blocked");
  assert.deepEqual(incompleteHarness.actions, [{ action: "finish", status: "blocked" }]);

  // 3. Answer task at v2 spec short-circuits directly to execute instead of pausing on spec_review.
  const specAnswerTask = makeTask("spec", "answer");
  const specHarness = makeStore(specAnswerTask);
  const advancedAnswer = await completeFactoryExecution(tx, specHarness.store as never, specAnswerTask as never, {
    id: randomUUID(),
    sessionId: "sess-spec-1",
    report: { summary: "Ready to answer" },
    finishedAt: new Date("2026-12-25T07:00:00Z"),
  });
  assert.equal(advancedAnswer.stage, "execute");
  assert.deepEqual(specHarness.actions, [
    { action: "finish", status: "passed" },
    { action: "advance", stage: "execute" },
  ]);

  // 4. pull_request execute run without repository / 40-char SHA still blocks fail-closed.
  const prTask = makeTask("execute", "pull_request");
  const prHarness = makeStore(prTask);
  const blockedPr = await completeFactoryExecution(tx, prHarness.store as never, prTask as never, {
    id: randomUUID(),
    sessionId: "sess-pr-1",
    report: { summary: "No commit" },
    deviceId: "dev-1",
    remoteUrl: null,
    repoPath: null,
  });
  assert.equal(blockedPr.status, "blocked");
  assert.deepEqual(prHarness.actions, [{ action: "finish", status: "blocked" }]);
});

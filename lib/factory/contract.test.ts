import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  bindingSchema,
  factoryBinding,
  revisionBindingSchema,
  routeSchema,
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

test("default routing requires no extra inputs and an explicit plan request", () => {
  const route = routeSchema.parse({
    issueId: randomUUID(), eventId: randomUUID(), sourceEventId: randomUUID(), rationale: "Requested task",
  });
  assert.deepEqual(route.missingInformation, []);
  assert.deepEqual(route.missingPermissions, []);
  assert.equal(route.needsSpec, false);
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
test('the retired recheck action is rejected before any owner write', async () => {
  const body = { binding: { taskId: req.taskId, revision: 12 }, eventId: randomUUID(), action: 'recheck', reason: 'Inspect every criterion again' };
  assert.deepEqual(await handleFactory({} as FactoryStore, { ...req, body }), { status: 422, body: { error: 'factoryInvalid' } });
  assert.equal(changeSchema.safeParse({ action: body.action, reason: body.reason }).success, false);
});
for (const outcome of ['recovered', 'unavailable', 'ordinary'] as const) {
  test(`Owner Retry uses the persisted Bot once and forwards the ${outcome} result`, async () => {
    const botId = randomUUID();
    const body = { binding: { taskId: req.taskId, revision: 16 }, eventId: randomUUID(), action: 'retry', reason: 'Retry' };
    const result = outcome === 'recovered' ? { task: { id: req.taskId, stage: 'review', status: 'running' } } : { normalRetry: true };
    let retries = 0, started = 0;
    const pool = { query: async () => ({ rows: [{ botId }] }) };
    const human = createFactoryHumanStore(pool as never, selected => ({
      retry: async (...[userId, binding, eventId, reason]: Parameters<FactoryStore['retry']>) => {
        assert.deepEqual([selected, userId, binding, eventId, reason], [botId, req.userId, body.binding, body.eventId, body.reason]);
        retries++;
        if (outcome === 'unavailable') throw new FactoryError('factoryCompletionRecoveryUnavailable');
        if (outcome === 'recovered') return { result, start: async () => { started++; } };
        return { result };
      },
      apply: async () => assert.fail('owner retry cannot fall through to a second transition'),
    } as unknown as FactoryStore));
    const response = await handleFactory(human, { ...req, body });
    assert.deepEqual(response, outcome === 'unavailable'
      ? { status: 409, body: { error: 'factoryCompletionRecoveryUnavailable' } }
      : { status: 200, body: result });
    assert.equal(retries, 1);
    assert.equal(started, outcome === 'recovered' ? 1 : 0);
  });
}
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


test("a caller cannot select another workflow or an undeclared stage", () => {
  const input = { issueId: randomUUID(), eventId: randomUUID(), sourceEventId: randomUUID(), rationale: 'Task requested' };
  assert.equal(routeSchema.safeParse({ ...input, blueprintId: 'other' }).success, false);
  assert.equal(changeSchema.safeParse({ action: 'advance', stage: 'verify', reason: 'Bypass review' }).success, false);
});

test("Warp Factory unified outcomes: answer short-circuits execute -> terminal completion and fails closed on GitHub writes", () => {
  assert.deepEqual([...FACTORY_OUTCOMES], ["answer", "pull_request", "deliverable", "detect"]);
  assert.equal(factoryOutcome({}), "detect");
  assert.equal(factoryOutcome({ route: { outcome: "answer" } }), "answer");
  assert.equal(factoryOutcome({ route: { outcome: "pull_request" } }), "pull_request");
  assert.equal(factoryOutcome({ route: { outcome: "deliverable" } }), "deliverable");
  assert.equal(factoryOutcome({ route: { outcome: "unknown_outcome" } }), "detect");

  // GitHub write permission fails closed on answer, deliverable, and unknown runtime values.
  assert.equal(factoryOutcomeAllowsGitHubWrite("answer"), false);
  assert.equal(factoryOutcomeAllowsGitHubWrite("deliverable"), false);
  assert.equal(factoryOutcomeAllowsGitHubWrite("pull_request"), true);
  assert.equal(factoryOutcomeAllowsGitHubWrite("detect"), true);
  assert.equal(factoryOutcomeAllowsGitHubWrite("forged" as FactoryOutcome), false);

  // routeSchema accepts validated optional outcome and rejects unknown outcomes.
  const baseRoute = { issueId: randomUUID(), eventId: randomUUID(), sourceEventId: randomUUID(), rationale: 'Quick answer' };
  const parsedAnswer = routeSchema.parse({ ...baseRoute, outcome: "answer", needsSpec: true });
  assert.equal(parsedAnswer.outcome, "answer");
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
    route: { outcome },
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

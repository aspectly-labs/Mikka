import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { mock } from "node:test";
import { FactoryError } from "./contract";

test("registered Factory POSTs route masked text and dispatch on the authorized Bot after releasing the read client", async t => {
  const origin = "https://app.example", user = { id: "owner" }, botId = randomUUID(), runId = randomUUID();
  const binding = { taskId: randomUUID(), issueId: randomUUID(), attemptId: randomUUID(), revision: 1, candidateId: null };
  const task = {
    id: binding.taskId, issueId: binding.issueId, attemptId: binding.attemptId, revision: 1,
    candidateId: null, stage: "execute", status: "pending",
  };
  const running = { ...task, revision: 2, status: "running" };
  const bound = { ...binding, revision: 2 };
  const input = { binding, agentId: randomUUID(), deviceRepoId: randomUUID() };
  let leased = false, replayed = false;
  const tx = { query: async () => ({ rows: [] }), release: () => { leased = false; } };
  const mocks = [
    // GET-only imports share this route module. The PG suites cover workspace admission.
    mock.module("@/lib/factory/workspace-reader", { namedExports: { factoryWorkspaceReader: assert.fail } }),
    mock.module("@/lib/issue-access", { namedExports: { issueForUser: assert.fail } }),
    mock.module("@/lib/api-auth", { namedExports: {
      getApiSession: async () => ({ user, session: { id: "session" } }),
    } }),
    mock.module("@/lib/factory/workspace-http", { namedExports: {
      factoryHumanMembershipResponse: assert.fail,
      factoryHumanWorkspaceResponse: (actor: unknown, work: () => Promise<Response>) => {
        assert.equal(actor, user);
        return work();
      },
    } }),
    mock.module("@/lib/db", { namedExports: { pool: { connect: async () => { leased = true; return tx; } } } }),
    mock.module("@/lib/factory/server", { namedExports: {
      factoryHumanStore: {
        readTask: async (client: unknown, owner: string, id: string) => {
          assert.equal(client, tx);
          assert.equal(owner, user.id);
          if (id !== task.id) throw new FactoryError("factoryNotFound");
          return { botId };
        },
      },
    } }),
    mock.module("@/lib/factory/runtime", { namedExports: {
      factoryLifecycleEnabled: () => true,
      factoryRuntimeForBot: (bot: string | null) => ({
        store: { route: async (owner: string, body: Record<string, unknown>) => {
          assert.equal(bot, null);
          assert.equal(owner, user.id);
          assert.equal(body.issueId, binding.issueId);
          assert.doesNotMatch(JSON.stringify(body), /ghp_fixtureFixture1234/);
          assert.match(String(body.rationale), /REDACTED/);
          return { task, attempts: [] };
        } },
        dispatch: async (owner: string, body: unknown) => {
          assert.equal(leased, false);
          assert.equal(bot, botId);
          assert.equal(owner, user.id);
          assert.deepEqual(body, input);
          return { task: running, binding: bound, runId, replayed, attempts: [] };
        },
      }),
    } }),
  ];
  t.after(() => { for (const entry of mocks) entry.restore(); });
  const route = await import("@/app/api/factory/tasks/route/route");
  const dispatch = await import("@/app/api/factory/tasks/route");
  const request = (suffix: string, body: unknown) => new Request(origin + "/api/factory/tasks" + suffix, {
    method: "POST", headers: { origin }, body: JSON.stringify(body),
  });
  const rationale = "use ghp_fixtureFixture1234";
  const routed = await route.POST(request("/route", {
    issueId: binding.issueId, sourceEventId: randomUUID(), eventId: randomUUID(), rationale,
  }));
  assert.equal(routed.status, 200);
  assert.deepEqual(await routed.json(), { taskId: task.id, stage: task.stage, status: task.status, binding, task });
  assert.equal((await dispatch.POST(request("", { ...input, extra: 1 }))).status, 422);
  const foreign = await dispatch.POST(request("", { ...input, binding: { ...binding, taskId: randomUUID() } }));
  assert.equal(foreign.status, 404);
  assert.equal(leased, false);
  for (replayed of [false, true]) {
    const result = await dispatch.POST(request("", input));
    assert.equal(result.status, replayed ? 200 : 201);
    assert.equal(result.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(await result.json(), {
      taskId: task.id, runId, stage: task.stage, status: "running", replayed, binding: bound, task: running,
    });
  }
});

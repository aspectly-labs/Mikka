import assert from "node:assert/strict";
import test from "node:test";
import { handleFactoryQuestionList } from "./ask-user";

const base = { id: "q1", taskId: "t1", originRunId: "r1", status: "open", question: "Pick one", options: ["A"], reference: { questionId: "q1" } };

async function pending(...rows: Awaited<ReturnType<Parameters<typeof handleFactoryQuestionList>[0]["pending"]>>) {
  const { body } = await handleFactoryQuestionList({ pending: async () => rows, list: async () => assert.fail() },
    { actor: { userId: "u" }, authorization: null, method: "GET", url: "https://x.test/" });
  assert.ok("questions" in body);
  return body.questions;
}

test("headers are short chips for every question kind; options carry an empty description and value = label", async () => {
  const kinds = ["context", "decision", "external", "somethingverylong"];
  const rows = await pending(...kinds.map(kind => ({ ...base, kind })), { ...base, kind: "decision", options: null });
  assert.deepEqual(rows.map(q => q.header), ["Context", "Decision", "External", "somethingver", "Decision"]);
  assert.deepEqual(rows.slice(0, 4).map(q => q.type), kinds);
  assert.deepEqual(rows[4].options, []);
  assert.deepEqual(rows[1].options, [{ label: "A", description: "", value: "A" }]);
  assert.equal(rows[1].multiSelect, false);
});

test("only pending statuses are listed and runId is passed to the SQL filter", async () => {
  const rows = [
    { ...base, id: "a", kind: "decision", status: "resolved" },
    { ...base, id: "b", kind: "decision", status: "blocked", continuationRunId: "r2" },
    { ...base, id: "c", kind: "decision", status: "waiting_user" },
  ];
  const runs: unknown[] = [];
  const service = { pending: async (_u: string, runId?: string) => { runs.push(runId); return runId ? [] : rows; }, list: async () => rows } as never;
  const get = async (q: string) => ((await handleFactoryQuestionList(service, { actor: { userId: "u" }, authorization: null, method: "GET", url: `https://x.test/api/factory/questions${q}` })).body as { questions: { questionId: string }[] }).questions.map((x) => x.questionId);
  assert.deepEqual(await get(""), ["b", "c"]);
  assert.deepEqual(await get("?runId=00000000-0000-4000-8000-00000000000A"), []);
  assert.deepEqual(runs, [undefined, "00000000-0000-4000-8000-00000000000a"]);
  assert.equal((await handleFactoryQuestionList(service, { actor: { userId: "u" }, authorization: "Bearer x", method: "GET", url: "https://x.test/" })).status, 401);
  assert.equal((await handleFactoryQuestionList(service, { actor: { userId: "u" }, authorization: null, method: "POST", url: "https://x.test/" })).status, 405);
});

test("Bot selection reaches the authorized pending reader and is confirmed only on scoped success", async () => {
  const botId = "00000000-0000-4000-8000-00000000000a";
  const seen: unknown[][] = [];
  const service = { pending: async (...args: [string, string?, ("bot" | "user")?, string?]) => {
    seen.push(args);
    return [];
  }, list: async () => [] };
  const get = (query: string) => handleFactoryQuestionList(service, { actor: { userId: "u" }, authorization: null, method: "GET", url: `https://x.test/api/factory/questions${query}` });
  assert.deepEqual(await get(`?botId=${botId.toUpperCase()}`), { status: 200, body: { questions: [], botId } });
  assert.deepEqual(seen, [["u", undefined, "user", botId]]);
  for (const query of ["?botId=", "?botId=default", `?botId=${botId}&taskId=${botId}`, `?botId=${botId}&runId=${botId}`]) {
    assert.deepEqual(await get(query), { status: 422, body: { error: "factoryInvalid" } });
  }
  assert.equal(seen.length, 1, "a rejected selector cannot fall back to a workspace-wide read");
  assert.deepEqual(await get(""), { status: 200, body: { questions: [] } });
});

test("Bot pending selection reaches SQL before the cap and requires an admitted workspace", async () => {
  const { actingContext } = await import("../../activity-actor");
  const { createFactoryQuestions } = await import("./store");
  const workspaceId = "00000000-0000-4000-8000-00000000000a";
  const botId = "00000000-0000-4000-8000-00000000000b";
  const calls: { sql: string; values: unknown[] }[] = [];
  const pool = { query: async (sql: string, values: unknown[]) => { calls.push({ sql, values }); return { rows: [] }; } };
  const questions = createFactoryQuestions(pool as never, async () => false, {} as never, async () => { throw new Error("read-only fixture"); });
  await assert.rejects(questions.pending("owner", undefined, "user", botId), { code: "factoryNotFound" });
  await assert.rejects(actingContext.run({ userId: "other", tokenWorkspaceId: workspaceId }, () => questions.pending("owner", undefined, "user", botId)), { code: "factoryNotFound" });
  assert.equal(calls.length, 0);
  await actingContext.run({ userId: "owner", tokenWorkspaceId: workspaceId }, () => questions.pending("owner", undefined, "user", botId));
  assert.equal(calls.length, 1);
  const [{ sql, values }] = calls;
  assert.match(sql, /b\.id=\$5::uuid[\s\S]*ORDER BY[\s\S]*LIMIT 50/);
  assert.match(sql, /b\."ownerId"=t\."userId" AND b\."workspaceId"=t\."workspaceId"/);
  assert.deepEqual(values, ["owner", null, workspaceId, ["open", "waiting_user", "resuming", "blocked"], botId]);
});

test("POST answer accepts an optional option value but submits only the readable text", async () => {
  const { handleFactoryQuestion } = await import("./http");
  const seen: unknown[] = [];
  const service = { answer: async (_actor: unknown, body: unknown) => { seen.push(body); return { ok: true }; } } as never;
  const questionId = "00000000-0000-4000-8000-000000000001";
  const u = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
  const reference = { questionId, questionRevision: 1, originRunId: u(3), originSessionId: "s", binding: { taskId: u(4), issueId: u(5), attemptId: u(6), revision: 1, candidateId: null } };
  const body = { reference, answerId: "00000000-0000-4000-8000-000000000002", text: "REST" };
  const post = (b: unknown) => handleFactoryQuestion(service, { actor: { userId: "u", sessionId: "s" }, authorization: null, method: "POST", questionId, origin: "https://x.test", url: "https://x.test/api/factory/questions/" + questionId, body: b });
  assert.equal((await post({ ...body, value: "REST" })).status, 200);
  assert.equal((await post(body)).status, 200);
  assert.equal((await post({ ...body, extra: 1 })).status, 422);
  assert.equal(seen.length, 2);
  assert.ok(seen.every((b) => !Object.hasOwn(b as object, "value") && (b as { text: string }).text === "REST"));
});

test("a confirmed human answer survives a collection reload, exposing only its masked text", async () => {
  const answer = { source: "human", userId: "private-actor", input: { answerId: "ack", text: "Keep ENV_TOKEN=sample-value", internal: "unpublished" } };
  const row = { ...base, kind: "decision", status: "resuming", answerId: "ack", continuationRunId: "resume", answerSource: "human", answer };
  const rows = await pending(row, { ...row, answerId: "different" }, { ...row, continuationRunId: null },
    { ...row, answerSource: "orchestrator" }, { ...row, answer: { ...answer, source: "human_event" } }, { ...row, answer: null });
  assert.equal(rows[0].recordedAnswer, "Keep ENV_TOKEN=[REDACTED]");
  assert.equal(rows.length, 6);
  for (const other of rows.slice(1)) assert.equal(other.recordedAnswer, undefined);
  assert.doesNotMatch(JSON.stringify(rows), /private-actor|unpublished|sample-value/);
});

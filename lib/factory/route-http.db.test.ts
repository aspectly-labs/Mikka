// BE-10b: POST /api/factory/tasks/route handler over the real store on a disposable *_e2e PG.
import { seedFixtureWorkspace } from '../../tests/helpers/task-workspace';
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { Pool, type PoolClient } from "pg";
import { orderMigrations } from "../../scripts/migration-order.mjs";
import { createFactoryStore, type FactorySnapshot } from "./store";
import { factoryCheckIndependent } from "./check-independence";
import { handleFactoryRoute } from "./route-http";
import { persistFactoryHandoff } from "./handoff";
import type { FactoryBinding, FactoryBindingInput, FactoryChange } from "./contract";
import { isE2eTarget, E2E_DB_RULE } from "../../tests/helpers/e2e-target.mjs";
import { createTestDatabase, dropTestDatabase } from "../../tests/support/drop-test-database";

const url = process.env.E2E_DATABASE_URL;
if (url) assert.ok(isE2eTarget(url), E2E_DB_RULE);
else if (process.env.REQUIRE_DB === "1") assert.fail("REQUIRE_DB=1 needs E2E_DATABASE_URL");

type LegacyReceipt = {
  eventId: string;
  eventIdType: "uuid";
  request: { binding: FactoryBindingInput; change: Extract<FactoryChange, { action: "resolve" }> };
  result: FactorySnapshot;
};

async function assertCapturedLegacyReplay(pool: Pool, store: ReturnType<typeof createFactoryStore>) {
  // Synthetic rows actually produced by the old Store blob 850a3fe882f747a2db543f451d14cfecaa38c3ae
  // (#4066); both operations accepted the same canonical answer before the
  // upgrade. Preserve request and result JSON, not a simulated old writer.
  const { identity, workspace, epoch, taskId, attemptId, x: answer, before } = JSON.parse(
    await readFile(new URL("./fixtures/legacy-clarification-receipts.json", import.meta.url), "utf8"),
  ) as { identity: { owner: string; issue: string }; workspace: string; epoch: string;
    taskId: string; attemptId: string; x: string; before: [LegacyReceipt, LegacyReceipt] };
  const { owner, issue } = identity;
  const [first, last] = before;
  assert.equal(before.length, 2);
  assert.notEqual(first.eventId, last.eventId);
  for (const receipt of before) {
    assert.equal(receipt.request.change.sourceEventId, answer);
    assert.equal(receipt.result.task.attemptId, attemptId);
    assert.deepEqual(Object.keys(receipt.result.attempts[0].output).sort(), ["sourceEventId", "unresolved"]);
  }

  const author = (tx: Pick<Pool, "query">, id: string, text: string) => tx.query(
    `INSERT INTO coordinator_events(id,"userId","issueId",kind,"dedupeKey",payload)
     VALUES($1::uuid,$2,$3,'user_message',$1::text,$4)`, [id, owner, issue, { text }],
  );
  const tx = await pool.connect();
  try {
    await tx.query("BEGIN");
    await tx.query(`INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt")
      VALUES($1,'Legacy fixture',$2,true,now(),now())`, [owner, `${owner}@example.invalid`]);
    await seedFixtureWorkspace(tx, owner, "personal", workspace);
    await tx.query(`INSERT INTO issues(id,"userId","workspaceId","ownershipState",title,content,status,priority)
      VALUES($1,$2,$3,'bound','Legacy fixture','{"type":"doc","content":[]}','todo','normal')`, [issue, owner, workspace]);
    await author(tx, epoch, "Confirm date, audience and format for the brief.");
    await author(tx, answer, "Use Tuesday.");
    await tx.query(`INSERT INTO factory_tasks (id,"userId","issueId","workspaceId","sourceEventId",route,stage,status,
      revision,"attemptId","candidateId",reason,"botId","scopeVersion","createdAt","updatedAt")
      SELECT id,"userId","issueId","workspaceId","sourceEventId",route,stage,status,revision,"attemptId","candidateId",
        reason,"botId","scopeVersion","createdAt","updatedAt" FROM jsonb_populate_record(NULL::factory_tasks,$1::jsonb)`,
      [last.result.task]);
    await tx.query(`INSERT INTO factory_attempts(id,"taskId",stage,ordinal,position,status,reason,output,evidence,"createdAt")
      SELECT id,"taskId",stage,ordinal,position,status,reason,output,evidence,"createdAt"
      FROM jsonb_populate_record(NULL::factory_attempts,$1::jsonb)`, [last.result.attempts[0]]);
    await tx.query(`INSERT INTO factory_events ("taskId","eventId",request,result)
      SELECT $1,"eventId",request,result FROM jsonb_to_recordset($2::jsonb)
      AS legacy("eventId" uuid,request jsonb,result jsonb)`, [taskId, JSON.stringify(before)]);
    await tx.query("COMMIT");
  } catch (error) {
    await tx.query("ROLLBACK");
    throw error;
  } finally {
    tx.release();
  }

  const readReceipts = async () => (await pool.query<LegacyReceipt>(`SELECT "eventId",pg_typeof("eventId")::text AS "eventIdType",request,result
    FROM factory_events WHERE "taskId"=$1 ORDER BY (result#>>'{task,revision}')::int,"eventId"`, [taskId])).rows;
  const replayOld = async () => {
    for (const receipt of before)
      assert.deepEqual(await store.apply(owner, receipt.request.binding, receipt.eventId, receipt.request.change), receipt.result);
  };
  assert.deepEqual(await readReceipts(), before);
  await replayOld();
  const binding = { taskId, revision: last.result.task.revision };
  await assert.rejects(store.apply(owner, first.request.binding, first.eventId,
    { ...first.request.change, rationale: "Changed body." }), { code: "factoryReplayMismatch" });
  await assert.rejects(store.apply(owner, binding, first.eventId, first.request.change), { code: "factoryReplayMismatch" });
  await assert.rejects(store.apply(owner, binding, randomUUID(), first.request.change), { code: "factorySourceMismatch" });
  assert.deepEqual(await readReceipts(), before);

  const fresh = randomUUID();
  await author(pool, fresh, "The design team is the audience.");
  const nextEvent = "00000000-0000-4000-8000-00000000000C";
  const resumed = await store.apply(owner, binding, nextEvent,
    { ...last.request.change, sourceEventId: fresh, rationale: "Audience supplied.", missingInformation: ["Format?"] });
  const prefix = [{ eventId: first.eventId, sourceEventId: answer }, { eventId: nextEvent.toLowerCase(), sourceEventId: fresh }];
  assert.equal(resumed.task.attemptId, attemptId);
  assert.deepEqual(resumed.attempts[0].output.clarificationTurns, prefix);
  const finishSource = randomUUID(), finishEvent = randomUUID();
  await author(pool, finishSource, "Use exactly one Markdown page.");
  const finished = await store.apply(owner, { taskId, revision: resumed.task.revision }, finishEvent,
    { ...last.request.change, sourceEventId: finishSource, rationale: "Format supplied.", missingInformation: [] });
  assert.equal(finished.attempts[0].output.requestEpoch, epoch);
  assert.deepEqual(finished.attempts[0].output.clarificationTurns, [...prefix, { eventId: finishEvent, sourceEventId: finishSource }]);
  await replayOld();
  const rows = await readReceipts();
  assert.deepEqual(rows.slice(0, 2), before);
  assert.deepEqual(rows.slice(2).map(row => row.eventId), [nextEvent.toLowerCase(), finishEvent]);
}

test("POST /api/factory/tasks/route routes once, replays, masks and is owner-only", { skip: !url, timeout: 180000 }, async (t) => {
  const admin = new Pool({ connectionString: url, max: 1 });
  const database = `fac_route_${randomUUID().replaceAll("-", "")}_e2e`;
  await createTestDatabase(admin, database, 'template0');
  const target = new URL(url!);
  target.pathname = `/${database}`;
  const pool = new Pool({ connectionString: target.toString(), max: 8 });
  try {
    const dir = new URL("../../drizzle/", import.meta.url);
    for (const f of orderMigrations((await readdir(dir)).filter((f) => f.endsWith(".sql"))))
      await pool.query(await readFile(new URL(f, dir), "utf8"));
    for (const id of ["owner", "intruder"])
      await pool.query(`INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES ($1,'Fixture',$2,true,now(),now())`, [id, `${id}@example.invalid`]);
    const authorize = async (user: string, issue: string, tx: PoolClient) =>
      (await tx.query('SELECT id FROM issues WHERE id=$1 AND "userId"=$2', [issue, user])).rowCount === 1;
    const store = createFactoryStore(pool, authorize, null, { independent: factoryCheckIndependent });
    const route = async () => (userId: string, input: unknown) => store.route(userId, input);
    const issueId = randomUUID(), sourceEventId = randomUUID(), intruderEvent = randomUUID();
    await pool.query(`INSERT INTO issues(id,"userId",title,content,status,priority,"workspaceId","ownershipState") VALUES ($1,'owner','Fixture','{"type":"doc","content":[]}','todo','normal',$2,'bound')`, [issueId, await seedFixtureWorkspace(pool, 'owner')]);
    for (const [id, user] of [[sourceEventId, "owner"], [intruderEvent, "intruder"]])
      await pool.query(`INSERT INTO coordinator_events (id,"userId",kind,"dedupeKey",payload) VALUES ($1,$2,'user_message',$3,'{"text":"synthetic"}')`, [id, user, `fixture-${id}`]);
    const req = (userId: string, body: unknown) => ({ userId, origin: "https://app.example", url: "https://app.example/api/factory/tasks/route", body, enabled: true });
    const token = "ghp_fixtureFixture1234";
    const body = { issueId, eventId: randomUUID(), sourceEventId, rationale: `Task requested, token=${token}`, missingInformation: [], missingPermissions: [], needsSpec: false };

    assert.deepEqual(await handleFactoryRoute(route, req("intruder", { ...body, sourceEventId: intruderEvent })), { status: 404, body: { error: "factoryNotFound" } });
    assert.deepEqual(await handleFactoryRoute(route, req("owner", { ...body, extra: 1 })), { status: 422, body: { error: "factoryInvalid" } });
    assert.deepEqual(await handleFactoryRoute(route, req("owner", { ...body, sourceEventId: intruderEvent })), { status: 409, body: { error: "factorySourceMismatch" } });

    const created = await handleFactoryRoute(route, req("owner", body));
    assert.equal(created.status, 200);
    const c = created.body as { taskId: string; stage: string; status: string; binding: { taskId: string; issueId: string; revision: number; candidateId: null } };
    assert.deepEqual([c.stage, c.status, c.binding.taskId, c.binding.issueId, c.binding.revision, c.binding.candidateId], ["execute", "pending", c.taskId, issueId, 1, null]);

    const again = await handleFactoryRoute(route, req("owner", body));
    assert.deepEqual(again, created, "same eventId + body replays the stored snapshot");
    assert.deepEqual(await handleFactoryRoute(route, req("owner", { ...body, rationale: "other" })), { status: 409, body: { error: "factoryReplayMismatch" } });
    assert.deepEqual(await handleFactoryRoute(route, req("owner", { ...body, eventId: randomUUID() })), { status: 409, body: { error: "factoryRouteExists" } });
    assert.equal((await pool.query('SELECT 1 FROM factory_tasks WHERE "issueId"=$1', [issueId])).rowCount, 1);

    const stored = await pool.query(`SELECT t.route::text || t.reason || coalesce(string_agg(e.request::text || e.result::text, ''), '') AS text FROM factory_tasks t LEFT JOIN factory_events e ON e."taskId"=t.id WHERE t.id=$1 GROUP BY t.id`, [c.taskId]);
    assert.ok(!stored.rows[0].text.includes(token), "route, reason and receipts hold only the masked rationale");
    assert.match(stored.rows[0].text, /REDACTED/);

    const authorMessage = async (text: string, id = randomUUID()) => {
      await pool.query('INSERT INTO coordinator_events (id,"userId","issueId",kind,"dedupeKey",payload) VALUES ($1,$2,$3,$4,$5,$6)',
        [id, "owner", issueId, "user_message", "fixture-" + id, JSON.stringify({ text })]);
      return id;
    };
    const originalRequest = await authorMessage("Prepare the report after asking for its date and audience.");
    const clarification = await handleFactoryRoute(route, req("owner", {
      issueId, sourceEventId: originalRequest, eventId: randomUUID(), rationale: "Two details are missing.",
      missingInformation: ["Date?", "Audience?"],
    }));
    assert.equal(clarification.status, 200);
    const initial = clarification.body as { stage: string; status: string; binding: FactoryBinding };
    assert.deepEqual([initial.stage, initial.status], ["clarify", "waiting"]);
    const firstAnswer = await authorMessage("Use Tuesday.", "00000000-0000-4000-8000-00000000000a");
    // Coordinator's apply contract accepts the caller's valid UUID spelling.
    const firstEvent = "00000000-0000-4000-8000-00000000000B";
    const firstPersistedEvent = firstEvent.toLowerCase();
    const firstRequest = { action: "resolve" as const, sourceEventId: firstAnswer, rationale: "Date supplied, audience still missing.",
      missingInformation: ["Audience?"], missingPermissions: [], needsSpec: false };
    const partial = await store.apply("owner", initial.binding, firstEvent, firstRequest);
    assert.deepEqual([partial.task.attemptId, partial.task.status, partial.attempts.length], [initial.binding.attemptId, "waiting", 1]);
    assert.equal(partial.attempts[0].output.sourceEventId, firstAnswer);
    const firstTurn = { eventId: firstPersistedEvent, sourceEventId: firstAnswer };
    assert.deepEqual(partial.attempts[0].output.clarificationTurns, [firstTurn]);
    // Synthetic defensive control for noncanonical historical JSON; the
    // deployed legacy store already normalized parsed source IDs.
    const olderBinding = { taskId: partial.task.id, revision: partial.task.revision };
    const olderEvent = randomUUID();
    const olderRequest = { ...firstRequest, sourceEventId: firstAnswer.toUpperCase() };
    const olderOutput = { sourceEventId: olderRequest.sourceEventId, unresolved: olderRequest };
    const olderSnapshot = { ...partial, task: { ...partial.task, revision: partial.task.revision + 1 },
      attempts: [{ ...partial.attempts[0], output: olderOutput }] };
    await pool.query('INSERT INTO factory_events ("taskId","eventId",request,result) VALUES ($1,$2,$3,$4)',
      [partial.task.id, olderEvent, { binding: olderBinding, change: olderRequest }, olderSnapshot]);
    await pool.query('UPDATE factory_tasks SET revision=$2 WHERE id=$1', [partial.task.id, olderSnapshot.task.revision]);
    await pool.query('UPDATE factory_attempts SET output=$2 WHERE id=$1', [initial.binding.attemptId, olderOutput]);
    const freshBinding = { taskId: partial.task.id, revision: olderSnapshot.task.revision };
    await assert.rejects(store.apply("owner", freshBinding, randomUUID(), olderRequest), { code: "factorySourceMismatch" });

    const finalAnswer = await authorMessage("Summarize it for the design team.");
    const finalRequest = { action: "resolve" as const, sourceEventId: finalAnswer, rationale: "Audience supplied.",
      missingInformation: [], missingPermissions: [], needsSpec: false };
    const finalEvent = randomUUID();
    const next = await store.apply("owner", freshBinding, finalEvent, finalRequest);
    assert.deepEqual(next.attempts.map(a => [a.stage, a.status, a.ordinal, a.position]), [
      ["clarify", "passed", 1, 1], ["execute", "pending", 1, 2],
    ]);
    assert.equal(next.attempts[0].output.sourceEventId, finalAnswer);
    assert.ok(!("unresolved" in next.attempts[0].output), "the final response does not retain stale unanswered items");
    assert.deepEqual(await store.apply("owner", initial.binding, firstEvent, firstRequest), partial);
    assert.deepEqual(await store.apply("owner", initial.binding, firstPersistedEvent, firstRequest), partial);
    assert.deepEqual(await store.apply("owner", freshBinding, finalEvent, finalRequest), next);
    const turns = [firstTurn, { eventId: finalEvent, sourceEventId: finalAnswer }];
    assert.deepEqual(next.attempts[0].output.clarificationTurns, turns, "finishing does not change the earlier turn's action ID");
    const { rows: [persisted] } = await pool.query('SELECT output FROM factory_attempts WHERE id=$1', [initial.binding.attemptId]);
    assert.deepEqual(persisted.output.clarificationTurns, turns, "both same-attempt answer origins survive and are not duplicated by replay");
    assert.deepEqual(persisted.output.resolution, finalRequest, "the latest-resolution compatibility field is unchanged");
    const { rows: receipts } = await pool.query(`SELECT "eventId",request->'change' AS change FROM factory_events
      WHERE "taskId"=$1 AND request->'change'->>'action'='resolve'`, [next.task.id]);
    assert.deepEqual(new Map(receipts.map(row => [row.eventId, row.change])),
      new Map([[firstPersistedEvent, firstRequest], [olderEvent, olderRequest], [finalEvent, finalRequest]]));
    assert.equal(receipts.length, 3, "deduplication never rewrites or deletes legacy receipts");
    const handoff = await persistFactoryHandoff(pool, next.task);
    assert.deepEqual([
      partial.attempts[0].output.requestEpoch,
      next.attempts[0].output.requestEpoch,
      next.attempts[1].output.requestEpoch,
      handoff.completed.find(a => a.attemptId === initial.binding.attemptId)?.requestEpoch,
    ], [originalRequest, originalRequest, originalRequest, originalRequest]);

    await assertCapturedLegacyReplay(pool, store);
    t.diagnostic("canonical old-writer receipt replay, upgrade continuation and immutable prefix passed");
  } finally {
    await dropTestDatabase(admin, database, pool);
    await admin.end();
  }
});

test("POST /api/factory/tasks/route under concurrency creates one task per source and replays consistently", { skip: !url, timeout: 180000 }, async () => {
  const admin = new Pool({ connectionString: url, max: 1 });
  const database = `fac_route_cc_${randomUUID().replaceAll("-", "")}_e2e`;
  await createTestDatabase(admin, database, 'template0');
  const target = new URL(url!);
  target.pathname = `/${database}`;
  const N = 8;
  const pool = new Pool({ connectionString: target.toString(), max: N + 2 });
  try {
    const dir = new URL("../../drizzle/", import.meta.url);
    for (const f of orderMigrations((await readdir(dir)).filter((f) => f.endsWith(".sql"))))
      await pool.query(await readFile(new URL(f, dir), "utf8"));
    await pool.query(`INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES ('owner','Fixture','owner@example.invalid',true,now(),now())`);
    const authorize = async (user: string, issue: string, tx: PoolClient) =>
      (await tx.query('SELECT id FROM issues WHERE id=$1 AND "userId"=$2', [issue, user])).rowCount === 1;
    const store = createFactoryStore(pool, authorize, null, { independent: factoryCheckIndependent });
    const route = async () => (userId: string, input: unknown) => store.route(userId, input);
    const req = (body: unknown) => ({ userId: "owner", origin: "https://app.example", url: "https://app.example/api/factory/tasks/route", body, enabled: true });
    const fixture = async () => {
      const issueId = randomUUID(), sourceEventId = randomUUID();
      await pool.query(`INSERT INTO issues(id,"userId",title,content,status,priority,"workspaceId","ownershipState") VALUES ($1,'owner','Fixture','{"type":"doc","content":[]}','todo','normal',$2,'bound')`, [issueId, await seedFixtureWorkspace(pool, 'owner')]);
      await pool.query(`INSERT INTO coordinator_events (id,"userId",kind,"dedupeKey",payload) VALUES ($1,'owner','user_message',$2,'{"text":"synthetic"}')`, [sourceEventId, `fixture-${sourceEventId}`]);
      return { issueId, eventId: randomUUID(), sourceEventId, rationale: "Task requested", missingInformation: [], missingPermissions: [], needsSpec: false };
    };
    const tasks = async (issueId: string) => (await pool.query('SELECT id FROM factory_tasks WHERE "issueId"=$1', [issueId])).rows.map((r) => r.id as string);

    // N identical requests at once: every one answers 200 with the same snapshot, one task exists.
    const same = await fixture();
    const identical = await Promise.all(Array.from({ length: N }, () => handleFactoryRoute(route, req(same))));
    for (const r of identical) assert.deepEqual(r, identical[0], "identical concurrent requests return one consistent snapshot");
    assert.equal(identical[0].status, 200);
    assert.deepEqual(await tasks(same.issueId), [(identical[0].body as { taskId: string }).taskId]);
    assert.deepEqual(await handleFactoryRoute(route, req(same)), identical[0], "a later replay matches the concurrent winner");

    // N different eventIds for one source at once: exactly one 200, the rest factoryRouteExists.
    const base = await fixture();
    const different = await Promise.all(Array.from({ length: N }, () => handleFactoryRoute(route, req({ ...base, eventId: randomUUID() }))));
    const winners = different.filter((r) => r.status === 200);
    assert.equal(winners.length, 1, "one route wins");
    for (const r of different.filter((r) => r.status !== 200)) assert.deepEqual(r, { status: 409, body: { error: "factoryRouteExists" } });
    assert.deepEqual(await tasks(base.issueId), [(winners[0].body as { taskId: string }).taskId]);
  } finally {
    await dropTestDatabase(admin, database, pool);
    await admin.end();
  }
});

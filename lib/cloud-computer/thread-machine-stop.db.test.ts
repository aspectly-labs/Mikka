import { gatewayCatalog } from '../../tests/support/gateway-catalog'
import { seedFixtureWorkspace } from '../../tests/helpers/task-workspace'
import { templateModelsFixture } from '../../tests/support/template-models'
import { seedBoundBot, seedIssue, seedWorkRun } from '../../tests/support/workspace-admin-db'
// #467 follow-up: ensureThreadMachine never starts a machine for a queued run whose stop was
// requested. Check 1 runs under the first run lock before any provider call; check 2 re-takes
// the run lock after the sandbox is created and before the worker is started.
// Real migrations, real run-control stop, fake provider; disposable *_e2e PG on loopback.
import assert from "node:assert/strict";
import test from "node:test";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { Pool } from "pg";
import { orderMigrations } from "../../scripts/migration-order.mjs";
import { createTestDatabase, dropTestDatabase } from "../../tests/support/drop-test-database";

const url = process.env.E2E_DATABASE_URL;
if (url) {
  const u = new URL(url);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(u.hostname), "loopback only");
  assert.match(u.pathname, /^\/[a-z0-9_]+_e2e$/, "database name must end in _e2e");
} else if (process.env.REQUIRE_DB === "1") assert.fail("REQUIRE_DB=1 needs E2E_DATABASE_URL");

test("a stop-requested queued run ends instead of provisioning, at both check points", { skip: !url, timeout: 180000 }, async (t) => {
  gatewayCatalog(t)
  const templates = templateModelsFixture(["gpt-5", "key-model-a"]);
  t.after(() => templates.restore());
  const admin = new Pool({ connectionString: url, max: 1 });
  const database = `thr_stop_${randomUUID().replaceAll("-", "")}_e2e`;
  await createTestDatabase(admin, database, 'template0');
  const target = new URL(url!);
  target.pathname = `/${database}`;
  const saved = {
    m: process.env.MIKKA_DATABASE_URL,
    d: process.env.DATABASE_URL,
    secrets: process.env.WORKSPACE_SECRETS_KEY,
    byos: process.env.MIKKA_BYOS_ENABLED,
    e2b: process.env.E2B_API_KEY,
    tasks: process.env.MIKKA_CLOUD_COMPUTER_TASKS,
  };
  const pool = new Pool({ connectionString: target.toString(), max: 4 });
  let appPool: { end: () => Promise<void> } | null = null;
  let membershipPool: { end: () => Promise<void> } | null = null;
  try {
    const dir = new URL("../../drizzle/", import.meta.url);
    for (const f of orderMigrations((await readdir(dir)).filter((f) => f.endsWith(".sql"))))
      await pool.query(await readFile(new URL(f, dir), "utf8"));
    process.env.MIKKA_DATABASE_URL = process.env.DATABASE_URL = target.toString();
    process.env.WORKSPACE_SECRETS_KEY = randomBytes(32).toString("hex");
    process.env.MIKKA_BYOS_ENABLED = "1";
    process.env.E2B_API_KEY = "synthetic-thread-stop-e2b-key";
    process.env.MIKKA_CLOUD_COMPUTER_TASKS = "1";
    const db = await import("../db");
    appPool = db.pool;
    membershipPool = (await import("../workspace-db")).workspacePool;
    const { acknowledgeQueuedThreadStop, ensureThreadMachine, threadMachineAction, threadMachineProvider } = await import("./thread-machines");
    const { stopOwnedRun } = await import("../run-control");
    // The normal API path still runs the real host acknowledgement. Only the
    // provider credential/HTTP boundary is synthetic; no real key is read.
    if ("prepareKill" in threadMachineProvider) {
      const runtime = threadMachineProvider as typeof threadMachineProvider & { prepareKill: (ownerId: string) => Promise<(sandboxId: string) => Promise<void>> };
      t.mock.method(runtime, "prepareKill", async (ownerId: string) => async (sandboxId: string) => { await threadMachineProvider.kill(sandboxId, ownerId); });
    }

    const owner = "owner", workspaceId = randomUUID(), botId = randomUUID(), botDevice = randomUUID(), agentId = randomUUID(), repoId = randomUUID();
    await pool.query(`INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES ($1,'Fixture','thr-stop@example.invalid',true,now(),now())`, [owner]);
    await seedFixtureWorkspace(pool, owner, 'team', workspaceId);
    await pool.query(`INSERT INTO devices (id,"ownerId",name,kind) VALUES ($1,$2,'bot','cloud')`, [botDevice, owner]);
    await pool.query(`INSERT INTO agents (id,"userId",harness,name,"deviceId") VALUES ($1,$2,'codex','Fixture',$3)`, [agentId, owner, botDevice]);
    await pool.query(`INSERT INTO device_repos (id,"deviceId","userId","repoPath") VALUES ($1,$2,$3,'/fixture/repo')`, [repoId, botDevice, owner]);
    await seedBoundBot(pool, workspaceId, owner, { id: botId, name: "Fixture Bot" });
    const { environmentId } = (await pool.query<{ environmentId: string }>('SELECT "environmentId" FROM bots WHERE id=$1', [botId])).rows[0];
    await pool.query(`INSERT INTO cloud_machines ("workspaceId","ownerId","sandboxId","operationId","runtimeReady",state,"deviceId") VALUES ($1,$2,'sandbox-bot',$3,true,'running',$4)`, [workspaceId, owner, randomUUID(), botDevice]);
    const actor = { userId: owner, workspaceId } as Parameters<typeof ensureThreadMachine>[1];
    await pool.query(`INSERT INTO mikka_workspace_entitlements ("workspaceId",plan,source) VALUES ($1,'pro','cloud')`, [workspaceId]);
    const { addApiKey } = await import("../model-api-keys");
    const modelList = (async () => Response.json({ data: [{ id: "key-model-a" }] })) as unknown as typeof fetch;
    const apiKey = await addApiKey(pool, owner, { provider: "anthropic", apiKey: `sk-ant-${randomBytes(16).toString("hex")}` }, { env: process.env, fetch: modelList });
    const { seedWorkerAssignments } = await import("../../tests/support/worker-routing");
    await seedWorkerAssignments(pool, { ownerId: owner, workspaceId }, {
      place: "cloud", harness: "claude_code", model: "key-model-a", source: { kind: "api_key", keyId: apiKey.id },
    });
    const queueTask = async () => {
      const { recordPersonalSubmission } = await import("../coordinator-submission");
      const { resolveAgentProfileDispatch } = await import("../factory/agent-profile");
      const { ensureBotCloudRuntime } = await import("../computer/auto-runtime");
      const { queueFactoryCloudRun } = await import("../factory/queue-cloud");
      const { workerModelDispatchFromTarget } = await import("../agent-kit/worker");
      const issueId = await seedIssue(pool, owner, workspaceId);
      const body = "Inspect the computer.";
      const { eventId } = await recordPersonalSubmission(db.db, owner, body, { botId, submissionId: randomUUID() });
      const { target, agentProfile, selectionMode } = await resolveAgentProfileDispatch(pool,
        { ownerId: owner, workspaceId, botId }, { issueId, stage: "execute", location: "cloud", cloudPurpose: "desktop" });
      assert.equal(target.kind, "cloud");
      assert.equal(target.harness, "claude_code");
      assert.deepEqual(target.entry.source, { kind: "api_key", keyId: apiKey.id });
      const runtime = await ensureBotCloudRuntime(pool, actor, botId, target);
      assert.ok(runtime);
      const { runId } = await queueFactoryCloudRun(pool, actor, {
        botId, issueId, agentId: runtime.agentId, deviceRepoId: runtime.repoId, sourceEventId: eventId,
        title: "Task", body, model: target.model, apiKeyId: apiKey.id, agentProfile, idempotencyKey: randomUUID(),
        modelDispatch: workerModelDispatchFromTarget(target, { mode: selectionMode ?? "picked", location: "cloud" }),
      });
      return runId;
    };
    const queueStandaloneRun = async () => {
      const { withFactoryTransaction } = await import("../factory/transaction");
      const { withProjectResourceLease } = await import("../project-resources/store");
      const { createThread } = await import("../threads/store");
      const { enqueueThreadWorker } = await import("../threads/standalone");
      const { admitForemanTurn, authorizeForemanDelegation, settleForemanTurn } = await import("../factory/foreman");
      const { drizzle } = await import("drizzle-orm/node-postgres");
      return withProjectResourceLease(owner, workspaceId, () => withFactoryTransaction(pool, async client => {
        const { id: threadId } = await createThread(drizzle(client), { workspaceId, ownerId: owner, botId, environmentId });
        const scope = { ownerId: owner, workspaceId, threadId, botId };
        const { attemptId } = await admitForemanTurn(client, scope, randomUUID());
        await authorizeForemanDelegation(client, scope, attemptId, { needsSpec: false, outcome: "deliverable" });
        await settleForemanTurn(client, scope, attemptId, "execution");
        const input = { userId: owner, workspaceId, threadId, botId, environmentId, machine: { kind: "cloud" as const }, message: "Inspect" };
        const runId = await enqueueThreadWorker(client, input, `standalone:${randomUUID()}`,
          createHash("sha256").update(JSON.stringify(input)).digest("hex"), attemptId);
        return { runId, threadId };
      }));
    };
    const queuedRun = async (binding?: { issueId: string; threadId?: string } | null) => {
      const issueId = binding === undefined ? randomUUID() : binding?.issueId ?? null;
      if (binding === undefined) await pool.query(`INSERT INTO issues (id,"userId","workspaceId",title,content,status,priority)
        VALUES ($1,$2,$3,'Stop lifecycle fixture','{"type":"doc","content":[]}'::jsonb,'todo','normal')`, [issueId, owner, workspaceId]);
      const runId = await seedWorkRun(pool, { userId: owner, workspaceId, issueId, agentId, botId, deviceId: botDevice,
        deviceRepoId: repoId, status: "queued", prompt: "Fixture", threadId: binding?.threadId });
      await pool.query(`INSERT INTO computer_run_bindings ("runId","botId","workspaceId","ownerId") VALUES ($1,$2,$3,$4)`, [runId, botId, workspaceId, owner]);
      return runId;
    };
    const fake = (onCreate: () => Promise<void> = async () => {}) => {
      const calls: string[] = [];
      const provider: typeof threadMachineProvider = {
        connect: async (id) => { calls.push(`connect:${id}`); return { sandboxId: id } as never; },
        create: async (template, op) => {
          assert.equal(template, templates.templates.desktop.templateId);
          calls.push("create");
          await onCreate();
          return { sandboxId: `sandbox-${op}`, commands: {
            run: async () => { throw new Error("Synthetic workspace initialization failure"); },
          } } as never;
        },
        kill: async (id) => { calls.push(`kill:${id}`); },
      };
      return { calls, provider };
    };
    const state = async (runId: string) => ({
      run: (await pool.query('SELECT status,"stopRequestedAt" IS NOT NULL AS stop,"finishedAt" IS NOT NULL AS finished FROM agent_runs WHERE id=$1', [runId])).rows[0],
      machine: (await pool.query('SELECT state,"sandboxId","workerLeaseId","deviceId","repoId","issueId" FROM thread_machines WHERE "runId"=$1', [runId])).rows[0],
      tokens: (await pool.query('SELECT count(*)::int AS n FROM device_tokens t JOIN thread_machines m ON m."deviceId"=t."boundDeviceId" WHERE m."runId"=$1', [runId])).rows[0].n,
    });

    const retainedUnclaimedRun = async (source?: string | null) => {
      const binding = source ? (await pool.query('SELECT "issueId",thread_id AS "threadId" FROM agent_runs WHERE id=$1', [source])).rows[0] : source;
      const runId = await queuedRun(binding);
      const deviceId = randomUUID(), machineRepoId = randomUUID();
      await pool.query(`INSERT INTO devices (id,"ownerId",name,kind) VALUES ($1,$2,'unclaimed task','cloud')`, [deviceId, owner]);
      await pool.query(`INSERT INTO device_repos (id,"deviceId","userId","repoPath") VALUES ($1,$2,$3,'/fixture/task')`, [machineRepoId, deviceId, owner]);
      const run = (await pool.query(`UPDATE agent_runs SET "deviceId"=$2,"deviceRepoId"=$3 WHERE id=$1 RETURNING "issueId"`, [runId, deviceId, machineRepoId])).rows[0];
      await pool.query(`INSERT INTO thread_machines ("runId","workspaceId","ownerId","botId","sandboxId","snapshotId","operationId",state,"deviceId","repoId","issueId")
        VALUES ($1,$2,$3,$4,$5,'snapshot-fixture',$6,'error',$7,$8,$9)`, [runId, workspaceId, owner, botId, `sandbox-stop-${runId}`, randomUUID(), deviceId, machineRepoId, run.issueId]);
      return runId;
    };
    const legacyMachineForBoundRun = async () => {
      const runId = await retainedUnclaimedRun();
      // 20261101193000 adds this nullable column without backfilling earlier
      // machines, even when their existing Run already belongs to a Task.
      await pool.query('UPDATE thread_machines SET "issueId"=NULL WHERE "runId"=$1', [runId]);
      return runId;
    };

    await t.test("normal Owner Stop acknowledges an unclaimed bound run even when startup never created a lifecycle", async (t) => {
      const runId = await retainedUnclaimedRun();
      const kills: string[] = [];
      t.mock.method(threadMachineProvider, "kill", async (sandboxId: string, userId: string) => {
        assert.equal(userId, owner); kills.push(sandboxId);
      });
      const { requestRunStop } = await import("../agent-runs");
      assert.deepEqual(await requestRunStop(owner, runId), { stoppedRunIds: [runId] });
      const current = await state(runId);
      assert.deepEqual(current.run, { status: "stopped", stop: true, finished: true });
      assert.equal(current.machine.state, "ended");
      assert.deepEqual(kills, [`sandbox-stop-${runId}`]);
    });

    await t.test("normal Owner Stop still cleans a historical Run without Task execution authority", async (t) => {
      const runId = await retainedUnclaimedRun(null);
      const original = (await pool.query('SELECT "workspaceId","issueId","agentDefinition" FROM agent_runs WHERE id=$1', [runId])).rows[0];
      assert.equal(original.workspaceId, workspaceId);
      assert.equal(original.issueId, null);
      assert.equal((await pool.query('SELECT "issueId" FROM thread_machines WHERE "runId"=$1', [runId])).rows[0].issueId, null);
      const kills: string[] = [];
      t.mock.method(threadMachineProvider, "kill", async (sandboxId: string, userId: string) => {
        assert.equal(userId, owner); kills.push(sandboxId);
      });
      const { requestRunStop } = await import("../agent-runs");
      assert.deepEqual(await requestRunStop(owner, runId), { stoppedRunIds: [runId] });
      assert.deepEqual((await state(runId)).run, { status: "stopped", stop: true, finished: true });
      assert.equal((await state(runId)).machine.state, "ended");
      assert.deepEqual(kills, [`sandbox-stop-${runId}`]);
      assert.deepEqual((await pool.query('SELECT "workspaceId","issueId","agentDefinition" FROM agent_runs WHERE id=$1', [runId])).rows[0], original,
        'cleanup neither assigns a Task nor manufactures execution authority for the old Run');
    });

    await t.test("normal Owner Stop cleans a verified legacy machine with no Task key for an already bound Run", async (t) => {
      const runId = await legacyMachineForBoundRun();
      const original = (await pool.query('SELECT "workspaceId","issueId","deviceId","deviceRepoId","agentDefinition" FROM agent_runs WHERE id=$1', [runId])).rows[0];
      assert.ok(original.issueId);
      const kills: string[] = [];
      t.mock.method(threadMachineProvider, "kill", async (sandboxId: string, userId: string) => {
        assert.equal(userId, owner); kills.push(sandboxId);
      });
      const { requestRunStop } = await import("../agent-runs");
      assert.deepEqual(await requestRunStop(owner, runId), { stoppedRunIds: [runId] });
      const current = await state(runId);
      assert.deepEqual(current.run, { status: "stopped", stop: true, finished: true });
      assert.equal(current.machine.state, "ended");
      assert.equal(current.machine.sandboxId, null);
      assert.equal(current.tokens, 0, 'ending the old machine issues no new credential');
      assert.deepEqual(kills, [`sandbox-stop-${runId}`]);
      assert.deepEqual((await pool.query('SELECT "workspaceId","issueId","deviceId","deviceRepoId","agentDefinition" FROM agent_runs WHERE id=$1', [runId])).rows[0], original);
      assert.equal((await pool.query('SELECT "issueId" FROM thread_machines WHERE "runId"=$1', [runId])).rows[0].issueId, null,
        'Stop compatibility neither backfills the old machine nor grants it Task execution authority');
    });

    await t.test("a legacy machine with another Task's native history on its device remains intact", async () => {
      const runId = await legacyMachineForBoundRun(), source = await queuedRun();
      const machine = (await pool.query('SELECT "deviceId","repoId" FROM thread_machines WHERE "runId"=$1', [runId])).rows[0];
      await pool.query(`UPDATE agent_runs SET status='failed',"deviceId"=$2,"deviceRepoId"=$3,
        "sessionId"='fixture-other-task-history',"startedAt"=now(),"finishedAt"=now() WHERE id=$1`, [source, machine.deviceId, machine.repoId]);
      assert.notEqual((await pool.query('SELECT "issueId" FROM agent_runs WHERE id=$1', [source])).rows[0].issueId,
        (await pool.query('SELECT "issueId" FROM agent_runs WHERE id=$1', [runId])).rows[0].issueId);
      await stopOwnedRun(db.db, owner, runId);
      const before = await state(runId), { calls, provider } = fake();
      assert.equal(await acknowledgeQueuedThreadStop(pool, actor, runId, provider), false);
      assert.deepEqual(await state(runId), before);
      assert.deepEqual(calls, []);
    });

    await t.test("a non-null machine Task mismatch cannot use historical Stop compatibility", async () => {
      const runId = await retainedUnclaimedRun(), other = await queuedRun();
      await pool.query('UPDATE thread_machines SET "issueId"=(SELECT "issueId" FROM agent_runs WHERE id=$2) WHERE "runId"=$1', [runId, other]);
      await stopOwnedRun(db.db, owner, runId);
      const before = await state(runId), { calls, provider } = fake();
      assert.equal(await acknowledgeQueuedThreadStop(pool, actor, runId, provider), false);
      assert.deepEqual(await state(runId), before);
      await assert.rejects(ensureThreadMachine(pool, actor, runId, provider), { status: 409, message: "Task runtime is busy" });
      assert.deepEqual(await state(runId), before);
      assert.deepEqual(calls, []);
    });

    await t.test("the existing maintenance pass acknowledges a host stop on an unclaimed bound run", async (t) => {
      const runId = await retainedUnclaimedRun();
      assert.equal(await stopOwnedRun(db.db, owner, runId), false);
      const kills: string[] = [];
      t.mock.method(threadMachineProvider, "kill", async (sandboxId: string) => { kills.push(sandboxId); });
      const { maintainThreadMachine } = await import("../../workflows/thread-machine/steps");
      assert.equal(await maintainThreadMachine(actor, runId), false);
      assert.deepEqual((await state(runId)).run, { status: "stopped", stop: true, finished: true });
      assert.deepEqual(kills, [`sandbox-stop-${runId}`]);
    });

    await t.test("a frozen Profile and ordinary retry lineage do not count as an actual native claim", async (t) => {
      const source = await queuedRun(), runId = await retainedUnclaimedRun(source);
      const { deviceId, repoId: machineRepoId } = (await state(runId)).machine;
      await pool.query(`UPDATE agent_runs SET status='failed',"deviceId"=$2,"deviceRepoId"=$3,"finishedAt"=now() WHERE id=$1`, [source, deviceId, machineRepoId]);
      const { executionIdentitySchema } = await import("../execution-identity");
      const { parseAgentProfile, agentProfileDigest } = await import("../factory/agent-profile-definition");
      const connectionId = randomUUID(), bindingId = randomUUID();
      const targetEntry = { harness: "codex", model: "gpt-6-luna", source: { kind: "subscription", connectionId } };
      const profile = parseAgentProfile({ name: "Fixture executor", roles: ["frontend"], harness: "codex", model: { mode: "fixed", ...targetEntry }, instructions: "Fixture task" });
      const definition = { harness: "codex", model: "gpt-6-luna", subscription: { bindingId, route: "codex_cli", modelId: "gpt-6-luna" },
        agentProfile: { profileId: randomUUID(), name: profile.name, version: 1, digest: agentProfileDigest(profile, []), source: "decision", reason: "capability_fit",
          scope: { ownerId: owner, workspaceId }, definition: profile, skills: [], instructions: profile.instructions, targetEntry },
        executionIdentity: executionIdentitySchema.parse({ version: 1, requester: owner, botId, botOwner: owner, executionPrincipal: owner, workspaceId, outputOwner: owner,
          resourceBindings: [{ kind: "device", id: deviceId, ownerId: owner, access: "owner" }, { kind: "subscription", id: bindingId, ownerId: owner, access: "owner" }],
          billingAccount: { model: { kind: "subscription", ownerId: owner, resourceId: bindingId, amount: "provider_unknown" }, runtime: { kind: "e2b", ownerId: owner, resourceId: owner, amount: "provider_unknown" } }, personalResourcePolicy: "requester_only" }) };
      await pool.query(`UPDATE agent_runs SET "retryOf"=$2,"agentDefinition"=$3::jsonb WHERE id=$1`, [runId, source, JSON.stringify(definition)]);
      const kills: string[] = [];
      t.mock.method(threadMachineProvider, "kill", async (id: string) => { kills.push(id); });
      const { requestRunStop } = await import("../agent-runs");
      await requestRunStop(owner, runId);
      assert.equal((await state(runId)).run.status, "stopped");
      assert.deepEqual((await pool.query('SELECT "agentDefinition" FROM agent_runs WHERE id=$1', [runId])).rows[0].agentDefinition, definition);
      assert.deepEqual(kills, [`sandbox-stop-${runId}`]);
    });

    await t.test("an uncertain provider kill preserves the queued binding for the same normal Stop to retry", async (t) => {
      const runId = await retainedUnclaimedRun();
      const before = (await state(runId)).machine;
      const refusal = new Error("Fixture provider unavailable");
      const kill = t.mock.method(threadMachineProvider, "kill", async () => { throw refusal; });
      const { requestRunStop } = await import("../agent-runs");
      await assert.rejects(requestRunStop(owner, runId), (error) => error === refusal);
      const failed = await state(runId);
      assert.deepEqual(failed.run, { status: "queued", stop: true, finished: false });
      assert.deepEqual(failed.machine, before);
      const requestedAt = (await pool.query('SELECT "stopRequestedAt" FROM agent_runs WHERE id=$1', [runId])).rows[0].stopRequestedAt;
      assert.equal((await pool.query('SELECT "removedAt" FROM devices WHERE id=$1', [before.deviceId])).rows[0].removedAt, null);
      kill.mock.mockImplementation(async () => {});
      assert.deepEqual(await requestRunStop(owner, runId), { stoppedRunIds: [runId] });
      assert.deepEqual((await state(runId)).run, { status: "stopped", stop: true, finished: true });
      assert.deepEqual((await pool.query('SELECT "stopRequestedAt" FROM agent_runs WHERE id=$1', [runId])).rows[0].stopRequestedAt, requestedAt);
      assert.ok((await pool.query('SELECT "removedAt" FROM devices WHERE id=$1', [before.deviceId])).rows[0].removedAt);
      assert.equal(kill.mock.callCount(), 2);
    });

    for (const [name, update] of [
      ["no stop requested", ""],
      ["already started", '"startedAt"=now()'],
      ["native session", '"sessionId"=\'fixture-native-session\''],
      ["claim token", '"deviceTokenId"=gen_random_uuid()'],
      ["claim lease", '"leaseExpiresAt"=now()+interval \'90 seconds\''],
      ["running run", "status='running'"],
      ["paused run", "status='paused',\"pauseReason\"='human_control'"],
      ["question continuation", '"questionContinuation"=\'{"requireSessionResume":true,"originSessionId":"fixture-origin-session"}\'::jsonb'],
    ] as const) await t.test(`host acknowledgement preserves ${name}`, async () => {
      const runId = await retainedUnclaimedRun();
      if (update) await pool.query(`UPDATE agent_runs SET "stopRequestedAt"=now(),${update} WHERE id=$1`, [runId]);
      const before = await state(runId);
      const { calls, provider } = fake();
      assert.equal(await acknowledgeQueuedThreadStop(pool, actor, runId, provider), false);
      assert.deepEqual(await state(runId), before);
      assert.deepEqual(calls, []);
    });

    await t.test("host acknowledgement preserves foreign ownership/workspace and an in-flight provision", async () => {
      const runId = await retainedUnclaimedRun();
      await stopOwnedRun(db.db, owner, runId);
      const before = await state(runId), { calls, provider } = fake();
      assert.equal(await acknowledgeQueuedThreadStop(pool, { ...actor, userId: "peer" }, runId, provider), false);
      assert.equal(await acknowledgeQueuedThreadStop(pool, { ...actor, workspaceId: randomUUID() }, runId, provider), false);
      assert.deepEqual(await state(runId), before);
      await pool.query('UPDATE thread_machines SET "workerLeaseId"=$2,"workerLeaseUntil"=now()+interval \'2 minutes\' WHERE "runId"=$1', [runId, randomUUID()]);
      const provision = await state(runId);
      assert.equal(await acknowledgeQueuedThreadStop(pool, actor, runId, provider), false);
      assert.deepEqual(await state(runId), provision);
      assert.deepEqual(calls, []);
      await assert.rejects(ensureThreadMachine(pool, actor, runId, provider), /Task runtime is busy/);
      assert.deepEqual(await state(runId), provision, 'a queued wake cannot end another bootstrap lease');
      assert.deepEqual(calls, []);
    });

    await t.test("a recorded native claim is preserved even with queued status and no reported SID", async () => {
      const runId = await retainedUnclaimedRun(), connectionId = randomUUID(), bindingId = randomUUID();
      await pool.query(`INSERT INTO byos_connections(id,"ownerId","workspaceId",provider) VALUES($1,$2,$3,'codex')`, [connectionId, owner, workspaceId]);
      await pool.query(`INSERT INTO byos_bindings(id,"ownerId","workspaceId","consumerId","connectionId","connectionRevision",route,"modelId") VALUES($1,$2,$3,$4,$5,1,'codex_cli','gpt-6-luna')`, [bindingId, owner, workspaceId, agentId, connectionId]);
      await pool.query('INSERT INTO byos_native_runs ("runId","bindingId") VALUES($1,$2)', [runId, bindingId]);
      await stopOwnedRun(db.db, owner, runId);
      const before = await state(runId), { calls, provider } = fake();
      assert.equal(await acknowledgeQueuedThreadStop(pool, actor, runId, provider), false);
      assert.deepEqual(await state(runId), before);
      assert.deepEqual(calls, []);
      await assert.rejects(ensureThreadMachine(pool, actor, runId, provider), /Task runtime is busy/);
      assert.deepEqual(await state(runId), before, 'a recorded native claim also fences a queued wake');
      assert.deepEqual(calls, []);
    });

    for (const field of ["retryOf", "continuesRunId"] as const) await t.test(`${field} retains existing native history on the same machine`, async () => {
      const source = await queuedRun(), runId = await retainedUnclaimedRun(source);
      const { deviceId, repoId: machineRepoId } = (await state(runId)).machine;
      await pool.query(`UPDATE agent_runs SET status='failed',"deviceId"=$2,"deviceRepoId"=$3,"sessionId"='fixture-source-session',"finishedAt"=now() WHERE id=$1`, [source, deviceId, machineRepoId]);
      await pool.query(`UPDATE agent_runs SET "${field}"=$2,"stopRequestedAt"=now() WHERE id=$1`, [runId, source]);
      const before = await state(runId), { calls, provider } = fake();
      assert.equal(await acknowledgeQueuedThreadStop(pool, actor, runId, provider), false);
      assert.deepEqual(await state(runId), before);
      assert.deepEqual(calls, []);
    });

    await t.test("an adopted task machine preserves native history without a retry or continuation link", async () => {
      const runId = await retainedUnclaimedRun();
      const machine = (await state(runId)).machine;
      const issueId = machine.issueId;
      const source = await queuedRun({ issueId });
      await pool.query(`UPDATE agent_runs SET "deviceId"=$2,"deviceRepoId"=$3,status='succeeded',"sessionId"='fixture-adopted-session',"startedAt"=now(),"finishedAt"=now() WHERE id=$1`, [source, machine.deviceId, machine.repoId]);
      // adoptTaskMachine transfers the sandbox/device to the new row and ends
      // the old row without linking the new run through retryOf/continuesRunId.
      await pool.query(`INSERT INTO thread_machines ("runId","workspaceId","ownerId","botId","issueId","sandboxId","snapshotId","operationId",state,"deviceId","repoId","endedAt")
        VALUES ($1,$2,$3,$4,$5,NULL,'snapshot-fixture',$6,'ended',$7,$8,now())`, [source, workspaceId, owner, botId, issueId, randomUUID(), machine.deviceId, machine.repoId]);
      assert.deepEqual((await pool.query('SELECT "retryOf","continuesRunId" FROM agent_runs WHERE id=$1', [runId])).rows[0], { retryOf: null, continuesRunId: null });
      await stopOwnedRun(db.db, owner, runId);
      const before = await state(runId), { calls, provider } = fake();
      assert.equal(await acknowledgeQueuedThreadStop(pool, actor, runId, provider), false);
      assert.deepEqual(await state(runId), before);
      assert.deepEqual(calls, []);
      await assert.rejects(ensureThreadMachine(pool, actor, runId, provider), /Task runtime is busy/);
      assert.deepEqual(await state(runId), before, 'a queued wake shares the explicit Stop native-history fence');
      assert.deepEqual(calls, []);
    });

    await t.test("provider preparation uses a one-connection pool before the locked acknowledgement", { timeout: 10_000 }, async () => {
      const runId = await retainedUnclaimedRun();
      await stopOwnedRun(db.db, owner, runId);
      const one = new Pool({ connectionString: target.toString(), max: 1, connectionTimeoutMillis: 200 });
      const calls: string[] = [];
      const provider = {
        // The old path reads provider credentials only after checking out the
        // sole client, reproducing a real pool checkout timeout.
        kill: async () => { await one.query('SELECT 1'); },
        prepareKill: async (ownerId: string) => {
          assert.equal((await one.query('SELECT $1::text AS owner', [ownerId])).rows[0].owner, owner);
          calls.push("prepared");
          return async (sandboxId: string) => { calls.push(`kill:${sandboxId}`); };
        },
      };
      try {
        assert.equal(await acknowledgeQueuedThreadStop(one, actor, runId, provider), true);
        assert.deepEqual((await state(runId)).run, { status: "stopped", stop: true, finished: true });
        assert.deepEqual(calls, ["prepared", `kill:sandbox-stop-${runId}`]);
      } finally { await one.end(); }
    });

    await t.test("provider preparation cannot authorize a binding changed before the final lock", async () => {
      const runId = await retainedUnclaimedRun();
      await stopOwnedRun(db.db, owner, runId);
      let prepared = false, killed = false;
      const provider = {
        kill: async () => { killed = true; },
        prepareKill: async () => {
          prepared = true;
          await pool.query('UPDATE thread_machines SET "workspaceId"=$2 WHERE "runId"=$1', [runId, randomUUID()]);
          return async () => { killed = true; };
        },
      };
      assert.equal(await acknowledgeQueuedThreadStop(pool, actor, runId, provider), false);
      assert.equal(prepared, true);
      assert.equal(killed, false);
      assert.deepEqual((await state(runId)).run, { status: "queued", stop: true, finished: false });
    });

    await t.test("legacy Stop rechecks the actual device and repository after provider preparation", async () => {
      const runId = await legacyMachineForBoundRun();
      await stopOwnedRun(db.db, owner, runId);
      const before = await state(runId);
      const machine = (await pool.query('SELECT "repoId" FROM thread_machines WHERE "runId"=$1', [runId])).rows[0];
      let prepared = false, killed = false;
      const provider = {
        kill: async () => { killed = true; },
        prepareKill: async () => {
          prepared = true;
          // The Run and machine retain the same IDs, but the actual repo now
          // points at another device. The preflight cannot authorize its kill.
          await pool.query('UPDATE device_repos SET "deviceId"=$2 WHERE id=$1', [machine.repoId, botDevice]);
          return async () => { killed = true; };
        },
      };
      assert.equal(await acknowledgeQueuedThreadStop(pool, actor, runId, provider), false);
      assert.equal(prepared, true);
      assert.equal(killed, false);
      assert.deepEqual(await state(runId), before);
      assert.equal((await pool.query('SELECT "issueId" FROM thread_machines WHERE "runId"=$1', [runId])).rows[0].issueId, null);
    });

    await t.test("queued wake acknowledges Stop on a verified legacy machine without starting a worker", async () => {
      const runId = await legacyMachineForBoundRun();
      await stopOwnedRun(db.db, owner, runId);
      const { calls, provider } = fake();
      await assert.rejects(ensureThreadMachine(pool, actor, runId, provider), { status: 409, message: "Thread stopped" });
      assert.deepEqual(calls, [`kill:sandbox-stop-${runId}`]);
      const current = await state(runId);
      assert.deepEqual(current.run, { status: "stopped", stop: true, finished: true });
      assert.equal(current.machine.state, "ended");
      assert.equal(current.tokens, 0);
      assert.equal((await pool.query('SELECT "issueId" FROM thread_machines WHERE "runId"=$1', [runId])).rows[0].issueId, null);
    });

    await t.test("check 1: a bound queued run stopped before provisioning ends, its old sandbox is killed, nothing is created", async () => {
      const runId = await queuedRun();
      await pool.query(`INSERT INTO thread_machines ("runId","workspaceId","ownerId","botId","sandboxId","snapshotId","operationId",state,"issueId") VALUES ($1,$2,$3,$4,'sandbox-old','snapshot-fixture',$5,'paused',(SELECT "issueId" FROM agent_runs WHERE id=$1))`, [runId, workspaceId, owner, botId, randomUUID()]);
      // The real stop path: a machine-bound queued run only gets stopRequestedAt.
      assert.equal(await stopOwnedRun(db.db, owner, runId), false);
      const request = async () => (await pool.query('SELECT "stopRequestedAt",xmin::text AS version FROM agent_runs WHERE id=$1', [runId])).rows[0];
      const first = await request();
      assert.ok(first.stopRequestedAt instanceof Date);
      assert.deepEqual((await state(runId)).run, { status: "queued", stop: true, finished: false });
      assert.equal(await stopOwnedRun(db.db, owner, runId), false);
      assert.deepEqual(await request(), first, "a repeated Stop leaves the request and row version intact");
      const { calls, provider } = fake();
      await assert.rejects(ensureThreadMachine(pool, actor, runId, provider), { status: 409, message: "Thread stopped" });
      assert.deepEqual(calls, ["kill:sandbox-old"], "no connect, snapshot or create");
      const s = await state(runId);
      assert.deepEqual(s.run, { status: "stopped", stop: true, finished: true });
      assert.equal(s.machine.state, "ended");
      assert.equal(s.machine.sandboxId, "sandbox-old", "kept so a failed kill stays retryable");
    });

    await t.test("check 1: a stopped queued run without a machine row creates none", async () => {
      const runId = await queuedRun();
      await pool.query('UPDATE agent_runs SET "stopRequestedAt"=now() WHERE id=$1', [runId]);
      const { calls, provider } = fake();
      await assert.rejects(ensureThreadMachine(pool, actor, runId, provider), { status: 409, message: "Thread stopped" });
      assert.deepEqual(calls, []);
      const s = await state(runId);
      assert.equal(s.run.status, "stopped");
      assert.equal(s.machine, undefined);
    });

    await t.test("check 2: a stop landing while the sandbox is created ends the run before the worker starts", async () => {
      const runId = await queueTask();
      const { calls, provider } = fake(async () => { assert.equal(await stopOwnedRun(db.db, owner, runId), false, "bound: stop is only requested"); });
      await assert.rejects(ensureThreadMachine(pool, actor, runId, provider), { status: 409, message: "Thread stopped" });
      const created = (await pool.query('SELECT "operationId" FROM thread_machines WHERE "runId"=$1', [runId])).rows[0].operationId;
      assert.deepEqual(calls, ["create", `kill:sandbox-${created}`]);
      const s = await state(runId);
      assert.deepEqual(s.run, { status: "stopped", stop: true, finished: true });
      assert.equal(s.machine.state, "ended");
      assert.equal(s.machine.workerLeaseId, null);
      assert.equal(s.machine.deviceId, null, "no worker device was registered");
      assert.equal(s.tokens, 0, "no worker token was issued");
      const interval = (await pool.query('SELECT reason,"endedAt" FROM thread_machine_sessions WHERE "runId"=$1', [runId])).rows[0];
      assert.equal(interval.reason, "retired");
      assert.ok(interval.endedAt, "the successful kill closes the session before the next reconciliation");
    });

    const endDuringCreate = async (runId: string) => {
      await assert.rejects(threadMachineAction(pool, actor, runId, "end"), { status: 409, message: "Thread creation cleanup pending" });
      assert.equal((await state(runId)).run.status, "stopped");
    };
    for (const killFails of [false, true]) await t.test(`a create that arrives after cancellation records only confirmed kill completion (${killFails ? 'failed' : 'acknowledged'})`, async () => {
      const runId = await queueTask();
      const { calls, provider } = fake(() => endDuringCreate(runId));
      const kill = provider.kill;
      provider.kill = async (sandbox, userId) => {
        await kill(sandbox,userId);
        if (killFails) throw new Error('Synthetic kill unacknowledged');
      };
      await assert.rejects(ensureThreadMachine(pool,actor,runId,provider), { status:409, message:'Thread provisioning cancelled' });
      assert.equal(calls.filter(call => call.startsWith('kill:')).length,1);
      const intervals = (await pool.query('SELECT source,reason,"endedAt" FROM thread_machine_sessions WHERE "runId"=$1', [runId])).rows;
      assert.equal(intervals.length,1);
      assert.equal(intervals[0].source,'observed');
      assert.equal(intervals[0].reason,killFails ? null : 'retired');
      assert.equal(intervals[0].endedAt === null,killFails);
      const machine = (await state(runId)).machine;
      assert.equal(machine.state,'ended');
      assert.ok(machine.sandboxId,'the original cleanup owner and retryable custody row are retained');
      const custody = (await pool.query('SELECT attempts FROM sandbox_kill_retries WHERE "sandboxId"=$1', [machine.sandboxId])).rows[0];
      assert.equal(Boolean(custody), killFails, 'only an unacknowledged kill remains in durable retry custody');
      if (killFails) assert.equal(custody.attempts, 1);
    });

    for (const killFails of [false, true]) await t.test(`a cancelled standalone late create keeps only an unacknowledged sandbox visible (${killFails ? 'failed' : 'acknowledged'})`, async () => {
      const { runId } = await queueStandaloneRun();
      const { provider } = fake(() => endDuringCreate(runId));
      const kill = provider.kill;
      provider.kill = async (sandbox, userId) => {
        await kill(sandbox,userId);
        if (killFails) throw new Error('Synthetic kill unacknowledged');
      };
      await assert.rejects(ensureThreadMachine(pool,actor,runId,provider), { status:409, message:'Thread provisioning cancelled' });
      const machine = (await state(runId)).machine;
      assert.equal(machine.state,'ended');
      assert.equal(Boolean(machine.sandboxId), killFails, 'an unacknowledged standalone kill keeps the sandbox visible; an acknowledged one hands custody to retry settlement');
      const interval = (await pool.query('SELECT "sandboxId",reason,"endedAt" FROM thread_machine_sessions WHERE "runId"=$1', [runId])).rows[0];
      assert.equal(interval.reason, killFails ? null : 'retired');
      assert.equal(interval.endedAt === null, killFails);
      const custody = (await pool.query('SELECT attempts FROM sandbox_kill_retries WHERE "sandboxId"=$1', [interval.sandboxId])).rows[0];
      assert.equal(Boolean(custody), killFails);
    });

    await t.test("an unclaimed task can replace a missing paused sandbox before any Worker registers", async t => {
      const runId = await queueTask();
      const { parkThreadMachine } = await import("./thread-machine-park");
      const { calls, provider } = fake();
      await assert.rejects(ensureThreadMachine(pool, actor, runId, provider), /Synthetic workspace initialization failure/);
      const { rows: [initial] } = await pool.query('SELECT "operationId","sandboxId","deviceId","workerLeaseUntil" FROM thread_machines WHERE "runId"=$1', [runId]);
      assert.equal(initial.deviceId, null);
      assert.ok(initial.sandboxId);
      const leaseExpired = t.mock.method(Date, "now", () => initial.workerLeaseUntil.getTime() + 1);
      try {
        await parkThreadMachine(pool, actor, runId, async id => { assert.equal(id, initial.sandboxId); });
      } finally {
        leaseExpired.mock.restore();
      }
      assert.equal((await state(runId)).machine.state, "paused");
      const { SandboxNotFoundError } = await import("e2b");
      provider.connect = async (id) => { calls.push(`connect:${id}`); throw new SandboxNotFoundError("gone"); };
      const previousEdition = process.env.MIKKA_EDITION;
      process.env.MIKKA_EDITION = 'cloud';
      try {
        await assert.rejects(ensureThreadMachine(pool, actor, runId, provider), /Synthetic workspace initialization failure/);
      } finally {
        if (previousEdition === undefined) delete process.env.MIKKA_EDITION; else process.env.MIKKA_EDITION = previousEdition;
      }
      assert.deepEqual(calls, ["create", `connect:${initial.sandboxId}`, "create"]);
      const machine = (await pool.query('SELECT "sandboxId","operationId","snapshotId",lifecycle FROM thread_machines WHERE "runId"=$1', [runId])).rows[0];
      assert.notEqual(machine.operationId, initial.operationId, "a new operation, so E2B creates a new sandbox");
      assert.equal(machine.sandboxId, `sandbox-${machine.operationId}`);
      assert.equal(machine.snapshotId, templates.templates.desktop.templateId);
      assert.equal(machine.lifecycle?.creationProof, 'lease_v1', 'the replacement operation starts with the same lease-gated creation proof');
      assert.equal(machine.lifecycle?.creationMissingAt, undefined, 'missing evidence from the old operation is not inherited');
      assert.equal((await state(runId)).run.status, "queued");
    });

    await t.test("control: without a stop, provisioning passes both checks before registration", async () => {
      const runId = await queueTask();
      const { calls, provider } = fake();
      await assert.rejects(ensureThreadMachine(pool, actor, runId, provider), /Synthetic workspace initialization failure/);
      assert.deepEqual(calls, ["create"], "new threads start from the official template without snapshotting parent files");
      assert.ok(!calls.some((c) => c.startsWith("kill:")));
      assert.equal((await state(runId)).run.status, "queued");
    });
  } finally {
    await Promise.all([appPool?.end(), membershipPool?.end()]);
    for (const [key, value] of Object.entries({
      MIKKA_DATABASE_URL: saved.m,
      DATABASE_URL: saved.d,
      WORKSPACE_SECRETS_KEY: saved.secrets,
      MIKKA_BYOS_ENABLED: saved.byos,
      E2B_API_KEY: saved.e2b,
      MIKKA_CLOUD_COMPUTER_TASKS: saved.tasks,
    })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await dropTestDatabase(admin, database, pool);
    await admin.end();
  }
});

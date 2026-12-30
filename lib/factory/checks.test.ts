import { bindFixtureWorkspaceDatabase, withFixtureAppDatabase } from '../../tests/helpers/workspace-database';
import { coordinatorWakeTransport } from '../coordinator/wake-after-commit';
import { builtinGateway } from '../builtin-gateway/runtime';
import { claimFixtureFactoryCheck, createLegacyFactoryStore as createFactoryStore } from '../../tests/helpers/factory-legacy';
import { addFactoryPublicationEvidence, addFactoryVisualEvidence } from '../../tests/helpers/factory-visual-evidence';
import { codexWithModel } from '../../tests/support/allowed-model';
import { seedFixtureWorkspace } from '../../tests/helpers/task-workspace';
import { reconcileFactoryCheck } from "./reconcile-check";
import { isolatedPostgresURL } from "../../tests/helpers/isolated-postgres.mjs";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile, readdir, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { Pool } from "pg";
import { orderMigrations } from "../../scripts/migration-order.mjs";
import { FactoryError, factoryBinding as binding } from "./contract";
import { type FactoryTask } from "./store";
import { createFactoryDispatch as rawDispatch } from "./dispatch";
import { observeFactoryCheckDispatch } from "./check-dispatch";
import { createFactoryCheckRecovery } from "./check-recovery";
import { createFactoryReconciler } from "./reconcile";
import { DECISION_MODEL, decisionRequestInput } from "../coordinator/decision";
import {
  factoryCheckAssignment,
  factoryCheckGates,
} from "./checks";
import { seedFactoryDevice, resourceBoundDispatchConstructor } from '../../tests/helpers/factory-resource-boundary';
import { overrideDeploymentSwitch } from '../deployment-switches';
import { disposableDatabase } from '../../tests/helpers/e2e-target.mjs'

const local = process.env.FACTORY_TEST_DATABASE_URL;
const dbURL =
  local ??
  (disposableDatabase() ? process.env.E2E_DATABASE_URL : undefined);
if (local) {
  const url = new URL(local);
  assert.equal(url.hostname, "127.0.0.1");
  assert.equal(url.pathname, "/factory193");
  assert.equal(url.port, "55493");
}
const rejects = (fn: () => Promise<unknown>, code: string) =>
  assert.rejects(
    fn,
    (e: unknown) => e instanceof FactoryError && e.code === code,
  );

test(
  "PG17 check integration: atomic dispatch, frozen commands, independent provenance, repair/new SHA, restart and closed downstream gates (fixture run reports)",
  { skip: !dbURL, timeout: 120000 },
  async (t) => {
    const previousWake = coordinatorWakeTransport.wake;
    coordinatorWakeTransport.wake = async () => undefined;
    t.after(() => { coordinatorWakeTransport.wake = previousWake; });
    overrideDeploymentSwitch('byos', true);
    t.after(() => overrideDeploymentSwitch('byos', undefined));
    const createFactoryDispatch = resourceBoundDispatchConstructor(rawDispatch);
    const fixtureURL = await isolatedPostgresURL(dbURL!);
    const schema = `factory_193_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString: fixtureURL, max: 1 });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    const pool = new Pool({
      connectionString: fixtureURL,
      max: 12,
      options: `-c search_path=${schema}`,
    });
    const closeWorkspace = await bindFixtureWorkspaceDatabase(pool);
    const { queueFactoryRun } = await import("../agent-runs");
    await withFixtureAppDatabase(pool, async () => {
      const dir = new URL("../../drizzle/", import.meta.url);
      for (const file of orderMigrations(
        (await readdir(dir)).filter((n) => n.endsWith(".sql")),
      ))
        await pool.query(await readFile(new URL(file, dir), "utf8"));
      await pool.query(`INSERT INTO "user" (id,name,email,"emailVerified","createdAt","updatedAt")
        VALUES ('owner','Fixture owner','checks@example.invalid',true,now(),now())`);
      const workspaceId = await seedFixtureWorkspace(pool, 'owner');
      const { agentId, deviceId, repoId } = await seedFactoryDevice(pool, 'owner', workspaceId);
      const issueId = randomUUID();
      await pool.query(
        `INSERT INTO issues (id,"userId",title,content,status,priority,"workspaceId","ownershipState") VALUES ($1,'owner','Independent check fixture','{}','todo','normal',$2,'bound')`,
        [issueId, workspaceId],
      );
      const authorize = async (user: string, issue: string) =>
        user === "owner" && issue === issueId;
      const store = createFactoryStore(pool, authorize, factoryCheckGates);
      const dispatcher = observeFactoryCheckDispatch(store, createFactoryDispatch(pool, store, queueFactoryRun));
      const reconcile = createFactoryReconciler(pool, store, undefined, { review: reconcileFactoryCheck, verify: reconcileFactoryCheck });
      let syntheticChoice: "repair_code" | "retry_check" = "repair_code";
      let syntheticModelCalls = 0;
      const recoverCheck = createFactoryCheckRecovery(pool, store, {
        // Explicit synthetic decision transport for this PG contract suite.
        // The real host recovery still validates request/receipt provenance and
        // applies the choice transactionally; no provider acceptance is claimed.
        async invoke(purpose, input, questions) {
          assert.equal(pool.totalCount - pool.idleCount, 0, "model transport runs outside a checked-out transaction");
          assert.equal(purpose, "factory-check-recovery");
          assert.notEqual(typeof input, "string");
          if (typeof input !== "string") {
            assert.equal(input.requiresVisual, false);
            assert.deepEqual(input.images, []);
            assert.ok(JSON.parse(input.text).hostObservation.runId);
          }
          syntheticModelCalls++;
          const observedAt = new Date().toISOString();
          return {
            answers: new Map([["recovery", { type: "choice" as const, name: "recovery", choice: syntheticChoice }]]),
            execution: {
              executionId: randomUUID(), modelId: DECISION_MODEL,
              providerGenerationId: `synthetic_contract_${syntheticModelCalls}`,
              startedAt: observedAt, completedAt: observedAt,
              requestDigest: createHash("sha256").update(JSON.stringify({ model: DECISION_MODEL, input: decisionRequestInput(input), questions })).digest("hex"),
              imageDigests: [], vision: "no-image-input" as const,
            },
          };
        },
      });
      const recover = async (state: Awaited<ReturnType<typeof store.read>>, choice: typeof syntheticChoice) => {
        syntheticChoice = choice;
        const calls = syntheticModelCalls;
        const original = state.attempts.find(attempt => attempt.id === state.task.attemptId)!;
        const result = await recoverCheck("owner", { binding: binding(state.task) }, "synthetic_pg_contract_context");
        assert.ok("task" in result, JSON.stringify(result));
        assert.equal(syntheticModelCalls, calls + 1);
        assert.deepEqual(result.attempts.find(attempt => attempt.id === original.id), original, "recovery retains the original failed observation");
        return result;
      };
      const route = async () => {
        const sourceEventId = randomUUID();
        await pool.query(
          `INSERT INTO coordinator_events (id,"userId",kind,"dedupeKey",payload) VALUES ($1,'owner','user_message',$2,'{}')`,
          [sourceEventId, `fixture:${sourceEventId}`],
        );
        return store.route("owner", {
          issueId,
          sourceEventId,
          eventId: randomUUID(),
          rationale: "Explicit fixture request",
        });
      };
      const dispatch = (task: FactoryTask) =>
        dispatcher("owner", {
          binding: binding(task),
          agentId,
          deviceRepoId: repoId,
        });
      const complete = async (
        runId: string,
        sha: string,
        options: {
          failed?: boolean;
          sessionId?: string;
          checkSha?: string;
          selfReport?: boolean;
          command?: string;
          noCriteria?: boolean;
          timeout?: boolean;
          noRuntime?: boolean;
          finding?: boolean;
          noTimes?: boolean;
        } = {},
      ) => {
        const run = (
          await pool.query(`SELECT * FROM agent_runs WHERE id=$1`, [runId])
        ).rows[0];
        const report = {
          summary: "Explicit fixture report; not real Harness acceptance",
          filesChanged: [],
          openQuestions: [],
          nextStep: null,
          verify: {
            status: options.failed ? "failed" : "passed",
            command: options.command ?? "node acceptance.mjs",
            output: options.failed
              ? "AssertionError: expected 2, received 1 (fixture)"
              : "fixture command passed",
            exitCode: options.failed ? 1 : 0,
            signal: null,
            timedOut: false,
          },
          ...(run.kind === "acceptance"
            ? options.selfReport
              ? {}
              : { check: { sha: options.checkSha ?? sha, readOnly: true } }
            : {
                publish: {
                  commit: sha,
                  branch: "fixture",
                  pushed: false,
                  remote: null,
                },
              }),
          criteria: options.noCriteria
            ? []
            : [
                {
                  text: "Expected response",
                  passed: !options.finding,
                  evidence: options.finding
                    ? "ORIGINAL_REVIEW_EVIDENCE: missing owner check at fixture.ts:7"
                    : "Fixture observation",
                },
              ],
        };
        const sessionId =
          options.sessionId ?? `fixture-session-${randomUUID()}`;
        // Command telemetry belongs inside the actual recorded run window.
        // A receipt created after finishedAt must not count as verifier evidence.
        await pool.query(
          `UPDATE agent_runs SET "startedAt"=CASE WHEN $2 THEN NULL ELSE coalesce("startedAt",clock_timestamp()) END WHERE id=$1`,
          [runId, options.noTimes ?? false],
        );
        if (run.kind === "acceptance" && !options.noRuntime) {
          const toolCallId = randomUUID();
          await pool.query(
            `INSERT INTO run_chunks (id,"runId",seq,chunk) VALUES ($1,$2,1,$3),($4,$2,2,$5)`,
            [
              randomUUID(),
              runId,
              JSON.stringify({
                type: "tool-input-available",
                toolCallId,
                toolName: "bash",
                input: { command: "/bin/bash -lc 'node acceptance.mjs'" },
              }),
              randomUUID(),
              JSON.stringify({
                type: "tool-output-available",
                toolCallId,
                output: {
                  exitCode: options.failed ? 1 : 0,
                  output: "Explicit fixture runtime observation",
                },
              }),
            ],
          );
        }
        await pool.query(
          `UPDATE agent_runs SET status=$2,"stopReason"=$3,"sessionId"=$4,report=$5,"finishedAt"=clock_timestamp() WHERE id=$1`,
          [
            runId,
            options.failed || options.timeout ? "failed" : "succeeded",
            options.timeout ? "timeout" : "submitted",
            sessionId,
            JSON.stringify(report),
          ],
        );
        if (run.kind !== "acceptance" && !options.failed && !options.timeout)
          await addFactoryVisualEvidence(pool, runId);
        return { report, sessionId };
      };
      const sha1 = "1".repeat(40),
        sha2 = "2".repeat(40);
      const initial = await route();
      const implement = await dispatch(initial.task);
      await complete(implement.runId, sha1);
      await reconcile("owner");
      let state = await store.read("owner", initial.task.id);
      assert.equal(state.task.stage, "review");
      const reviewBinding = binding(state.task);
      const reviews = await Promise.all(
        Array.from({ length: 10 }, () => dispatch(state.task)),
      );
      assert.equal(new Set(reviews.map((r) => r.runId)).size, 1);
      const review = reviews[0];
      assert.notEqual(review.runId, implement.runId);
      const assignment = await factoryCheckAssignment(
        pool,
        "owner",
        review.runId,
      );
      assert.equal(assignment.baseBranch, sha1);
      assert.equal(assignment.policy.readOnly, true);
      const claim = claimFixtureFactoryCheck(pool, store);
      const claims = await Promise.allSettled(
        Array.from({ length: 10 }, () =>
          claim(
            "owner",
            deviceId,
            review.runId,
            new Date(Date.now() + 90000).toISOString(),
          ),
        ),
      );
      assert.equal(claims.filter((r) => r.status === "fulfilled").length, 1);

      await rejects(
        () => factoryCheckAssignment(pool, "foreign", review.runId),
        "factoryCheckBindingMismatch",
      );
      await pool.query(
        `UPDATE device_repos SET "verifyCommand"='mutated command' WHERE id=$1`,
        [repoId],
      );
      assert.equal(
        (await factoryCheckAssignment(pool, "owner", review.runId))
          .verifyCommand,
        "node acceptance.mjs",
      );
      await pool.query(
        `UPDATE device_repos SET "verifyCommand"='node acceptance.mjs' WHERE id=$1`,
        [repoId],
      );
      const { sessionId } = await complete(review.runId, sha1);
      const before = await store.read("owner", state.task.id);
      await rejects(() => store.apply("owner", binding(before.task), randomUUID(), {
        action: "finish", status: "passed", reason: "mismatched review session", output: {},
        evidence: [{ kind: "report", artifact: `run-report:${review.runId}`, runId: review.runId,
          sessionId: "other-session", candidateId: before.task.candidateId, sha: sha1,
          environment: before.candidates[0].environment, recordedAt: new Date().toISOString() }],
      }), "factoryConsumerGateRequired");
      assert.deepEqual(await store.read("owner", state.task.id), before);
      await reconcile("owner");
      state = await store.read("owner", state.task.id);
      assert.equal(state.task.stage, "verify");
      const passed = state.attempts.find(a => a.runId === review.runId)!;
      assert.equal(passed.status, "passed");
      assert.equal(passed.sessionId, sessionId);
      assert.equal(passed.evidence[0].sessionId, sessionId);
      await rejects(
        () =>
          store.apply("owner", reviewBinding, randomUUID(), {
            action: "finish",
            status: "passed",
            reason: "stale",
            evidence: [],
            output: {},
          }),
        "factoryStale",
      );
      const verify = await dispatch(state.task);
      await complete(verify.runId, sha1, { failed: true });
      // Fresh reconciler simulates process restart reading durable run state.
      await createFactoryReconciler(
        pool,
        createFactoryStore(pool, authorize, factoryCheckGates),
        undefined, { review: reconcileFactoryCheck, verify: reconcileFactoryCheck },
      )("owner");
      state = await store.read("owner", state.task.id);
      assert.equal(state.task.stage, "verify");
      assert.equal(state.task.status, "failed", "reconciliation records failure without choosing a repair strategy");
      state = await recover(state, "repair_code");
      assert.equal(state.task.stage, "execute");
      assert.equal(state.task.candidateId, null);
      const failure = state.attempts.find((a) => a.stage === "verify")!;
      assert.equal(failure.status, "failed");
      assert.equal((failure.output.completion as any).verify.exitCode, 1);
      assert.equal(failure.evidence.length, 3);
      const repair = await dispatch(state.task);
      const repairRun = (
        await pool.query(`SELECT prompt FROM agent_runs WHERE id=$1`, [
          repair.runId,
        ])
      ).rows[0];
      assert.match(repairRun.prompt, /AssertionError: expected 2/);
      assert.match(repairRun.prompt, new RegExp(verify.runId));
      await complete(repair.runId, sha2);
      await reconcile("owner");
      state = await store.read("owner", state.task.id);
      assert.equal(state.task.stage, "review");
      assert.notEqual(state.task.candidateId, review.task.candidateId);
      await addFactoryPublicationEvidence(pool, state.task.id);
      for (const stage of ["review", "verify"]) {
        assert.equal(state.task.stage, stage);
        const check = await dispatch(state.task);
        assert.equal(
          (await factoryCheckAssignment(pool, "owner", check.runId)).baseBranch,
          sha2,
        );
        await complete(check.runId, sha2);
        await reconcile("owner");
        state = await store.read("owner", state.task.id);
      }
      assert.equal(state.task.stage, "approval");
      assert.equal(state.task.status, "pending");
      await rejects(
        () =>
          store.apply("owner", binding(state.task), randomUUID(), {
            action: "finish",
            status: "passed",
            reason: "must stay closed",
            evidence: [],
            output: {},
          }),
        "factoryConsumerGateRequired",
      );
      const total = state.attempts.length;
      await reconcile("owner");
      assert.equal(
        (await store.read("owner", state.task.id)).attempts.length,
        total,
      );

      // Every bad receipt/session is rejected and retained as blocked, never implicitly passed.
      for (const options of [
        { checkSha: sha2 },
        { selfReport: true },
        { sessionId: "reused" },
        { command: "different" },
        { noCriteria: true },
        { timeout: true },
        { noTimes: true },
      ]) {
        const t = await route(),
          impl = await dispatch(t.task);
        await complete(impl.runId, sha1, { sessionId: "reused" });
        await reconcile("owner");
        const s = await store.read("owner", t.task.id),
          check = await dispatch(s.task);
        await complete(check.runId, sha1, options);
        await reconcile("owner");
        const blocked = await store.read("owner", t.task.id);
        assert.equal(blocked.task.stage, "review");
        assert.equal(blocked.task.status, "blocked");
        await reconcile("owner");
        assert.equal(
          (await store.read("owner", t.task.id)).attempts.length,
          blocked.attempts.length,
        );
      }
      // Explicit model-selected repairs still obey the existing shared budget.
      const bounded = await route();
      let boundedState = bounded;
      for (let round = 0; round < 4; round++) {
        const sha = String(round + 4).repeat(40);
        const execute = await dispatch(boundedState.task);
        await complete(execute.runId, sha);
        await reconcile("owner");
        boundedState = await store.read("owner", bounded.task.id);
        const check = await dispatch(boundedState.task);
        await complete(check.runId, sha, { failed: true });
        await reconcile("owner");
        boundedState = await store.read("owner", bounded.task.id);
        assert.equal(boundedState.task.stage, "review");
        assert.equal(boundedState.task.status, "failed");
        if (round < 3) boundedState = await recover(boundedState, "repair_code");
        else {
          await rejects(() => recover(boundedState, "repair_code"), "factoryRecoveryBudgetExceeded");
          assert.deepEqual(await store.read("owner", bounded.task.id), boundedState);
        }
        assert.equal(boundedState.task.stage, round < 3 ? "execute" : "review");
      }
      assert.equal(boundedState.task.status, "failed");
      assert.match(
        boundedState.task.reason,
        /Independent review failed/,
      );
      // The model may retry the same SHA, but the old failed check cannot serve
      // as fresh evidence or be changed into a pass.
      const unchanged = await route();
      let same = unchanged;
      const firstExecute = await dispatch(same.task);
      await complete(firstExecute.runId, sha1);
      await reconcile("owner");
      same = await store.read("owner", same.task.id);
      const bad = await dispatch(same.task);
      await complete(bad.runId, sha1, { failed: true });
      await reconcile("owner");
      same = await store.read("owner", same.task.id);
      const originalFailure = same.attempts.find(attempt => attempt.id === same.task.attemptId)!;
      const originalCandidate = same.task.candidateId;
      same = await recover(same, "retry_check");
      assert.equal(same.task.stage, "review");
      assert.equal(same.task.candidateId, originalCandidate);
      const independentRetry = await dispatch(same.task);
      assert.notEqual(independentRetry.runId, bad.runId);
      assert.equal((await factoryCheckAssignment(pool, "owner", independentRetry.runId)).baseBranch, sha1);
      await complete(independentRetry.runId, sha1);
      await reconcile("owner");
      same = await store.read("owner", same.task.id);
      assert.equal(same.task.stage, "verify");
      assert.equal(same.task.status, "pending");
      assert.equal(same.task.candidateId, originalCandidate);
      assert.deepEqual(same.attempts.find(attempt => attempt.id === originalFailure.id), originalFailure);

      const findingTask = await route();
      const findingImpl = await dispatch(findingTask.task);
      await complete(findingImpl.runId, sha1);
      await reconcile("owner");
      let found = await store.read("owner", findingTask.task.id);
      const findingReview = await dispatch(found.task);
      await complete(findingReview.runId, sha1, { finding: true });
      await reconcile("owner");
      found = await store.read("owner", found.task.id);
      assert.equal(found.task.stage, "review");
      assert.equal(found.task.status, "failed");
      found = await recover(found, "repair_code");
      assert.equal(found.task.stage, "execute");
      const findingRepair = await dispatch(found.task);
      assert.match(
        (
          await pool.query(`SELECT prompt FROM agent_runs WHERE id=$1`, [
            findingRepair.runId,
          ])
        ).rows[0].prompt,
        /ORIGINAL_REVIEW_EVIDENCE/,
      );
      await pool.query(`UPDATE agent_runs SET status='cancelled' WHERE id=$1`, [
        findingRepair.runId,
      ]);

      const cancelled = await route();
      const cancelledExecute = await dispatch(cancelled.task);
      await complete(cancelledExecute.runId, sha1);
      await reconcile("owner");
      const cancelState = await store.read("owner", cancelled.task.id);
      const cancelledCheck = await dispatch(cancelState.task);
      await store.apply("owner", binding(cancelledCheck.task), randomUUID(), {
        action: "cancel",
        reason: "Withdrawn during claim",
      });
      const withdrawn = await store.read("owner", cancelledCheck.task.id);
      assert.equal(withdrawn.task.status, "cancelled");
      const queuedBeforeClaim = (
        await pool.query(`SELECT * FROM agent_runs WHERE id=$1`, [
          cancelledCheck.runId,
        ])
      ).rows[0];
      assert.equal(queuedBeforeClaim.status, "queued");
      let claimCallbackRan = false;
      await rejects(
        () =>
          claim(
            "owner",
            deviceId,
            cancelledCheck.runId,
            new Date(Date.now() + 90000).toISOString(),
            async () => { claimCallbackRan = true; },
          ),
        // The shared canonical claim rejects a cancelled task before the
        // narrower check-assignment validation or claim side effects run.
        "factoryClaimStale",
      );
      assert.equal(claimCallbackRan, false);
      assert.deepEqual(
        await store.read("owner", cancelledCheck.task.id),
        withdrawn,
      );
      assert.deepEqual(
        (
          await pool.query(`SELECT * FROM agent_runs WHERE id=$1`, [
            cancelledCheck.runId,
          ])
        ).rows[0],
        queuedBeforeClaim,
      );
      await pool.query(`UPDATE agent_runs SET status='cancelled' WHERE id=$1`, [
        cancelledCheck.runId,
      ]);

      const inspectionOnly = await route();
      const inspectImpl = await dispatch(inspectionOnly.task);
      await complete(inspectImpl.runId, sha1);
      await reconcile("owner");
      let inspected = await store.read("owner", inspectionOnly.task.id);
      const inspectReview = await dispatch(inspected.task);
      await complete(inspectReview.runId, sha1);
      await reconcile("owner");
      inspected = await store.read("owner", inspected.task.id);
      const inspection = await dispatch(inspected.task);
      await complete(inspection.runId, sha1, { noRuntime: true });
      await reconcile("owner");
      inspected = await store.read("owner", inspected.task.id);
      assert.equal(inspected.task.stage, "verify");
      assert.equal(inspected.task.status, "blocked");

      const noHarness = await route();
      const harnessImpl = await dispatch(noHarness.task);
      await complete(harnessImpl.runId, sha1);
      await reconcile("owner");
      const noHarnessState = await store.read("owner", noHarness.task.id);
      const removeHarness = "UPDATE devices SET harnesses='[]' WHERE id=$1";
      await pool.query(removeHarness, [deviceId]);
      await assert.rejects(() => dispatch(noHarnessState.task), { name: "ActionFailureError", code: "runModelMissing" });
      await pool.query('UPDATE devices SET harnesses=$2 WHERE id=$1', [deviceId, JSON.stringify(codexWithModel)]);

      // Lose the harness after admission so the independent check must reject and roll back the queue write.
      const losingHarness = observeFactoryCheckDispatch(store, createFactoryDispatch(pool, store, async (...args) => {
        const queued = await queueFactoryRun(...args);
        await args[0].query(removeHarness, [deviceId]);
        return queued;
      }));
      await rejects(
        () => losingHarness("owner", { binding: binding(noHarnessState.task), agentId, deviceRepoId: repoId }),
        "factoryCheckHarnessUnavailable",
      );
      assert.equal((await pool.query('SELECT id FROM agent_runs WHERE "dispatchKey"=$1',
        [`factory:${noHarnessState.task.attemptId}`])).rowCount, 0);
      const noHarnessBlocked = await store.read("owner", noHarness.task.id);
      assert.equal(noHarnessBlocked.task.status, "blocked");
      assert.match(
        noHarnessBlocked.task.reason,
        /factoryCheckHarnessUnavailable/,
      );

      const missing = await route(),
        impl = await dispatch(missing.task);
      await complete(impl.runId, sha1);
      await reconcile("owner");
      const pending = await store.read("owner", missing.task.id);
      await pool.query(
        `UPDATE device_repos SET "verifyCommand"=NULL WHERE id=$1`,
        [repoId],
      );
      const inferred = await dispatch(pending.task);
      assert.ok(inferred.runId, "missing command still permits independent review");
      assert.equal(
        (await store.read("owner", pending.task.id)).task.status,
        "running",
      );
      assert.equal(
        (
          await pool.query(
            `SELECT count(*)::int AS n FROM agent_runs WHERE "dispatchKey"=$1`,
            [`factory:${pending.task.attemptId}`],
          )
        ).rows[0].n,
        1,
      );
      // Runtime identities belong only in an explicitly selected private local artifact.
      if (
        process.env.GITHUB_ACTIONS !== "true" &&
        process.env.FACTORY_EVIDENCE_OUT
      ) {
        await mkdir(process.env.FACTORY_EVIDENCE_OUT, { recursive: true });
        await writeFile(
          join(process.env.FACTORY_EVIDENCE_OUT, "factory-checks-pg17.json"),
          JSON.stringify(
            {
              layer: "real PG17 with explicit fixture Harness reports",
              schema,
              taskId: state.task.id,
              candidates: state.candidates,
              attempts: state.attempts.map((a) => ({
                id: a.id,
                stage: a.stage,
                status: a.status,
                runId: a.runId,
                sessionId: a.sessionId,
              })),
              failedCommand: failure.output,
              preview: "deployment denied/pending; no retry",
              finalAcceptance: false,
            },
            null,
            2,
          ),
        );
      }
    }).finally(async () => {
      await builtinGateway()?.stop();
      await closeWorkspace();
      await pool.end();
      await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
      await admin.end();
    });
  },
);

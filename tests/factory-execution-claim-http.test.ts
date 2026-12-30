import { withPoolTransaction } from "../lib/db/pool-transaction";
import { randomUUID } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import { factoryBinding as bind } from "../lib/factory/contract";
import { factoryClaimFixture, factoryResourceWorkspace } from "./helpers/factory-resource-boundary";
import { BASELINE_ARTIFACT } from "../lib/self-improvement/builtin-skill";
import { SKILL_ARTIFACT_HEADER, skillAssignmentReceiptSchema } from "@mikka/protocol/skill";
import { RECOVERY_WORKTREE_HEADER } from "@mikka/protocol/device";

test("Factory execution claims reject stopped tasks and unadopted retry children before token issuance", async t => {
  const { pool, userId, workspaceId, deviceId, agentId, repoId, store, dispatcher, createIssue, deviceHeaders, origin, cleanup } =
    await factoryClaimFixture(t);
  try {
    const { createSkillAssignments } = await import("../lib/self-improvement/assignments");
    const { seedWorkRun } = await import("./support/workspace-admin-db");
    const evidence = [];
    for (const mode of [
      "cancel",
      "revoke",
      "retry",
      "stale",
      "race",
      "allowed",
      "ordinary-stop",
      "selected-allowed",
      "selected-cancel",
      "access-revoked", // Last because the owner loses membership in this fixture workspace.
    ]) {
      const { issueId: fixtureIssue, sourceEventId: event } = await createIssue();
      const initial = await store.route(userId, {
        issueId: fixtureIssue,
        sourceEventId: event,
        eventId: randomUUID(),
        rationale: "Claim regression",
        needsSpec: !["revoke", "selected-allowed", "selected-cancel"].includes(mode),
      });
      const queued = await dispatcher(userId, {
        binding: bind(initial.task),
        agentId,
        deviceRepoId: repoId,
      });
      const state = await store.read(userId, initial.task.id);
      if (mode.startsWith("selected-")) {
        const assignments = createSkillAssignments(pool, async (u, issue) => u === userId && issue === fixtureIssue);
        await assignments.selectBaseline(userId, queued.runId);
      }
      let runId = queued.runId;
      if (mode === "retry") {
        runId = randomUUID();
        await pool.query(
          `UPDATE agent_runs SET status='failed',"stopReason"='device_lost' WHERE id=$1`,
          [queued.runId],
        );
        await pool.query(
          `INSERT INTO agent_runs (id,"userId","issueId","agentId","deviceId","deviceRepoId","workspaceId",thread_id,"agentDefinition",status,"retryOf")
           SELECT $1,"userId","issueId","agentId","deviceId","deviceRepoId","workspaceId",thread_id,"agentDefinition",'queued',id FROM agent_runs WHERE id=$2`,
          [runId, queued.runId],
        );
      }
      if (["cancel", "revoke", "selected-cancel"].includes(mode))
        await store.apply(userId, bind(state.task), randomUUID(), {
          action: mode === "revoke" ? "revoke" : "cancel",
          reason: "Before claim",
        });
      if (mode === "stale")
        await store.apply(userId, bind(state.task), randomUUID(), {
          action: "finish",
          status: "blocked",
          reason: "Stale binding",
          evidence: [],
          output: {},
        });
      if (mode === "access-revoked")
        await pool.query(`UPDATE mikka_workspace_members SET status='suspended' WHERE "userId"=$1 AND "workspaceId"=$2`, [userId, workspaceId]);
      if (mode === "ordinary-stop") {
        runId = await seedWorkRun(pool, { userId, workspaceId, issueId: fixtureIssue, agentId, status: "queued" });
        await pool.query(
          `UPDATE agent_runs SET "deviceId"=$2,"deviceRepoId"=$3,"stopRequestedAt"=now() WHERE id=$1`,
          [runId, deviceId, repoId],
        );
      }
      if (mode === "retry") {
        const live = await store.read(userId, initial.task.id);
        assert.equal(live.task.status, "running");
        assert.equal(live.task.attemptId, state.task.attemptId);
        assert.equal(live.attempts.find(attempt => attempt.id === live.task.attemptId)?.runId, queued.runId);
      }
      const path = `${origin}/mikka/v1/devices/${deviceId}/runs/${runId}/claim`;
      // Reach the Factory fence using the current daemon's local recovery capability.
      const claimOptions = { method: "POST", headers: { ...deviceHeaders, [SKILL_ARTIFACT_HEADER]: "1", [RECOVERY_WORKTREE_HEADER]: "1" } };
      let response;
      if (mode === "race") {
        const workspace = factoryResourceWorkspace(pool);
        const { pending, blocked } = await workspace(userId, state.task.id, () => withPoolTransaction(pool, async tx => {
          await store.apply(
            userId,
            bind(state.task),
            randomUUID(),
            {
              action: "cancel",
              reason: "Task lock precedes concurrent HTTP claim",
            },
            tx,
          );
          const pending = fetch(path, claimOptions);
          const blocker = (await tx.query("SELECT pg_backend_pid() AS pid"))
            .rows[0].pid;
          let blocked = false;
          for (let poll = 0; poll < 100 && !blocked; poll++) {
            blocked = (
              await pool.query(
                "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1::int=ANY(pg_blocking_pids(pid))) AS blocked",
                [blocker],
              )
            ).rows[0].blocked;
            if (!blocked)
              await new Promise((resolve) => setTimeout(resolve, 20));
          }
          // Release the held task lock before awaiting the competing HTTP handler.
          return { pending, blocked };
        }));
        response = await pending;
        assert.equal(blocked, true);
      } else response = await fetch(path, claimOptions);
      const allowed = ["allowed", "selected-allowed"].includes(mode);
      assert.equal(response.status, allowed ? 200 : 409);
      const body = await response.json();
      const receipts = (await pool.query(`SELECT receipt FROM improvement_skill_receipts WHERE "runId"=$1`, [runId])).rows;
      const tokens = (
        await pool.query(
          `SELECT count(*)::int AS n FROM run_tokens WHERE "runId"=$1`,
          [runId],
        )
      ).rows[0].n;
      if (!allowed) {
        // A policy/FK failure must not satisfy a Factory rejection case.
        const error = mode === "access-revoked"
          ? "The task is no longer available to this thread."
          : ["cancel", "revoke", "ordinary-stop", "selected-cancel"].includes(mode)
            ? "Run is not queued for this device."
            : "Run is no longer queued for this device.";
        assert.deepEqual({ error: body.error, code: body.code }, {
          error,
          code: mode === "access-revoked" ? "issue_unavailable" : undefined,
        });
        assert.equal(body.skillReceipt, undefined);
        assert.equal(body.skills, undefined);
        assert.equal(receipts.length, 0);
        assert.equal(Object.hasOwn(body, "mcp"), false);
        assert.equal(body.prompt, undefined);
        assert.equal(tokens, 0);
        const run = await pool.query('SELECT status FROM agent_runs WHERE id=$1', [runId]);
        assert.equal(run.rows[0].status, "queued");
      } else {
        assert.equal(tokens, 1);
        if (mode === "selected-allowed") {
          const receipt = skillAssignmentReceiptSchema.parse(body.skillReceipt);
          assert.equal(receipts.length, 1);
          assert.deepEqual(receipt, receipts[0].receipt);
          assert.partialDeepStrictEqual(receipt, { runId, issueId: fixtureIssue, agentId, repoId, deviceId, leaseExpiresAt: body.leaseExpiresAt, artifact: BASELINE_ARTIFACT });
          assert.equal(body.skills.length, 1);
        } else {
          assert.equal(receipts.length, 0);
          assert.equal(body.skillReceipt, undefined);
        }
      }
      evidence.push({ mode, status: response.status, tokens, receipts: receipts.length });
    }
    t.diagnostic(JSON.stringify({
      layer:
        "real HTTP and isolated PG; no actual daemon/provider bootstrap",
      evidence,
    }));
  } finally {
    await cleanup();
  }
});

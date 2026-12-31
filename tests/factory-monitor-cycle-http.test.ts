import { seedFixtureWorkspace } from "./helpers/task-workspace";
import { factoryHttpRuntime } from "./helpers/factory-resource-boundary";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import test from "node:test";
import type { FactoryTask } from "../lib/factory/store";

test(
  "real isolated HTTP: retired stages and routes are unavailable, review retry respects owner/revision/stop/access boundaries",
  {
    skip: process.env.FACTORY_CYCLE_LOCAL_HTTP !== "1",
    timeout: 120000,
  },
  async t => {
    const origin = new URL(process.env.FACTORY_CYCLE_HTTP_ORIGIN!);
    const target = new URL(process.env.FACTORY_CYCLE_TEST_URL!);
    assert.equal(origin.protocol, "http:");
    assert.ok(["localhost", "127.0.0.1"].includes(origin.hostname));
    assert.equal(target.hostname, "127.0.0.1");
    assert.equal(target.pathname, "/mikka_e2e");
    if (process.env.CI === "true" && process.env.GITHUB_ACTIONS === "true") {
      assert.equal(target.toString(), process.env.E2E_DATABASE_URL);
      assert.equal(target.username, "e2e");
    } else assert.equal(target.username, "factorycycle192");
    assert.equal(process.env.MIKKA_DATABASE_URL, target.toString());
    assert.equal(origin.origin, process.env.BETTER_AUTH_URL);
    const { pool, store, requests, client } = await factoryHttpRuntime(t);
    const owner = client(),
      other = client(),
      anonymous = client();
    const password = randomBytes(32).toString("base64url");
    const control = (
      task: FactoryTask,
      action = "retry",
      eventId = randomUUID(),
    ) => ({
      binding: { taskId: task.id, revision: task.revision },
      eventId,
      action,
      reason: "Isolated review control fixture",
    });
    const path = (task: FactoryTask) => `/api/factory/tasks/${task.id}`;
    {
      const signup = await owner("/api/auth/sign-up/email", "POST", {
        email: `cycle-${randomUUID()}@example.invalid`,
        password,
        name: "Cycle fixture",
      });
      assert.equal(signup.status, 200);
      const otherSignup = await other("/api/auth/sign-up/email", "POST", {
        email: `cycle-other-${randomUUID()}@example.invalid`,
        password,
        name: "Other fixture",
      });
      assert.equal(otherSignup.status, 200);
      const ownerId = signup.body.user.id as string;
      const workspaceId = await seedFixtureWorkspace(pool, ownerId);
      const { seedWorkRun } = await import("./support/workspace-admin-db");
      const agentId = randomUUID();
      await pool.query(
        `INSERT INTO agents (id,"userId",name,harness) VALUES ($1,$2,'HTTP cycle fixture','codex')`,
        [agentId, ownerId],
      );
      const fixture = async () => {
        const issueId = randomUUID(),
          sourceId = randomUUID(),
          candidateId = randomUUID();
        await pool.query(
          `INSERT INTO issues (id,"userId","workspaceId","ownershipState",scope,title,content,status,priority) VALUES ($1,$2,$3,'bound','workspace','HTTP cycle fixture','{}','todo','normal')`,
          [issueId, ownerId, workspaceId],
        );
        await pool.query(
          `INSERT INTO coordinator_events (id,"userId","issueId","deliveredAt",kind,"dedupeKey",payload) VALUES ($1,$2,$4,now(),'user_message',$3,'{"text":"fixture"}')`,
          [sourceId, ownerId, sourceId, issueId],
        );
        const routed = await store.route(ownerId, {
          issueId,
          sourceEventId: sourceId,
          eventId: randomUUID(),
          rationale: "Explicit HTTP fixture",
        });
        const runId = await seedWorkRun(pool, { userId: ownerId, workspaceId, issueId, agentId, status: "succeeded" });
        await pool.query(`UPDATE agent_runs SET "sessionId"='review-http-fixture' WHERE id=$1`, [runId]);
        await pool.query(
          `INSERT INTO factory_candidates (id,"taskId",sha,repository,environment,scope,"runId") VALUES ($1,$2,$3,'alexj11324/Mikka','isolated-http-fixture','fixture only',$4)`,
          [candidateId, routed.task.id, "a".repeat(40), runId],
        );
        await pool.query(
          `UPDATE factory_attempts SET stage=$2,status='passed',"candidateId"=$3,"runId"=$4,"sessionId"='review-http-fixture',output=jsonb_build_object('requestEpoch',$5::text),evidence='[{"review":true}]',"finishedAt"=now() WHERE id=$1`,
          [routed.task.attemptId, "review", candidateId, runId, sourceId],
        );
        await pool.query(
          `UPDATE factory_tasks SET stage=$2,status='passed',"candidateId"=$3 WHERE id=$1`,
          [routed.task.id, "review", candidateId],
        );
        return (await store.read(ownerId, routed.task.id)).task;
      };
      const task = await fixture(),
        request = control(task);
      const original = (
        await pool.query(
          `SELECT row_to_json(a) AS value FROM factory_attempts a WHERE id=$1`,
          [task.attemptId],
        )
      ).rows[0].value;
      assert.equal((await anonymous(path(task), "POST", request)).status, 401);
      assert.equal(
        (
          await anonymous(path(task), "POST", request, {
            authorization: "Bearer fixture-worker-token",
          })
        ).status,
        401,
      );
      assert.equal((await other(path(task), "POST", request)).status, 404);
      assert.equal(
        (
          await owner(path(task), "POST", {
            ...request,
            binding: { ...request.binding, revision: request.binding.revision + 1 },
          })
        ).status,
        409,
      );
      assert.equal(
        (await pool.query('SELECT revision FROM factory_tasks WHERE id=$1', [task.id])).rows[0].revision,
        task.revision,
        "a mismatched revision must leave the task unchanged",
      );
      const history = await owner(path(task));
      assert.equal(history.status, 200);
      assert.equal(history.body.task.candidateId, task.candidateId);
      assert.deepEqual(history.body.attempts[0].evidence, [{ review: true }]);
      for (const retry of [request, request, control(task)]) {
        const denied = await owner(path(task), "POST", retry);
        assert.equal(denied.status, 409);
        assert.equal(denied.body.error, "factoryTransition");
      }
      assert.deepEqual((await owner(path(task))).body, history.body);
      assert.equal(
        (await pool.query('SELECT count(*)::int AS n FROM factory_attempts WHERE "taskId"=$1', [task.id])).rows[0].n,
        1,
      );
      assert.deepEqual(
        (
          await pool.query(
            `SELECT row_to_json(a) AS value FROM factory_attempts a WHERE id=$1`,
            [task.attemptId],
          )
        ).rows[0].value,
        original,
      );
      assert.equal(
        (
          await owner(path(task), "POST", {
            ...control(task),
            action: "finish",
            status: "passed",
          })
        ).status,
        422,
      );
      for (const action of ["cancel", "revoke"]) {
        const fresh = await fixture(),
          cycle = control(fresh);
        const result = await owner(path(fresh), "POST", control(fresh, action));
        assert.equal(result.status, 200);
        assert.equal(result.body.task.status, action === "cancel" ? "cancelled" : "revoked");
        assert.deepEqual(result.body.attempts[0].evidence, [{ review: true }]);
        const denied = await owner(path(fresh), "POST", cycle);
        assert.equal(denied.status, 409);
        assert.equal(denied.body.error, "factoryStopped");
      }
      const revoked = await fixture(),
        cycle = control(revoked);
      assert.equal((await owner(path(revoked))).status, 200);
      await pool.query(`UPDATE mikka_workspace_members SET status='suspended' WHERE "userId"=$1 AND "workspaceId"=$2`, [ownerId, workspaceId]);
      assert.equal((await owner(path(revoked), "POST", cycle)).status, 404);
      assert.equal((await other(path(revoked), "POST", cycle)).status, 404);
      await pool.query(`UPDATE mikka_workspace_members SET status='active' WHERE "userId"=$1 AND "workspaceId"=$2`, [ownerId, workspaceId]);
      const deleted = await fixture();
      await pool.query(
        `UPDATE issues SET content='{"attrs":{"mikka":{"deletedAt":"2026-10-25T00:00:00Z"}}}' WHERE id=$1`,
        [deleted.issueId],
      );
      assert.equal(
        (await owner(path(deleted), "POST", control(deleted))).status,
        404,
      );
      const blocked = await fixture();
      await pool.query("UPDATE factory_tasks SET status='blocked' WHERE id=$1", [blocked.id]);
      await pool.query(`UPDATE factory_attempts SET status='blocked',"runId"=NULL,"sessionId"=NULL,evidence='[]' WHERE id=$1`, [blocked.attemptId]);
      const retry = control(blocked);
      const retried = await owner(path(blocked), "POST", retry);
      assert.equal(retried.status, 200);
      assert.equal(retried.body.task.stage, "review");
      assert.equal(retried.body.task.status, "pending");
      assert.equal(retried.body.task.candidateId, blocked.candidateId);
      assert.equal(retried.body.attempts.length, 2);
      assert.deepEqual((await owner(path(blocked), "POST", retry)).body, retried.body);
      const retired = await fixture();
      await pool.query("UPDATE factory_tasks SET stage='monitor' WHERE id=$1", [retired.id]);
      await pool.query("UPDATE factory_attempts SET stage='monitor' WHERE id=$1", [retired.attemptId]);
      assert.equal((await owner(path(retired))).status, 404);
      for (const action of ["retry", "cancel", "revoke"]) {
        const denied = await owner(path(retired), "POST", control(retired, action));
        assert.equal(denied.status, 404);
        assert.equal(denied.body.error, "factoryNotFound");
      }
      const retiredLinks = `/api/factory/monitor-incidents/${randomUUID()}/links`;
      assert.equal((await owner(retiredLinks, "OPTIONS")).status, 404);
      assert.equal((await owner(retiredLinks)).status, 404);
      assert.equal((await owner(retiredLinks, "POST", {})).status, 404);
      assert.equal((await owner(path(task))).status, 200);
      assert.equal((await owner("/api/auth/sign-out", "POST", {})).status, 200);
      assert.equal((await owner(path(task))).status, 401);
      const evidenceDir = process.env.FACTORY_CYCLE_EVIDENCE_DIR;
      if (evidenceDir) {
        await mkdir(evidenceDir, { recursive: true });
        await writeFile(
          `${evidenceDir}/http-evidence.json`,
          JSON.stringify(
            {
              fixture: true,
              environment: "isolated built HTTP server + disposable PG17",
              requests,
              checked: [
                "candidate retained",
                "no new attempt",
                "passed review unchanged",
                "passed review retry and replay refused",
                "unstarted review retried once",
                "stale binding",
                "owner",
                "no worker bearer bypass",
                "cancel",
                "revoke",
                "live access revoked",
                "deleted",
                "retired task rejected",
                "retired GET and POST routes absent",
                "signout",
              ],
            },
            null,
            2,
          ),
        );
      }
      console.log(
        `Passed ${requests.length} isolated HTTP requests; fixture state only, no Preview/Harness claim`,
      );
    }
  },
);

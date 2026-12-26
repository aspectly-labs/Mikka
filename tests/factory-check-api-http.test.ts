import { randomUUID } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import { factoryBinding as bind } from "../lib/factory/contract";
import { factoryClaimFixture, factoryResourceWorkspace } from "./helpers/factory-resource-boundary";

test("Factory review pins a read-only SHA without inheriting a command and keeps its completion receipt", async t => {
  const { pool, userId, workspaceId, deviceId, agentId, repoId, store, dispatcher, createIssue, headers, deviceHeaders, origin, cleanup } =
    await factoryClaimFixture(t);
  try {
    const { reconcileFactoryCheck } = await import("../lib/factory/reconcile-check");
    const { createFactoryReconciler } = await import("../lib/factory/reconcile");
    const { addFactoryVisualEvidence, addFactoryPublicationEvidence } = await import("./helpers/factory-visual-evidence");
    const { seedWorkRun } = await import("./support/workspace-admin-db");
    const { issueId, sourceEventId } = await createIssue();
    const initial = await store.route(userId, {
      issueId,
      sourceEventId,
      eventId: randomUUID(),
      rationale: "Explicit CI fixture",
    });
    const implement = await dispatcher(userId, {
      binding: bind(initial.task),
      agentId,
      deviceRepoId: repoId,
    });
    const sha = "3".repeat(40);
    await pool.query(
      `UPDATE agent_runs SET status='succeeded',"startedAt"=now()-interval '1 second',"stopReason"='submitted',"sessionId"=$2,report=$3,"finishedAt"=now() WHERE id=$1`,
      [
        implement.runId,
        `fixture-execute-${randomUUID()}`,
        JSON.stringify({
          summary: "Completed implementation", filesChanged: [], openQuestions: [], nextStep: null,
          verify: { status: "passed" },
          publish: { commit: sha, pushed: true, branch: "mikka/fixture", remote: "origin" },
        }),
      ],
    );
    await addFactoryVisualEvidence(pool, implement.runId);
    const reconcile = createFactoryReconciler(pool, store, undefined, {
      review: reconcileFactoryCheck,
      verify: reconcileFactoryCheck,
    }, null, undefined, factoryResourceWorkspace(pool));
    await reconcile(userId);
    let state = await store.read(userId, initial.task.id);
    await addFactoryPublicationEvidence(pool, initial.task.id);
    assert.equal(state.task.stage, "review");
    const review = await dispatcher(userId, {
      binding: bind(state.task),
      agentId,
      deviceRepoId: repoId,
    });
    const claimPath = `${origin}/mikka/v1/devices/${deviceId}/runs/${review.runId}/claim`;
    assert.equal((await fetch(claimPath, { method: "POST", headers })).status, 401);
    await pool.query(
      `UPDATE device_repos SET "verifyCommand"='changed after dispatch' WHERE id=$1`,
      [repoId],
    );
    const claim = await fetch(claimPath, { method: "POST", headers: deviceHeaders });
    const assignment = await claim.json();
    // Only reviewed constants may enter a failed assertion; a successful
    // response contains a real MCP token and must never be dumped wholesale.
    const denialCategories = new Map([
      ["daemonUpgradeRequired", "daemon_upgrade_required"],
      ["Agent policy unavailable.", "agent_policy_unavailable"],
      ["Repository or execution harness unavailable.", "execution_harness_unavailable"],
      ["Run approval capability unavailable.", "approval_capability_unavailable"],
      ["Run is no longer queued for this device.", "factory_claim_unavailable"],
      ["Frozen execution policy is no longer permitted.", "frozen_policy_unavailable"],
      ["Run access changed before claim response.", "response_access_changed"],
      ["issue_unavailable", "publication_issue_unavailable"],
      ["publication_mismatch", "publication_mismatch"],
      ["workerCapabilityRequired", "skill_capability_required"],
    ]);
    const denialCategory = claim.status === 200 ? "none"
      : denialCategories.get(assignment?.code) ?? denialCategories.get(assignment?.error) ?? "other_claim_denial";
    assert.equal(claim.status, 200, `Factory check claim: ${denialCategory}`);
    // A failed assertion must not print the real MCP credential in the response.
    assert.deepEqual({
      baseBranch: assignment.baseBranch,
      kind: assignment.kind,
      verifyCommand: assignment.verifyCommand,
      factoryCheck: assignment.factoryCheck,
      policy: { readOnly: assignment.policy?.readOnly },
    }, {
      baseBranch: sha,
      kind: "acceptance",
      verifyCommand: undefined,
      factoryCheck: { stage: "review", reportOnly: true, inferCommand: false },
      policy: { readOnly: true },
    });
    assert.equal(assignment.resumeSessionId, undefined);
    assert.equal(assignment.continuesRunId, undefined);
    assert.equal((await fetch(claimPath, { method: "POST", headers: deviceHeaders })).status, 409);
    const sessionId = `fixture-review-${randomUUID()}`;
    const reportHeaders = { ...deviceHeaders, "content-type": "application/json" };
    const runPath = `${origin}/mikka/v1/runs/${review.runId}`;
    assert.equal((await fetch(runPath, {
      method: "PATCH", headers: reportHeaders, body: JSON.stringify({ state: "running", sessionId }),
    })).status, 204);
    const report = {
      summary: "Explicit CI fixture",
      filesChanged: [],
      openQuestions: [],
      nextStep: null,
      verify: {
        status: "passed",
        command: "node acceptance.mjs",
        output: "CI fixture",
        exitCode: 0,
        signal: null,
        timedOut: false,
      },
      check: { sha, readOnly: true },
      criteria: [
        {
          text: "Explicit fixture criterion",
          passed: true,
          evidence: "CI fixture evidence",
        },
      ],
    };
    assert.equal((await fetch(`${runPath}/complete`, {
      method: "POST", headers: reportHeaders, body: JSON.stringify({ stopReason: "submitted", report }),
    })).status, 204);
    // Terminal identity cannot be overwritten by an out-of-order live patch.
    assert.equal((await fetch(runPath, {
      method: "PATCH", headers: reportHeaders, body: JSON.stringify({ state: "running", sessionId: "wrong-late-session" }),
    })).status, 204);
    const { rows: [persisted] } = await pool.query(
      `SELECT "sessionId", status, report FROM agent_runs WHERE id=$1`, [review.runId],
    );
    assert.equal(persisted.sessionId, sessionId);
    assert.equal(persisted.status, "succeeded");
    assert.deepEqual(persisted.report.check, { sha, readOnly: true });
    assert.equal(persisted.report.verify.exitCode, 0);
    await reconcile(userId);
    state = await store.read(userId, state.task.id);
    assert.equal(state.task.route.flowVersion, 2);
    assert.equal(state.task.stage, "approval");
    assert.equal(state.task.status, "pending");
    assert.deepEqual(state.attempts.map(({ stage }) => stage), ["execute", "review", "approval"]);
    // Historical lease retries must not turn a strict question continuation
    // into an ordinary claim that could start a fresh Harness session.
    const strictRun = await seedWorkRun(pool, { userId, workspaceId, issueId, agentId, status: "failed" });
    const retryRun = randomUUID(), nestedRetry = randomUUID();
    await pool.query(
      `UPDATE agent_runs SET "questionContinuation"=$2 WHERE id=$1`,
      [strictRun, JSON.stringify({ originSessionId: "strict-fixture-session" })],
    );
    for (const [id, parent] of [
      [retryRun, strictRun],
      [nestedRetry, retryRun],
    ]) {
      await pool.query(
        `INSERT INTO agent_runs (id,"userId","issueId","agentId","deviceId","deviceRepoId","workspaceId",thread_id,status,"retryOf")
         SELECT $1,"userId","issueId","agentId",$2,$3,"workspaceId",thread_id,'queued',id FROM agent_runs WHERE id=$4`,
        [id, deviceId, repoId, parent],
      );
    }
    for (const id of [retryRun, nestedRetry]) {
      const retry = await fetch(`${origin}/mikka/v1/devices/${deviceId}/runs/${id}/claim`, {
        method: "POST", headers: deviceHeaders,
      });
      assert.equal(retry.status, 409);
      const tokens = await pool.query('SELECT count(*)::int AS n FROM run_tokens WHERE "runId"=$1', [id]);
      assert.equal(tokens.rows[0].n, 0);
      const result = await pool.query('SELECT status,"stopReason" FROM agent_runs WHERE id=$1', [id]);
      assert.deepEqual(result.rows[0], { status: "failed", stopReason: "blocked" });
    }
    t.diagnostic(JSON.stringify({
      layer: "HTTP and disposable PostgreSQL with synthetic agent evidence",
      issueId,
      taskId: state.task.id,
      runId: review.runId,
      sessionId,
      candidateId: state.task.candidateId,
      sha,
      stage: state.task.stage,
    }));
  } finally {
    await cleanup();
  }
});

// The isolated PG suite runs the registered tool, step, runtime, store and decision code.
import assert from "node:assert/strict";
import { mock, type TestContext } from "node:test";
import { createHash, randomUUID } from "node:crypto";
import type { DecisionExecution } from "../../lib/coordinator/decide";
import type { Pool } from "pg";
import type { FactorySnapshot } from "../../lib/factory/store";
import type { FactoryCheckRecoveryDependencies } from "../../lib/factory/check-recovery";
import { factoryBinding } from "../../lib/factory/dispatch";
import { makeSnapshot } from "../../lib/agent-kit/definition";
import { DEFAULT_AGENT_DEFINITION } from "../../lib/agent-kit/builtin";
import { NativeCoordinatorError } from "../../lib/coordinator/native-store";
import type { AgentExecution } from "../../lib/agent-kit/store";

export async function exerciseFactoryRecoveryEntry(
  t: TestContext,
  fixture: {
    db: Pool;
    /** The person's Coordinator bot row, which the review's factory task belongs to. */
    botId: string;
    failedReview: (options?: { requiresVisual: boolean }) => Promise<{ snapshot: FactorySnapshot; runId: string }>;
    state: (taskId: string) => Promise<FactorySnapshot>;
    modelInvoke: NonNullable<FactoryCheckRecoveryDependencies["invoke"]>;
    callCount: () => number;
    chooseRepair: () => void;
    latestRequest: () => unknown;
  },
) {
  const { db } = fixture;
  const { pool: applicationPool } = await import("../../lib/db");
  const { workspacePool } = await import("../../lib/workspace-db");
  assert.equal(applicationPool.options.connectionString, db.options.connectionString,
    "registered recovery uses the caller's real isolated APP request scope");
  assert.equal(workspacePool.options.connectionString, db.options.connectionString,
    "registered recovery uses the same real isolated Workspace authority");
  let revoked = false,
    guardCalls = 0,
    runtimeCalls = 0;
  const unused = async () => {
    throw Error("Unexpected offline fixture operation");
  };
  const handles: { restore: () => void }[] = [];
  const stub = (path: string, namedExports: Record<string, unknown>) =>
    handles.push(
      mock.module(new URL(path, import.meta.url).href, { namedExports }),
    );
  const flags = [
    "MIKKA_FACTORY_ROUTING_ENABLED",
    "MIKKA_FACTORY_LIFECYCLE_ENABLED",
  ] as const;
  const previous = flags.map((key) => process.env[key]);
  try {
    for (const key of flags) process.env[key] = "1";
    // The registered entry uses real APP scope, the Workspace membership lease,
    // and canonical full-reader task visibility. Only unrelated host/transport
    // boundaries below are isolated from this offline fixture.
    stub("../../lib/agent-runs.ts", {
      addRunMessage: unused,
      queueRun: unused,
      queueFactoryRun: unused,
      readRun: unused,
      requestRunStop: unused,
      visibleRuns: unused,
    });
    stub("../../lib/coordinator/native.ts", {
      nativeCoordinatorStore: {
        assertToolActive: async (
          user: string,
          holder: string,
          turn: string,
          call: string,
        ) => {
          guardCalls++;
          assert.deepEqual(
            [user, holder, turn, call],
            ["owner", "fixture-holder", "fixture-turn", "fixture-native-call"],
          );
          if (revoked)
            throw new NativeCoordinatorError(
              409,
              "coordinatorExpiredOrLeaseLost",
            );
        },
      },
    });
    stub("../../lib/coordinator/store.ts", { editMemory: unused });
    stub("../../lib/device-link.ts", { DEVICE_ONLINE_WINDOW_MS: 60000 });
    stub("../../lib/search/index.ts", { webSearch: unused });
    stub("../../lib/composio.ts", { runComposioAction: unused });
    // Recovery exercises its real entry/runtime, never unrelated GitHub issue reads.
    stub("../../lib/github/user-access.ts", { readAuthorizedIssue: unused });
    stub("../../lib/pending-action-store.ts", { writeAccountAction: unused });
    stub("../../lib/telegram/client.ts", { postTelegramText: unused });
    stub("../../lib/attention/store.ts", {
      recordDecision: unused,
    });
    stub("../../lib/composio-actions.ts", {
      createComposioAITools: () => ({}),
      createGoogleAITools: () => ({}),
    });
    stub("../../workflows/coordinator/agent-kit-steps.ts", {
      beforeAgentTool: async () => {},
      afterAgentTool: async () => {},
    });
    const actual = await import("../../lib/factory/runtime");
    stub("../../lib/factory/runtime.ts", {
      ...actual,
      factoryRuntimeForBot: (botId: string | null) => {
        runtimeCalls++;
        return actual.factoryRuntimeForBot(
          botId,
          undefined,
          undefined,
          undefined,
          undefined,
          { invoke: (...args) => {
            assert.equal(applicationPool.totalCount - applicationPool.idleCount, 0,
              "registered recovery releases its actual APP client before invoking the model");
            return fixture.modelInvoke(...args);
          } },
        );
      },
    });
    const registry = await import("../../workflows/coordinator/tools");
    const scope = {
      holder: "fixture-holder",
      turnId: "fixture-turn",
      callId: "fixture-native-call",
    };
    const execution: AgentExecution = {
      id: randomUUID(),
      status: "running",
      snapshot: makeSnapshot(
        randomUUID(),
        1,
        { ...DEFAULT_AGENT_DEFINITION, tools: ["recover_factory_check"] },
        "Synthetic offline host",
        { harness: "ai_sdk", model: "synthetic-planning-fixture" },
      ),
    };
    const tools = registry.coordinatorTools("owner", fixture.botId, scope, {
      execution,
    });
    assert.deepEqual(Object.keys(tools), ["recover_factory_check"]);
    const call = {
      toolCallId: "fixture-sdk-context",
      messages: [],
      context: {},
    };
    await t.test("registered recovery sends the original text and replays the decision", async () => {
      const { snapshot, runId } = await fixture.failedReview();
      const input = { binding: factoryBinding(snapshot.task) };
      const count = fixture.callCount();
      fixture.chooseRepair();
      const action = await tools.recover_factory_check.execute!(input, call);
      const result = await fixture.state(snapshot.task.id);
      assert.ok(action && typeof action === "object" && "binding" in action && "readTask" in action, JSON.stringify(action));
      assert.deepEqual(action.binding, factoryBinding(result.task));
      assert.deepEqual(action.readTask, { tool: "get_factory_task", input: { taskId: result.task.id } });
      assert.equal("attempts" in action, false, "the registered tool returns a public action receipt");
      assert.equal(result.task.stage, "execute");
      assert.equal(result.task.status, "pending");
      assert.equal(result.task.candidateId, null);
      const receipt = result.attempts.find(a => a.id === result.task.attemptId)!.output.recovery as {
        sdkToolCallId: string; execution: DecisionExecution; imageSources: unknown[];
      };
      assert.equal(receipt.sdkToolCallId, call.toolCallId);
      assert.equal(receipt.execution.vision, "no-image-input");
      assert.deepEqual(receipt.execution.imageDigests, []);
      assert.deepEqual(receipt.imageSources, []);
      assert.equal(fixture.callCount(), count + 1);
      const request = fixture.latestRequest() as { input: { content: { type: string; text: string }[] }[] };
      assert.equal(receipt.execution.requestDigest, createHash("sha256").update(JSON.stringify(request)).digest("hex"));
      const parts = request.input[0].content;
      assert.deepEqual(parts.map(part => part.type), ["input_text"]);
      const { hostObservation } = JSON.parse(parts[0].text);
      assert.equal(hostObservation.runId, runId);
      assert.deepEqual(hostObservation.imageSources, []);
      assert.deepEqual(
        await tools.recover_factory_check.execute!(input, { ...call, toolCallId: "fixture-replay-context" }),
        action,
      );
      assert.deepEqual(await fixture.state(snapshot.task.id), result);
      assert.equal(fixture.callCount(), count + 1);
    });
    await t.test("registered recovery leaves a required visual judgment pending before reservation", async () => {
      const { snapshot } = await fixture.failedReview({ requiresVisual: true });
      const binding = factoryBinding(snapshot.task);
      const count = fixture.callCount();
      const previousRequest = fixture.latestRequest();
      assert.deepEqual(await tools.recover_factory_check.execute!({ binding }, call), {
        pending: true, reason: "visual_evidence_unavailable", binding,
      });
      assert.equal(fixture.callCount(), count);
      assert.equal(fixture.latestRequest(), previousRequest);
      const { rows: [task] } = await db.query(
        `SELECT t.revision,t.status,EXISTS(SELECT 1 FROM factory_events e WHERE e."taskId"=t.id
          AND e.request->>'kind'='factory_check_recovery_invocation') AS reserved
          FROM factory_tasks t WHERE t.id=$1`, [snapshot.task.id],
      );
      assert.deepEqual(task, { revision: snapshot.task.revision, status: snapshot.task.status, reserved: false });
    });
    await t.test(
      "registered recovery rejects suspended Workspace membership without model or task effects",
      async () => {
        const { snapshot } = await fixture.failedReview();
        const count = fixture.callCount();
        const { rows: [bot] } = await db.query<{ workspaceId: string }>(
          'SELECT "workspaceId" FROM bots WHERE id=$1 AND "ownerId"=$2',
          [fixture.botId, "owner"],
        );
        assert.ok(bot?.workspaceId);
        const taskState = async () => (await db.query(
          'SELECT to_jsonb(t) AS value FROM factory_tasks t WHERE id=$1',
          [snapshot.task.id],
        )).rows[0].value;
        const before = await taskState();
        await db.query('UPDATE mikka_workspace_members SET status=\'suspended\' WHERE "workspaceId"=$1 AND "userId"=$2',
          [bot.workspaceId, "owner"]);
        try {
          assert.deepEqual(await tools.recover_factory_check.execute!(
            { binding: factoryBinding(snapshot.task) }, call,
          ), { error: "factoryNotFound" });
          assert.equal(fixture.callCount(), count);
          assert.deepEqual(await taskState(), before);
        } finally {
          await db.query('UPDATE mikka_workspace_members SET status=\'active\' WHERE "workspaceId"=$1 AND "userId"=$2',
            [bot.workspaceId, "owner"]);
        }
      },
    );
    await t.test(
      "real recovery step rechecks native scope before resolving runtime or model",
      async () => {
        const { snapshot } = await fixture.failedReview(),
          before = runtimeCalls,
          count = fixture.callCount(),
          guards = guardCalls;
        revoked = true;
        try {
          await assert.rejects(
            tools.recover_factory_check.execute!(
              { binding: factoryBinding(snapshot.task) },
              call,
            ) as Promise<unknown>,
            /coordinatorExpiredOrLeaseLost/,
          );
        } finally {
          revoked = false;
        }
        assert.equal(guardCalls, guards + 1);
        assert.equal(runtimeCalls, before);
        assert.equal(fixture.callCount(), count);
      },
    );
  } finally {
    for (const handle of handles.reverse()) handle.restore();
    flags.forEach((key, i) => {
      if (previous[i] === undefined) delete process.env[key];
      else process.env[key] = previous[i];
    });
  }
}

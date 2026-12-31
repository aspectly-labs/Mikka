import { builtinGateway } from '../../builtin-gateway/runtime';
import { coordinatorWakeTransport } from '../../coordinator/wake-after-commit';
import { factoryTestLifecycle } from "../../../tests/helpers/factory-test-authority";
import { ALLOWED_MODEL, codexWithModel, refreshAllowedModelQuota, seedAllowedModel } from '../../../tests/support/allowed-model';
import { seedWorkerAssignments } from '../../../tests/support/worker-routing';
import { templateModelsFixture } from '../../../tests/support/template-models';
import { seedFixtureWorkspace } from '../../../tests/helpers/task-workspace';
import { bindFixtureWorkspaceDatabase, withFixtureAppDatabase } from '../../../tests/helpers/workspace-database';
import { bindFactoryQuestionsWorkspace, factoryTaskWorkspaceBoundary, withFactoryBackgroundWorkspace } from '../background-workspace';
import { seedRunProjectResources } from '../../../tests/helpers/run-project-resources';
import { isolatedPostgresURL } from "../../../tests/helpers/isolated-postgres.mjs";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";
import { Pool, type PoolClient } from "pg";
import { queueLocalQuestionContinuation } from "./queue-local-continuation";
import { orderMigrations } from "../../../scripts/migration-order.mjs";
import { FactoryError } from "../contract";
import { factoryEventId } from "../event-id";
import { handleFactory } from "../http";
import { questionFingerprint } from "./contract";
import { ActionFailureError } from "../../action-error";
import { createFactoryStore } from "../store";
import { observePoolCommits } from "../../db/commit-effects";
import { readFactoryInput } from '../worker-input'
import { createFactoryDispatch, factoryBinding } from "../dispatch";
import { withPoolTransaction } from "../../db/pool-transaction";
import { createFactoryClaim } from "../claim";
import { advanceFactoryRequest } from "../request-epoch";
import { queueFactoryRun } from "../../agent-runs";
import { overrideDeploymentSwitch } from "../../deployment-switches";
import { authorizeFactoryDevice, resourceBoundFactoryDispatch, seedFactoryDevice } from "../../../tests/helpers/factory-resource-boundary";
import { createFactoryQuestions } from "./store";
import type { QuestionHost } from "./resume";
import { threadQuestionStates } from "../../issue-thread-questions";
import { readRunChain } from "../../threads/read";
import { createFactoryReconciler } from "../reconcile";
import { lostRunOutcome } from "../../run-retry";
import { prepareCloudQuestionRecovery, queueCloudQuestionContinuation } from "./queue-continuation";
import { questionExecutionContinuation } from "./execution-continuation";
import { remoteKey } from '@mikka/protocol/repository';
import { resolveAgentProfileDispatch } from '../agent-profile';
import { bindAgentToConnection } from '../../model-dispatch';
import { botWorkspacePath } from '../../computer/bot-workspace';
import { queueCloudRun } from '../../computer/queue-run';
import { claimCloudRun } from '../../computer/claim';
import { SubscriptionService } from '../../subscription-service';
import { blockQuestionRetry } from "./retry";
import { createSkillAssignments } from "../../self-improvement/assignments";
import { ImprovementError } from "../../self-improvement/contract";
import {
  BASELINE_ARTIFACT,
  BASELINE_MARKDOWN,
} from "../../self-improvement/builtin-skill";
import { disposableDatabase } from '../../../tests/helpers/e2e-target.mjs'

const local = process.env.FACTORY_QUESTION_TEST_URL;
const dbURL =
  local ??
  (disposableDatabase() ? process.env.E2E_DATABASE_URL : undefined);
if (dbURL) {
  const u = new URL(dbURL);
  assert.equal(u.hostname, "127.0.0.1");
  assert.ok(disposableDatabase(process.env, dbURL), "loopback *_e2e only");
  if (local) assert.equal(u.username, "factoryquestions192");
}
const rejects = (fn: () => Promise<unknown>, code: string) =>
  assert.rejects(
    fn,
    (e: unknown) => e instanceof FactoryError && e.code === code,
  );
test('cloud recovery preserves the cause when its machine lookup fails', async (t) => {
  const cause = Object.assign(new Error('fixture lookup failed'), { code: '08006' });
  const pool = new Pool();
  t.mock.method(pool, 'query', async () => { throw cause; });
  try {
    await assert.rejects(prepareCloudQuestionRecovery(pool, 'owner', { runId: randomUUID(), workspaceId: randomUUID() }), error => {
      assert.ok(error instanceof FactoryError);
      assert.equal(error.code, 'factoryQuestionContinuationUnavailable');
      assert.equal(error.cause, cause);
      return true;
    });
  } finally {
    await pool.end();
  }
});

test(
  "PG17 execution questions: durable waiting, exact facts/human source, one continuation, rollback and stop fences",
  { skip: !dbURL, timeout: 240000 },
  async (t) => {
    const previousWake = coordinatorWakeTransport.wake;
    coordinatorWakeTransport.wake = async () => undefined;
    t.after(() => { coordinatorWakeTransport.wake = previousWake; });
    overrideDeploymentSwitch('byos', true);
    t.after(() => overrideDeploymentSwitch('byos', undefined));
    const fixtureURL = await isolatedPostgresURL(dbURL!);
    const schema = `questions_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString: fixtureURL, max: 1 });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    const pool = new Pool({
      connectionString: fixtureURL,
      max: 12,
      options: `-c search_path=${schema}`,
    });
    const userId = "owner",
      sessionId = randomUUID();
    const authorize = async (owner: string, issue: string, tx: PoolClient) =>
      (
        await tx.query(
          `SELECT id FROM issues WHERE id=$1 AND "userId"=$2 AND content #>> '{attrs,mikka,deletedAt}' IS NULL FOR SHARE`,
          [issue, owner],
        )
      ).rowCount === 1;
    const evaluationRuns = new Map<string, string>();
    const make = (p: Pool, withSkills = true) => {
      observePoolCommits(p);
      const assignments = createSkillAssignments(
        p,
        authorize,
        async (_tx, owner, run, evaluationId) =>
          owner === userId && evaluationRuns.get(run.id) === evaluationId,
      );
      const store = createFactoryStore(p, authorize, null, factoryTestLifecycle);
      const dispatch = createFactoryDispatch(p, store,
        async (...args) => await queueLocalQuestionContinuation(...args) ?? queueFactoryRun(...args),
      );
      return {
        store,
        dispatch: resourceBoundFactoryDispatch(p, dispatch),
        assignments,
        questions: bindFactoryQuestionsWorkspace(p, createFactoryQuestions(
          p,
          store,
          dispatch,
          withSkills
            ? {
                lockOrigin: assignments.lockQuestion,
                continueQuestion: assignments.continueQuestion,
              }
            : undefined,
        ), null),
      };
    };
    const { store, dispatch, questions, assignments } = make(pool);
    const taskWorkspace = factoryTaskWorkspaceBoundary(pool, null);
    const reconcile = createFactoryReconciler(pool, store, questions, {}, null, undefined, taskWorkspace);
    const guard = createFactoryClaim(store, undefined, taskWorkspace);
    const claimRun = (user: string, device: string, id: string, lease: string) =>
      withFactoryBackgroundWorkspace(pool, user, { kind: 'run', id }, () => withPoolTransaction(pool, async tx => {
        const claim = await guard(tx, user, device, id);
        assert.equal(claim.requireSessionResume, true);
        const started = await tx.query(`UPDATE agent_runs SET status='preparing',"startedAt"=now(),"leaseExpiresAt"=$2
          WHERE id=$1 AND status='queued' AND "stopRequestedAt" IS NULL`, [id, lease]);
        assert.equal(started.rowCount, 1);
        return claim;
      }));
    const closeWorkspaceDatabase = await bindFixtureWorkspaceDatabase(pool);
    await withFixtureAppDatabase(pool, async () => {
      const dir = new URL("../../../drizzle/", import.meta.url);
      for (const name of orderMigrations(
        (await readdir(dir)).filter((n) => n.endsWith(".sql")),
      ))
        await pool.query(await readFile(new URL(name, dir), "utf8"));
      await pool.query(
        await readFile(
          new URL("20261029044006_factory_192_questions.sql", dir),
          "utf8",
        ),
      );
      await pool.query(
        `INSERT INTO "user" (id,name,email,"emailVerified","createdAt","updatedAt") VALUES ('owner','Fixture owner','questions@example.invalid',true,now(),now())`,
      );
      await pool.query(
        `INSERT INTO "session" (id,"userId",token,"expiresAt","createdAt","updatedAt") VALUES ($1,'owner',$2,now()+interval '1 hour',now(),now())`,
        [sessionId, `fixture-${randomUUID()}`],
      );
      const workspace = await seedFixtureWorkspace(pool, userId);
      const { deviceId, agentId, repoId } = await seedFactoryDevice(pool, userId, workspace, { configureWorkers: true });
      const fixture = async (
        kind: "context" | "decision" | "external" = "context",
        record = true,
        selectSkill: (runId: string, issueId: string) => Promise<unknown> = (
          runId,
        ) => assignments.selectBaseline(userId, runId),
        workspaceId = workspace,
      ) => {
        await refreshAllowedModelQuota(pool, userId, workspaceId);
        await pool.query('UPDATE devices SET "lastSeenAt"=now(),"sessionOpenedAt"=now(),"sessionClosedAt"=NULL WHERE id=$1', [deviceId]);
        const issueId = randomUUID(),
          eventId = randomUUID(),
          questionId = randomUUID();
        await pool.query(
          `INSERT INTO issues (id,"userId",title,content,status,priority,"workspaceId","ownershipState") VALUES ($1,'owner','Use existing HTTP API','{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Keep the existing public API"}]}]}','todo','normal',$2,'bound')`,
          [issueId, workspaceId],
        );
        await pool.query(
          `INSERT INTO coordinator_events (id,"userId",kind,"dedupeKey","issueId",payload) VALUES ($1,'owner','user_message',$2,$3,'{"text":"Keep the existing public API"}')`,
          [eventId, eventId, issueId],
        );
        let state = await store.route(userId, {
          issueId,
          eventId: randomUUID(),
          sourceEventId: eventId,
          rationale: "Explicit fixture",
        });
        // Freeze and bind the origin through the same dispatch consumer used
        // by its continuation. The stopped CLI hand-in below is synthetic.
        const dispatched = await dispatch(userId, {
          binding: {
            taskId: state.task.id,
            issueId,
            attemptId: state.task.attemptId,
            revision: state.task.revision,
            candidateId: state.task.candidateId,
          },
          agentId,
          deviceRepoId: repoId,
        });
        state = dispatched;
        const runId = dispatched.runId;
        await selectSkill(runId, issueId);
        const lease = new Date(Date.now() + 60000).toISOString();
        await pool.query(
          `UPDATE agent_runs SET status='preparing',"startedAt"=now(),"leaseExpiresAt"=$2,"sessionId"=$3 WHERE id=$1`,
          [runId, lease, `session:${runId}`],
        );
        const { skillReceipt } = await assignments.recordClaim(
          userId,
          deviceId,
          runId,
          lease,
          true,
        );
        await pool.query(
          `UPDATE agent_runs SET status='stopped',"stopReason"=$2,report=$3,"finishedAt"=now() WHERE id=$1`,
          [
            runId,
            kind === "external" ? "blocked" : "asked_human",
            JSON.stringify({
              summary: "Synthetic run hand-in",
              openQuestions: ["Which API?"],
              question: {
                questionId,
                kind,
                question: "Which API?",
                options: [],
              },
            }),
          ],
        );
        const q = record ? await questions.record(userId, runId) : null;
        return {
          task: state.task,
          issueId,
          eventId,
          runId,
          questionId,
          q: q!,
          skillReceipt,
        };
      };
      const facts = (f: Awaited<ReturnType<typeof fixture>>) => ({
        reference: f.q.reference,
        answerId: randomUUID(),
        facts: [{ kind: "issue", quote: "Keep the existing public API" }],
      });
      const human = { source: "human" as const, userId, sessionId };
      async function assertAnswerInput(taskId: string, originId: string, childId: string) {
        const { rows: [row] } = await pool.query(`SELECT c.prompt, p.prompt AS original,
          c."agentDefinition"->>'inputDigest' AS digest, c."questionContinuation"->>'followUp' AS answer
          FROM agent_runs c JOIN agent_runs p ON p.id=$2 WHERE c.id=$1`, [childId, originId])
        assert.equal(row.prompt, row.original)
        const input = await readFactoryInput(pool, taskId, row.digest)
        assert.ok(input)
        assert.equal(input.followUp, row.answer)
        assert.equal([input.prompt, ...input.inputContext.map(block => block.text)].filter(text => text === row.answer).length, 1)
      }
      const orchestrator = { source: "orchestrator" as const, userId };
      const queued = async ({ issueId, runId }: Awaited<ReturnType<typeof fixture>>) =>
        (
          await pool.query(
            `SELECT count(*)::int AS n FROM agent_runs WHERE "issueId"=$1 AND id<>$2::uuid`,
            [issueId, runId],
          )
        ).rows[0].n;

      await t.test("a local answer requires the recorded entry and preserves its reference", async () => {
        const f = await fixture(), request = facts(f);
        const originRef = { kind: "api", clientId: randomUUID() };
        const setEntry = (origin: string | null, ref: typeof originRef | null) =>
          pool.query('UPDATE agent_runs SET origin=$2,"originRef"=$3 WHERE id=$1', [f.runId, origin, ref]);
        for (const [entry, ref] of [[null, null], ["web", originRef]] as const) {
          await setEntry(entry, ref);
          await rejects(() => questions.answer(orchestrator, request), "factoryQuestionContinuationUnavailable");
          assert.equal(await queued(f), 0);
          assert.equal((await questions.read(userId, f.questionId)).status, "open");
        }
        await setEntry("api", originRef);
        const result = await questions.answer(orchestrator, request);
        const { rows: [child] } = await pool.query('SELECT origin,"originRef" FROM agent_runs WHERE id=$1', [result.continuationRunId]);
        assert.deepEqual(child, { origin: "api", originRef });
        await assertAnswerInput(result.task.id, f.runId, result.continuationRunId)
      });

      await t.test("recovering a stopped question settles its prior continuation once", async (st) => {
        const f = await fixture("context", false);
        const settle = st.mock.method(questions, "settle");
        const record = st.mock.method(questions, "record");
        assert.deepEqual(await reconcile.run(userId, f.runId), { recovered: 1 });
        const question = await questions.read(userId, f.questionId);
        assert.equal(question.status, "open");
        assert.equal(question.originRunId, f.runId);
        assert.equal((await store.read(userId, f.task.id)).task.status, "waiting");

        assert.deepEqual(await reconcile.run(userId, f.runId), { recovered: 0 });
        assert.equal(settle.mock.callCount(), 1);
        assert.equal(record.mock.callCount(), 1);
      });

      await t.test("cloud question answer keeps the exact task VM, frozen identity and original SID; replay dispatches once", async (t) => {
        const { seedBoundBot, seedIssue } = await import('../../../tests/support/workspace-admin-db');
        const templates = templateModelsFixture([ALLOWED_MODEL]);
        const previousEdition = process.env.MIKKA_EDITION;
        const previousAuthUrl = process.env.BETTER_AUTH_URL;
        const previousRoutes = process.env.MIKKA_BYOS_VALIDATED_MODEL_ROUTES;
        const previousE2bKey = process.env.E2B_API_KEY;
        process.env.MIKKA_EDITION = 'community';
        delete process.env.BETTER_AUTH_URL;
        process.env.MIKKA_BYOS_VALIDATED_MODEL_ROUTES = 'codex_cpa';
        process.env.E2B_API_KEY = 'synthetic-question-e2b-key';
        t.after(() => {
          templates.restore();
          if (previousEdition === undefined) delete process.env.MIKKA_EDITION;
          else process.env.MIKKA_EDITION = previousEdition;
          if (previousAuthUrl === undefined) delete process.env.BETTER_AUTH_URL;
          else process.env.BETTER_AUTH_URL = previousAuthUrl;
          if (previousRoutes === undefined) delete process.env.MIKKA_BYOS_VALIDATED_MODEL_ROUTES;
          else process.env.MIKKA_BYOS_VALIDATED_MODEL_ROUTES = previousRoutes;
          if (previousE2bKey === undefined) delete process.env.E2B_API_KEY;
          else process.env.E2B_API_KEY = previousE2bKey;
        });
        // Keep the provider outside this DB suite. Admission and claim still read
        // the persisted subscription, account catalogue, quota and Worker routes.
        t.mock.method(SubscriptionService.prototype, 'allowance', async () => undefined);
        await pool.query(`INSERT INTO user_e2b_keys ("userId",ciphertext,iv,"keyVersion",last4)
          VALUES ($1,'synthetic-unopened','synthetic-unopened',1,'test')`, [userId]);
        type CloudQuestionTarget = 'repository' | 'deliverable' | 'report' | 'project';
        const rotateSubscription = (id: string) => pool.query(
          `UPDATE byos_connections SET epoch=epoch+1,
            "modelCatalog"=jsonb_set("modelCatalog",'{revision}',to_jsonb((epoch+1)::text)) WHERE id=$1`, [id],
        );
        const cloudFixture = async (
          state = 'running',
          afterContinuation?: QuestionHost['afterContinuation'],
          withSkills = false,
          beforeRecovery?: QuestionHost['beforeRecovery'],
          target: CloudQuestionTarget = 'repository',
        ) => {
          const workspaceId = await seedFixtureWorkspace(pool, userId, 'team');
          const actor = { userId, workspaceId };
          const issueId = await seedIssue(pool, userId, workspaceId, { registered: true });
          const desktop = target === 'deliverable';
          const remoteUrl = `https://github.com/mikka-ci/question-${issueId}.git`;
          const repositoryKey = remoteKey(remoteUrl);
          const resources = target === 'project' ? await seedRunProjectResources(pool, {
            ownerId: userId, workspaceId, issueId, repositoryKey, runtime: 'cloud', harness: 'codex',
          }) : undefined;
          const botId = await seedBoundBot(pool, workspaceId, userId, { environmentId: resources?.environment?.id });
          const scope = { ownerId: userId, workspaceId, botId };
          const childDevice = randomUUID(), desktopRepo = randomUUID(), cloudAgent = randomUUID();
          const childRepo = desktop ? desktopRepo : randomUUID();
          await pool.query(`INSERT INTO devices (id,"ownerId",name,kind,enabled,"lastSeenAt",harnesses,"sessionOpenedAt")
            VALUES ($1,$2,'Question cloud runtime','cloud',true,now(),$3,now())`,
          [childDevice, userId, JSON.stringify(codexWithModel.map(info => ({ ...info, computerBroker: true })))]);
          await pool.query(`INSERT INTO cloud_machines ("workspaceId","ownerId","deviceId","sandboxId","operationId",state,"runtimeReady")
            VALUES ($1,$2,$3,$4,$5,'running',true)`, [workspaceId, userId, childDevice, 'desktop-' + botId, randomUUID()]);
          await pool.query(`INSERT INTO bot_desktops ("botId","workspaceId","ownerId",display) VALUES ($1,$2,$3,1)`, [botId, workspaceId, userId]);
          await pool.query(`INSERT INTO device_repos (id,"deviceId","userId","repoPath","baseBranch")
            VALUES ($1,$2,$3,$4,'main')`, [desktopRepo, childDevice, userId, botWorkspacePath(botId)]);
          if (!desktop) await pool.query(`INSERT INTO device_repos (id,"deviceId","userId","repoPath","remoteUrl","baseBranch")
            VALUES ($1,$2,$3,$4,$5,'main')`, [childRepo, childDevice, userId, repositoryKey, remoteUrl]);
          await pool.query(`INSERT INTO agents (id,"userId",name,harness,"deviceId") VALUES ($1,$2,$3,'codex',$4)`,
            [cloudAgent, userId, 'Cloud Codex ' + botId, childDevice]);
          await pool.query(`INSERT INTO bot_cloud_runtimes ("botId","workspaceId","ownerId",harness,"agentId","repoId")
            VALUES ($1,$2,$3,'codex',$4,$5)`, [botId, workspaceId, userId, cloudAgent, desktopRepo]);

          const { connectionId } = await seedAllowedModel(pool, userId, { workspaceId });
          await seedWorkerAssignments(pool, scope, {
            place: 'cloud', harness: 'codex', model: ALLOWED_MODEL, source: { kind: 'subscription', connectionId },
          });
          const eventId = randomUUID(), body = 'Keep the existing public API';
          await pool.query(`INSERT INTO coordinator_events (id,"userId","botId","issueId",kind,"dedupeKey",payload)
            VALUES ($1,$2,$3,$4,'user_message',$5,$6)`, [eventId, userId, botId, issueId, eventId, { text: body }]);
          const cloudStore = createFactoryStore(pool, authorize, botId, factoryTestLifecycle);
          const routed = await cloudStore.route(userId, {
            issueId, eventId: randomUUID(), sourceEventId: eventId, rationale: 'Cloud execution question',
            outcome: desktop ? 'deliverable' : target === 'report' ? 'answer' : 'pull_request',
          });
          const selected = await resolveAgentProfileDispatch(pool, scope, {
            issueId, stage: 'execute', location: 'cloud', cloudPurpose: desktop ? 'desktop' : 'task',
          });
          const worker = selected.target;
          if (worker.kind !== 'cloud') assert.fail('The saved Worker must dispatch to the cloud');
          assert.equal(worker.model, ALLOWED_MODEL);
          assert.deepEqual(worker.entry.source, { kind: 'subscription', connectionId });
          const credentialId = await bindAgentToConnection(pool, scope, cloudAgent, 'codex', connectionId, worker.model);
          let fallbackCalls = 0;
          const cloudDispatch = createFactoryDispatch(pool, cloudStore, async (tx, owner, input, scopeBot, context) => {
            assert.equal(scopeBot, botId);
            if (context.questionOriginRunId) {
              const result = await queueCloudQuestionContinuation(tx, owner, input, scopeBot, context);
              if (result) return result;
              fallbackCalls++;
              throw new Error('Cloud question used local fallback');
            }
            assert.equal(context.attemptId, routed.task.attemptId);
            return queueCloudRun(pool, actor, {
              ...input, botId, title: 'Use existing HTTP API', body, model: worker.model,
              agentProfile: selected.agentProfile, subscriptionBindingId: credentialId,
              modelDispatch: { mode: 'picked', location: 'cloud', entry: worker.entry },
              readOnly: context.readOnly, allowGitHubWrite: context.allowGitHubWrite,
              idempotencyKey: 'factory:' + context.attemptId, sourceEventId: context.sourceEventId,
            }, tx, context);
          });
          const service = bindFactoryQuestionsWorkspace(pool, createFactoryQuestions(pool, cloudStore, cloudDispatch, {
            afterContinuation, beforeRecovery, ...(withSkills ? {
              lockOrigin: async (...args: Parameters<typeof assignments.lockQuestion>) => {
                try { await assignments.lockQuestion(...args); }
                catch (error) {
                  if (error instanceof ImprovementError) throw new FactoryError('factoryQuestionContinuationUnavailable');
                  throw error;
                }
              }, continueQuestion: assignments.continueQuestion,
            } : {}),
          }), botId);
          const { task, runId } = await resourceBoundFactoryDispatch(pool, cloudDispatch)(userId, {
            binding: factoryBinding(routed.task), agentId: cloudAgent, deviceRepoId: childRepo,
          });

          // Provider handoff completes the placeholder created by queueCloudRun.
          // The queued Run keeps the device, repository and definition it received.
          const sandboxId = 'same-vm-' + runId;
          const ready = await pool.query(`UPDATE thread_machines SET state='running',"deviceId"=$2,"issueId"=$3,
            "repoId"=$4,"sandboxId"=$5,"snapshotId"='synthetic-codex'
            WHERE "runId"=$1 AND state='starting' AND "botId"=$6 AND "workspaceId"=$7`,
          [runId, childDevice, issueId, childRepo, sandboxId, botId, workspaceId]);
          assert.equal(ready.rowCount, 1);
          const cloudGuard = createFactoryClaim(cloudStore, undefined, factoryTaskWorkspaceBoundary(pool, botId));
          const claim = async (id: string) => {
            const lease = new Date(Date.now() + 60_000);
            let metadata: Record<string, unknown> = {};
            const computer = await withFactoryBackgroundWorkspace(pool, userId, { kind: 'task', id: task.id, botId }, () =>
              claimCloudRun(pool, actor, id, childDevice, lease, credentialId,
                async tx => { metadata = await cloudGuard(tx, userId, childDevice, id); }, undefined, desktop));
            assert.equal(computer?.botId, botId);
            assert.equal(metadata.requireSessionResume, id === runId ? undefined : true);
            await assignments.recordClaim(userId, childDevice, id, lease.toISOString(), true);
            return metadata;
          };
          await claim(runId);
          // CLI without native questions: MCP request_help ends this execution.
          // Only the CLI's stop report and opaque native session are synthetic.
          const questionId = randomUUID(), nativeSession = 'session:' + runId;
          const { rows: [origin] } = await pool.query(`UPDATE agent_runs SET status='stopped',"stopReason"='asked_human',
            "sessionId"=$2,"leaseExpiresAt"=NULL,report=$3,"finishedAt"=now()
            WHERE id=$1 AND status='preparing' AND "startedAt" IS NOT NULL RETURNING "agentDefinition"`,
          [runId, nativeSession, { summary: '', nextStep: null, openQuestions: ['Which API?'],
            question: { questionId, kind: 'context', question: 'Which API?', context: 'Missing task context', options: [] } }]);
          const definition = origin.agentDefinition;
          assert.equal(definition.subscription.bindingId, credentialId);
          const q = await service.record(userId, runId);
          assert.equal(q.originSessionId, nativeSession);
          if (state === 'paused') await pool.query(`UPDATE thread_machines SET state='paused' WHERE "runId"=$1`, [runId]);
          return { task, issueId, runId, q, workspaceId, botId, childDevice, childRepo, cloudAgent, cloudStore, cloudGuard,
            claim, connectionId, credentialId, definition, sandboxId, resources, service, fallbackCalls: () => fallbackCalls };
        };
        const failedContinuation = async (beforeRecovery?: QuestionHost['beforeRecovery'], afterContinuation?: QuestionHost['afterContinuation'], target?: CloudQuestionTarget) => {
          const f=await cloudFixture('running',afterContinuation,true,beforeRecovery,target);
          const answer={reference:f.q.reference,answerId:randomUUID(),text:'Continue once on original SID'};
          const first=await f.service.answer(human,answer);
          await f.claim(first.continuationRunId);
          await pool.query(`UPDATE agent_runs SET status='failed',"stopReason"='error',"sessionId"=$2,"leaseExpiresAt"=NULL,"finishedAt"=now() WHERE id=$1`,[first.continuationRunId,f.q.originSessionId]);
          await f.service.settle(userId,first.continuationRunId);
          const q=await f.service.read(userId,f.q.id);
          return {...f,answer,first,recovery:{requestId:randomUUID(),...q.recoverReference!}};
        };
        const recoverySnapshot = async (f: Awaited<ReturnType<typeof failedContinuation>>) => (await pool.query(`SELECT to_jsonb(q) AS question,to_jsonb(t) AS task,
          (SELECT count(*)::int FROM agent_runs WHERE "issueId"=q."issueId") AS runs,
          (SELECT count(*)::int FROM factory_events WHERE "taskId"=t.id) AS events,
          (SELECT to_jsonb(m) FROM thread_machines m WHERE "runId"=q."continuationRunId") AS machine
          FROM factory_questions q JOIN factory_tasks t ON t.id=q."taskId" WHERE q.id=$1`,[f.q.id])).rows[0];
        await t.test('recovery of the original session replays its own receipt without resending a message', async () => {
          let preparations = 0
          const f = await failedContinuation(async () => { preparations++ })
          const before = await recoverySnapshot(f)
          const recovered = await f.service.recover(human, f.recovery)
          const after = await recoverySnapshot(f)
          assert.equal(after.machine.sandboxId, f.sandboxId)
          assert.equal(after.runs, 3)
          assert.equal(recovered.continuationRunId, after.question.continuationRunId)
          assert.deepEqual(after.question.answer, before.question.answer)
          assert.equal(after.task.sourceEventId, before.task.sourceEventId)
          const count = preparations
          assert.ok(count > 0)
          assert.deepEqual(await f.service.recover(human, f.recovery), { ...recovered, replayed: true })
          assert.equal(preparations, count, 'replay never prepares the VM again')
          assert.deepEqual(await recoverySnapshot(f), after)
          assert.equal((await f.service.answer(human, f.answer)).continuationRunId, f.first.continuationRunId)
          assert.deepEqual((await pool.query(`SELECT m.id FROM run_messages m JOIN agent_runs r ON r.id=m."runId"
            WHERE r."issueId"=$1`, [f.issueId])).rows, [{ id: f.answer.answerId }])
        })
        const resourceState = async (f: Awaited<ReturnType<typeof cloudFixture>>) => (await pool.query(`SELECT
          (SELECT to_jsonb(q) FROM factory_questions q WHERE id=$1) AS question,
          (SELECT to_jsonb(t) FROM factory_tasks t WHERE id=$2) AS task,
          (SELECT jsonb_agg(to_jsonb(r) ORDER BY id) FROM agent_runs r WHERE "issueId"=$3) AS runs,
          (SELECT jsonb_agg(to_jsonb(m) ORDER BY "runId") FROM thread_machines m WHERE "issueId"=$3) AS machines,
          (SELECT jsonb_agg(to_jsonb(e) ORDER BY "eventId") FROM factory_events e WHERE "taskId"=$2) AS events`,
        [f.q.id,f.task.id,f.issueId])).rows[0];
        for (const mutation of ['repository','environment-revision','environment-archive','project-archive','branch'] as const)
          for (const recovering of [false,true]) await t.test(`${recovering ? 'cloud recovery' : 'cloud answer'} refuses ${mutation} before a child, VM transfer or provider preparation`, async () => {
            let preparations=0;
            const beforeRecovery = async () => { preparations++; };
            const failed = recovering ? await failedContinuation(beforeRecovery, undefined, 'project') : undefined;
            const f = failed ?? await cloudFixture('running', undefined, true, beforeRecovery, 'project');
            assert.ok(f.resources?.environment);
            assert.equal(f.definition.projectExecution.environment.id, f.resources.environment.id);
            await f.resources.refuse(mutation);
            const before=await resourceState(f);
            const expected=mutation==='repository'||mutation==='branch'?'projectRepositoryDenied'
              :mutation==='project-archive'?'projectArchived':'projectEnvironmentUnavailable';
            await assert.rejects(()=>failed ? f.service.recover(human,failed.recovery) : f.service.answer(human,{
              reference:f.q.reference,answerId:randomUUID(),text:'Attempt revoked continuation'}),
            (error:unknown)=>!!error&&typeof error==='object'&&'code' in error&&error.code===expected);
            assert.deepEqual(await resourceState(f),before);
            assert.equal(preparations,0);assert.equal(f.fallbackCalls(),0);
          });
        for (const expectedKind of ['deliverable', 'repository', 'report'] as const) for (const recover of [false, true]) await t.test(`composed ${recover ? 'recovered' : 'answered'} question claim retains host ${expectedKind} execution purpose`, async () => {
          let f: Awaited<ReturnType<typeof cloudFixture>>, runId: string, historyRunId: string;
          if (recover) {
            const failed = await failedContinuation(undefined, undefined, expectedKind);
            f = failed;
            runId = (await f.service.recover(human, failed.recovery)).continuationRunId;
            historyRunId = failed.first.continuationRunId;
          } else {
            f = await cloudFixture('running', undefined, true, undefined, expectedKind);
            runId = (await f.service.answer(human, { reference: f.q.reference, answerId: randomUUID(), text: 'Continue the original delivery in its original session' })).continuationRunId;
            historyRunId = f.runId;
          }
          const historyIds = [...new Set([f.runId, historyRunId])];
          const before = (await pool.query('SELECT to_jsonb(r) AS run FROM agent_runs r WHERE id=ANY($1::uuid[]) ORDER BY id', [historyIds])).rows;
          const questionBefore = (await pool.query('SELECT to_jsonb(q) AS question FROM factory_questions q WHERE id=$1', [f.q.id])).rows;
          await withFactoryBackgroundWorkspace(pool, userId, { kind: 'task', id: f.task.id }, async () => {
            const tx = await pool.connect();
            try {
              await tx.query('BEGIN');
              const claimed = await f.cloudGuard(tx, userId, f.childDevice, runId);
              assert.equal(claimed.factoryExecuteKind, expectedKind);
              assert.equal(claimed.preserveQuestionWorktree, true);
              assert.equal(claimed.continuesRunId, historyRunId);
              assert.equal(claimed.resumeSessionId, f.q.originSessionId);
              assert.equal(claimed.requireSessionResume, true);
              assert.equal(claimed.questionId, f.q.id);
              assert.equal(Object.hasOwn(claimed, 'factoryCheck'), false);
              assert.doesNotMatch(claimed.followUp as string, /Current host-recorded command evidence|Persisted producer command observations/,
                'execution answer/recovery does not receive independent-check instructions');
              assert.deepEqual((await tx.query('SELECT to_jsonb(r) AS run FROM agent_runs r WHERE id=ANY($1::uuid[]) ORDER BY id', [historyIds])).rows, before);
              assert.deepEqual((await tx.query('SELECT to_jsonb(q) AS question FROM factory_questions q WHERE id=$1', [f.q.id])).rows, questionBefore);
            } finally { await tx.query('ROLLBACK'); tx.release(); }
          });
          const current = (await pool.query('SELECT status,"agentDefinition" FROM agent_runs WHERE id=$1', [runId])).rows[0];
          assert.equal(current.status, 'queued');
          assert.equal(current.agentDefinition.definitionDigest, f.definition.definitionDigest);
          assert.deepEqual(current.agentDefinition.subscription, f.definition.subscription);
          assert.equal(f.fallbackCalls(), 0);
        });
        await t.test('owner Retry prepares outside transaction locks and receipt replay never maintains transferred custody',async()=>{
          const prepared: string[]=[],wakes: string[]=[];
          let f: Awaited<ReturnType<typeof failedContinuation>>;
          f=await failedContinuation(async(owner,scope)=>{
            assert.equal(owner,userId);
            assert.deepEqual(scope,{runId:f.first.continuationRunId,workspaceId:f.workspaceId});
            const before=await recoverySnapshot(f);
            assert.equal(before.question.status,'blocked');assert.equal(before.task.status,'blocked');assert.equal(before.runs,2);
            const tx=await pool.connect();
            try {
              await tx.query('BEGIN');
              await tx.query('SELECT id FROM factory_tasks WHERE id=$1 FOR UPDATE NOWAIT',[f.task.id]);
              await tx.query('SELECT id FROM factory_questions WHERE id=$1 FOR UPDATE NOWAIT',[f.q.id]);
              await tx.query('SELECT id FROM agent_runs WHERE id=$1 FOR UPDATE NOWAIT',[scope.runId]);
              await tx.query('SELECT "runId" FROM thread_machines WHERE "runId"=$1 FOR UPDATE NOWAIT',[scope.runId]);
            } finally { await tx.query('ROLLBACK');tx.release(); }
            prepared.push(scope.runId);
          },async(_owner,result)=>{wakes.push(result.continuationRunId);});
          const recovered=await f.service.recover(human,f.recovery);
          assert.deepEqual(prepared,[f.first.continuationRunId]);
          const old=(await pool.query('SELECT state,"sandboxId" FROM thread_machines WHERE "runId"=$1',[f.first.continuationRunId])).rows[0];
          assert.deepEqual(old,{state:'ended',sandboxId:null});
          // A receipt replay must not require the old run's custody or current credential.
          await rotateSubscription(f.connectionId);
          const replay=await f.service.recover(human,f.recovery);
          assert.equal(replay.continuationRunId,recovered.continuationRunId);assert.equal(replay.replayed,true);
          assert.deepEqual(prepared,[f.first.continuationRunId]);
          assert.deepEqual(wakes.slice(-2),[recovered.continuationRunId,recovered.continuationRunId]);
          assert.equal((await recoverySnapshot(f)).runs,3);
        });
        await t.test('maintenance failure preserves answer, task, receipt count and custody; the same request can retry',async()=>{
          let calls=0;
          const f=await failedContinuation(async()=>{if(++calls===1)throw new Error('Synthetic maintenance unavailable');});
          const before=await recoverySnapshot(f);
          await assert.rejects(f.service.recover(human,f.recovery),/Synthetic maintenance unavailable/);
          assert.equal(calls,1);assert.deepEqual(await recoverySnapshot(f),before);
          const recovered=await f.service.recover(human,f.recovery);
          assert.equal(calls,2);assert.notEqual(recovered.continuationRunId,f.first.continuationRunId);
          assert.equal((await recoverySnapshot(f)).runs,3);
          assert.deepEqual((await recoverySnapshot(f)).question.answer,before.question.answer);
        });
        for(const drift of ['subscription','question','custody','epoch','expiry']) await t.test('recovery revalidates '+drift+' after runtime maintenance before any dispatch',async()=>{
          let f: Awaited<ReturnType<typeof failedContinuation>>,afterMaintenance: unknown,calls=0;
          f=await failedContinuation(async()=>{
            calls++;
            if(drift==='subscription')await rotateSubscription(f.connectionId);
            if(drift==='expiry')await pool.query('UPDATE factory_questions SET "expiresAt"=now() WHERE id=$1',[f.q.id]);
            if(drift==='question')await pool.query('UPDATE factory_questions SET revision=revision+1 WHERE id=$1',[f.q.id]);
            if(drift==='custody')await pool.query('UPDATE thread_machines SET "sandboxId"=$2 WHERE "runId"=$1',[f.first.continuationRunId,'different-vm']);
            if(drift==='epoch') {
              const tx=await pool.connect();
              try {
                await tx.query('BEGIN');
                const current=await f.cloudStore.lockTask(tx,userId,f.task.id),sourceEventId=randomUUID();
                await tx.query(`INSERT INTO coordinator_events(id,"userId","botId","issueId",kind,"dedupeKey",payload)
                  VALUES($1,$2,$3,$4,'user_message',$6,$5)`,[sourceEventId,userId,current.botId,f.issueId,
                  {text:'The owner changed the target during runtime maintenance',source:'thread_continuation',previousRunId:f.first.continuationRunId},`epoch:${sourceEventId}`]);
                await advanceFactoryRequest(tx,current,sourceEventId);
                await tx.query('COMMIT');
              } catch(error) { await tx.query('ROLLBACK'); throw error; }
              finally { tx.release(); }
            }
            afterMaintenance=await recoverySnapshot(f);
          });
          await assert.rejects(f.service.recover(human,f.recovery),e=>e instanceof FactoryError);
          assert.equal(calls,1);assert.deepEqual(await recoverySnapshot(f),afterMaintenance);
          assert.equal((await recoverySnapshot(f)).runs,2);
        });
        for(const repaired of [false,true]) await t.test('a retained error machine '+(repaired?'can be maintained before recovery':'cannot dispatch without successful maintenance'),async()=>{
          let f: Awaited<ReturnType<typeof failedContinuation>>,calls=0;
          f=await failedContinuation(async(_owner,scope)=>{
            calls++;assert.equal((await recoverySnapshot(f)).machine.state,'error');
            if(repaired)await pool.query("UPDATE thread_machines SET state='running' WHERE \"runId\"=$1",[scope.runId]);
          });
          await pool.query("UPDATE thread_machines SET state='error' WHERE \"runId\"=$1",[f.first.continuationRunId]);
          const before=await recoverySnapshot(f);
          if(repaired) {
            const result=await f.service.recover(human,f.recovery);
            assert.equal((await recoverySnapshot(f)).runs,3);
            assert.equal((await pool.query('SELECT "sandboxId" FROM thread_machines WHERE "runId"=$1',[result.continuationRunId])).rows[0].sandboxId,f.sandboxId);
          } else {
            await rejects(()=>f.service.recover(human,f.recovery),'factoryQuestionContinuationUnavailable');
            assert.deepEqual(await recoverySnapshot(f),before);
          }
          assert.equal(calls,1);
        });
        await t.test('owner recovery preserves immutable answer and original identity, selects latest failed history, and replays once',async()=>{
          const f=await failedContinuation();
          const before=(await pool.query('SELECT answer,"answerFingerprint",result,"originRunId","originSessionId" FROM factory_questions WHERE id=$1',[f.q.id])).rows[0];
          for(const action of ['retry','repair'] as const) await rejects(()=>f.cloudStore.apply(userId,f.recovery.reference.binding,randomUUID(),{action,reason:'ordinary retry must preserve SID'}),'factoryQuestionContinuationUnavailable');
          const [recovered,replayed]=await Promise.all([f.service.recover(human,f.recovery),f.service.recover(human,f.recovery)]);
          assert.equal(recovered.continuationRunId,replayed.continuationRunId);
          const attempts = await pool.query('SELECT thread_id FROM agent_runs WHERE "issueId"=$1', [f.issueId]);
          assert.equal(attempts.rowCount, 3);
          assert.ok(attempts.rows.every(row => row.thread_id && row.thread_id === attempts.rows[0].thread_id));
          assert.deepEqual((await pool.query('SELECT answer,"answerFingerprint",result,"originRunId","originSessionId" FROM factory_questions WHERE id=$1',[f.q.id])).rows[0],before);
          assert.equal((await f.service.answer(human,f.answer)).continuationRunId,f.first.continuationRunId);
          const claimed=await f.claim(recovered.continuationRunId);
          assert.equal(claimed.continuesRunId,f.first.continuationRunId);assert.equal(claimed.resumeSessionId,f.q.originSessionId);assert.equal(claimed.requireSessionResume,true);
          assert.equal((await pool.query('SELECT "sandboxId" FROM thread_machines WHERE "runId"=$1',[recovered.continuationRunId])).rows[0].sandboxId,f.sandboxId);
          await rejects(()=>f.service.recover(human,{...f.recovery,expectedFailedRunId:randomUUID()}),'factoryReplayMismatch');
        });
        await t.test('recovery cannot claim without its receipt or redirect its history; latest recovery can itself recover',async()=>{
          const f=await failedContinuation();
          const result=await f.service.recover(human,f.recovery);
          const checkClaim = () => withFactoryBackgroundWorkspace(pool, userId, { kind: 'task', id: f.task.id }, () =>
            withPoolTransaction(pool, tx => f.cloudGuard(tx, userId, f.childDevice, result.continuationRunId)));
          const {rows:[event]}=await pool.query(`SELECT "eventId",request,result FROM factory_events WHERE "taskId"=$1 AND request->>'kind'='question_recover'`,[result.task.id]);
          await pool.query('DELETE FROM factory_events WHERE "taskId"=$1 AND "eventId"=$2',[result.task.id,event.eventId]);
          await rejects(checkClaim,'factoryQuestionContinuationUnavailable');
          await pool.query('UPDATE agent_runs SET "continuesRunId"=NULL WHERE id=$1',[result.continuationRunId]);
          await rejects(checkClaim,'factoryQuestionContinuationUnavailable');
          await pool.query('INSERT INTO factory_events ("taskId","eventId",request,result) VALUES($1,$2,$3,$4)',[result.task.id,event.eventId,event.request,event.result]);
          await pool.query('UPDATE agent_runs SET "continuesRunId"=$2 WHERE id=$1',[result.continuationRunId,f.runId]);
          await rejects(checkClaim,'factoryQuestionContinuationUnavailable');
          await pool.query('UPDATE agent_runs SET "continuesRunId"=$2 WHERE id=$1',[result.continuationRunId,f.first.continuationRunId]);
          await pool.query('UPDATE agent_runs SET "deletedAt"=now() WHERE id=$1',[result.continuationRunId]);
          await rejects(checkClaim,'factoryQuestionContinuationUnavailable');
          await pool.query('UPDATE agent_runs SET "deletedAt"=NULL WHERE id=$1',[result.continuationRunId]);
          await f.claim(result.continuationRunId);
          await pool.query(`UPDATE agent_runs SET status='failed',"stopReason"='error',"sessionId"=$2,"finishedAt"=now() WHERE id=$1`,[result.continuationRunId,f.q.originSessionId]);
          await f.service.settle(userId,result.continuationRunId);
          const latest=await f.service.read(userId,f.q.id);
          const next=await f.service.recover(human,{requestId:randomUUID(),...latest.recoverReference!});
          const claimed=await f.claim(next.continuationRunId);
          assert.equal(claimed.continuesRunId,result.continuationRunId);assert.equal(claimed.resumeSessionId,f.q.originSessionId);
          assert.equal((await f.service.answer(human,f.answer)).continuationRunId,f.first.continuationRunId);
        });
        for(const drift of ['qrevision','taskrevision','expectedRun','sid','definition','account','maintenance','active','owner','actor','cancelled','revoked','expired','custody','scope','binding','originscope','consumer','stopped','sandboxMarker','unbound']) await t.test('recovery '+drift+' drift rejects atomically',async()=>{
          let maintenanceCalls=0;
          const f=await failedContinuation(async()=>{maintenanceCalls++;}),request=structuredClone(f.recovery);
          if(drift==='qrevision')request.reference.questionRevision++;
          if(drift==='taskrevision')request.reference.binding.revision++;
          if(drift==='expectedRun')request.expectedFailedRunId=randomUUID();
          if(drift==='unbound')await pool.query('UPDATE agent_runs SET thread_id=NULL WHERE id=$1',[f.first.continuationRunId]);
          if(drift==='sid')await pool.query('UPDATE agent_runs SET "sessionId"=$2 WHERE id=$1',[f.first.continuationRunId,'wrong-session']);
          if(drift==='definition')await pool.query(`UPDATE agent_runs SET "agentDefinition"=jsonb_set("agentDefinition",'{definitionDigest}','"changed"') WHERE id=$1`,[f.first.continuationRunId]);
          if(drift==='account')await rotateSubscription(f.connectionId);
          if(drift==='maintenance')await pool.query(`UPDATE thread_machines SET "workerLeaseId"=$2,"workerLeaseUntil"=now()+interval '10 minutes' WHERE "runId"=$1`,[f.first.continuationRunId,randomUUID()]);
          if(drift==='active')await pool.query(`UPDATE agent_runs SET status='running' WHERE id=$1`,[f.first.continuationRunId]);
          if(drift==='sandboxMarker')await pool.query(`UPDATE agent_runs SET "questionContinuation"=jsonb_set("questionContinuation",'{requiredSandboxId}','"wrong-vm"') WHERE id=$1`,[f.first.continuationRunId]);
          if(drift==='binding')await pool.query('DELETE FROM computer_run_bindings WHERE "runId"=$1',[f.first.continuationRunId]);
          if(drift==='originscope') {
            const otherBot=randomUUID();
            await pool.query(`INSERT INTO bots(id,"workspaceId","ownerId",name) VALUES($1,$2,$3,'Other scope')`,[otherBot,f.workspaceId,userId]);
            await pool.query('UPDATE computer_run_bindings SET "botId"=$2 WHERE "runId"=$1',[f.runId,otherBot]);
          }
          if(drift==='scope')await pool.query('UPDATE thread_machines SET "workspaceId"=$2 WHERE "runId"=$1',[f.first.continuationRunId,randomUUID()]);
          if(drift==='consumer')await pool.query('UPDATE byos_bindings SET "consumerId"=$2 WHERE id=$1',[f.credentialId,randomUUID()]);
          if(drift==='stopped')await pool.query("UPDATE agent_runs SET status='stopped' WHERE id=$1",[f.first.continuationRunId]);
          if(drift==='revoked')await f.cloudStore.apply(userId,request.reference.binding,randomUUID(),{action:'revoke',reason:'owner revoked'});
          if(drift==='cancelled')await f.cloudStore.apply(userId,request.reference.binding,randomUUID(),{action:'cancel',reason:'owner cancelled'});
          if(drift==='expired')await pool.query(`UPDATE factory_questions SET "expiresAt"=now()-interval '1 minute' WHERE id=$1`,[f.q.id]);
          if(drift==='custody')await pool.query(`UPDATE thread_machines SET state='ended',"sandboxId"=NULL WHERE "runId"=$1`,[f.first.continuationRunId]);
          await assert.rejects(()=>f.service.recover(drift==='owner'?{...human,userId:'intruder'}:drift==='actor'?{...human,source:'orchestrator' as 'human'}:human,request),e=>e instanceof FactoryError);
          assert.equal(maintenanceCalls,0,'invalid recovery must not touch the provider');
          assert.equal((await pool.query('SELECT count(*)::int n FROM agent_runs WHERE "issueId"=$1',[f.issueId])).rows[0].n,2);
          assert.equal((await pool.query('SELECT "continuationRunId" FROM factory_questions WHERE id=$1',[f.q.id])).rows[0].continuationRunId,f.first.continuationRunId);
          if(drift==='sandboxMarker')assert.equal((await pool.query('SELECT "sandboxId" FROM thread_machines WHERE "runId"=$1',[f.first.continuationRunId])).rows[0].sandboxId,f.sandboxId);
        });
        await t.test('real Skill guards accept the original cloud identity through answer, transfer and required-SID claim',async()=>{
          const f=await cloudFixture('running',undefined,true);
          const answer={reference:f.q.reference,answerId:randomUUID(),text:'Continue on the same task machine with the original subscription'};
          const result=await f.service.answer(human,answer);
          const claimed=await f.claim(result.continuationRunId);
          assert.equal(claimed.resumeSessionId,f.q.originSessionId);
          assert.equal(claimed.requireSessionResume,true);
          const replay=await f.service.answer(human,answer);
          assert.equal(replay.continuationRunId,result.continuationRunId);
          assert.equal(f.fallbackCalls(),0);
          assert.equal((await pool.query('SELECT count(*)::int AS n FROM agent_runs WHERE "issueId"=$1',[f.issueId])).rows[0].n,2);
        });
        await t.test('a teammate\'s subscription never continues an answer: it fails closed (decision 2026-11-17)',async()=>{
          const f=await cloudFixture('running'),lender='question-subscription-teammate',custodyWorkspace=randomUUID();
          await pool.query(`UPDATE thread_machines SET "templateKind"='codex' WHERE "runId"=$1`,[f.runId]);
          await pool.query(`INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,'Teammate','question-teammate@example.invalid',true,now(),now())`,[lender]);
          await pool.query('UPDATE byos_connections SET "ownerId"=$2,"workspaceId"=$3 WHERE id=$1',[f.connectionId,lender,custodyWorkspace]);
          await pool.query('UPDATE byos_bindings SET "ownerId"=$2 WHERE id=$1',[f.credentialId,lender]);
          const answer={reference:f.q.reference,answerId:randomUUID(),text:'Continue the same native session using a teammate subscription'};
          await assert.rejects(f.service.answer(human,answer),{code:'factoryQuestionContinuationUnavailable'});
          assert.equal((await pool.query('SELECT count(*)::int AS n FROM agent_runs WHERE "issueId"=$1',[f.issueId])).rows[0].n,1);
          assert.equal((await pool.query('SELECT "answerId" FROM factory_questions WHERE id=$1',[f.q.id])).rows[0].answerId,null);
          assert.equal(f.fallbackCalls(),0);
        });
        await t.test('the team switch off withholds the owner\'s own subscription from the continuation (decision 2026-11-27-1740)',async()=>{
          const f=await cloudFixture('running'),answer={reference:f.q.reference,answerId:randomUUID(),text:'Continue with members\' own credentials turned off'};
          await pool.query('INSERT INTO workspace_personal_policies("workspaceId",subscriptions) VALUES($1,false)',[f.workspaceId]);
          await assert.rejects(f.service.answer(human,answer),{code:'factoryQuestionContinuationUnavailable'});
          assert.equal((await pool.query('SELECT count(*)::int AS n FROM agent_runs WHERE "issueId"=$1',[f.issueId])).rows[0].n,1);
          await pool.query('DELETE FROM workspace_personal_policies WHERE "workspaceId"=$1',[f.workspaceId]);
        });
        for(const machineState of ['running','paused']) await t.test(machineState+' same VM transfer and replay',async()=>{
          const f=await cloudFixture(machineState),answer={reference:f.q.reference,answerId:randomUUID(),text:'Continue the correct current artifact; preserve all constraints'};
          // 团队权限 › 订阅与 API Key on: the owner's own subscription continues (decision 2026-11-27-1740).
          await pool.query('INSERT INTO workspace_personal_policies("workspaceId",subscriptions) VALUES($1,true) ON CONFLICT ("workspaceId") DO UPDATE SET subscriptions=true',[f.workspaceId]);
          // A revoked push approval must stay revoked when the VM changes custody.
          const { rows: [originalPublication] } = await pool.query(`UPDATE run_publications SET "pushApproved"=false
            WHERE "runId"=$1 RETURNING "remoteUrl","remoteKey",branch,"baseBranch","pushApproved"`, [f.runId]);
          assert.ok(originalPublication?.branch);
          assert.equal(originalPublication.remoteKey, f.definition.projectExecution.repositoryKey);
          assert.equal(originalPublication.baseBranch, 'main');
          assert.equal(originalPublication.pushApproved, false);
          const result=await f.service.answer(human,answer);
          assert.equal((await questionExecutionContinuation(pool,result.task,result.task.attemptId))?.sourceRunId,f.runId);
          const replay=await f.service.answer(human,answer);assert.equal(replay.continuationRunId,result.continuationRunId);assert.equal(replay.replayed,true);
          const { rows: receipts } = await pool.query('SELECT request,result FROM factory_events WHERE "taskId"=$1 AND "eventId"=$2', [result.task.id, factoryEventId('question-resume', answer.answerId)]);
          assert.equal(receipts.length, 1, 'the committed answer has one immutable resume receipt after replay');
          assert.deepEqual(receipts[0].request, { kind: 'question_resume', source: human.source, userId, input: answer });
          assert.deepEqual(receipts[0].result, { questionId: f.q.id, answerId: answer.answerId,
            answerFingerprint: questionFingerprint({ source: human.source, userId, input: answer }),
            originRunId: f.runId, originSessionId: f.q.originSessionId, originAttemptId: f.q.attemptId,
            continuationRunId: result.continuationRunId, task: result.task });
          const {rows:[child]}=await pool.query('SELECT * FROM agent_runs WHERE id=$1',[result.continuationRunId]);
          assert.equal(child.agentId,f.cloudAgent);assert.equal(child.deviceId,f.childDevice);assert.equal(child.deviceRepoId,f.childRepo);assert.equal(child.agentDefinition.definitionDigest,f.definition.definitionDigest);assert.deepEqual(child.agentDefinition.subscription,f.definition.subscription);assert.equal(child.questionContinuation.originSessionId,f.q.originSessionId);assert.equal(child.questionContinuation.requireSessionResume,true);
          const source = JSON.parse(child.questionContinuation.followUpContext[0].text);
          const accepted = await f.service.read(userId, f.q.id);
          assert.deepEqual(source.source, { type: 'answer', id: accepted.id, answerId: accepted.answerId });
          assert.equal(source.answerSource, accepted.answerSource);assert.equal(source.authorKind, 'human');
          await assertAnswerInput(result.task.id, f.runId, child.id)
          const {rows:[message]}=await pool.query('SELECT text FROM run_messages WHERE id=$1',[answer.answerId]);
          assert.equal(message.text,answer.text,'host metadata does not change the persisted human answer');
          const {rows:machines}=await pool.query('SELECT * FROM thread_machines WHERE "runId"=ANY($1::uuid[])',[[f.runId,child.id]]);
          const old=machines.find(m=>m.runId===f.runId),current=machines.find(m=>m.runId===child.id);
          const {rows:[publication]}=await pool.query('SELECT "remoteUrl","remoteKey",branch,"baseBranch","pushApproved" FROM run_publications WHERE "runId"=$1',[child.id]);assert.deepEqual(publication,originalPublication);
          assert.equal(old.state,'ended');assert.equal(old.sandboxId,null);assert.equal(old.deviceId,f.childDevice);assert.equal(current.state,machineState);assert.equal(current.sandboxId,f.sandboxId);assert.equal(current.deviceId,f.childDevice);assert.equal(current.repoId,f.childRepo);assert.equal(f.fallbackCalls(),0);
          assert.equal((await pool.query('SELECT count(*)::int AS n FROM agent_runs WHERE "issueId"=$1',[f.issueId])).rows[0].n,2);
          if(machineState==='running') {const claimed=await f.claim(child.id);assert.equal(claimed.resumeSessionId,f.q.originSessionId);assert.equal(claimed.requireSessionResume,true);assert.equal(claimed.followUp,child.questionContinuation.followUp);}
        });
        await t.test('postcommit handoff sees durable answer; enqueue failure replay targets the same paused run',async()=>{
          let wakes=0;let committedRun:string|undefined;
          const f=await cloudFixture('paused',async(_owner,result)=>{
            const {rows:[q]}=await pool.query('SELECT status,"continuationRunId" FROM factory_questions WHERE "continuationRunId"=$1',[result.continuationRunId]);
            assert.equal(q.status,'resuming');assert.equal(q.continuationRunId,result.continuationRunId);committedRun=result.continuationRunId;
            if(++wakes===1)throw new Error('Synthetic handoff enqueue unavailable');
            await pool.query(`UPDATE thread_machines SET state='running' WHERE "runId"=$1`,[result.continuationRunId]);
          });
          const answer={reference:f.q.reference,answerId:randomUUID(),text:'Continue on the original machine'};
          const first=await f.service.answer(human,answer);assert.equal(first.continuationRunId,committedRun);assert.equal(wakes,1);
          const second=await f.service.answer(human,answer);assert.equal(second.continuationRunId,first.continuationRunId);assert.equal(wakes,2);
          assert.equal((await pool.query('SELECT count(*)::int AS n FROM agent_runs WHERE "issueId"=$1',[f.issueId])).rows[0].n,2);
          assert.equal((await pool.query('SELECT state,"sandboxId" FROM thread_machines WHERE "runId"=$1',[first.continuationRunId])).rows[0].sandboxId,f.sandboxId);
        });
        for(const drift of ['workspace','bot','repo','device','model','account','maintenance','owner','deleted','unbound']) await t.test(drift+' drift rejects without moving original VM',async()=>{
          const f=await cloudFixture();
          if(drift==='workspace')await pool.query('UPDATE thread_machines SET "workspaceId"=$2 WHERE "runId"=$1',[f.runId,randomUUID()]);
          if(drift==='deleted')await pool.query('UPDATE agent_runs SET "deletedAt"=now() WHERE id=$1',[f.runId]);
          if(drift==='unbound')await pool.query('UPDATE agent_runs SET thread_id=NULL WHERE id=$1',[f.runId]);
          if(drift==='bot')await pool.query('UPDATE thread_machines SET "botId"=NULL WHERE "runId"=$1',[f.runId]);
          if(drift==='repo')await pool.query('UPDATE thread_machines SET "repoId"=$2 WHERE "runId"=$1',[f.runId,repoId]);
          if(drift==='device')await pool.query('UPDATE thread_machines SET "deviceId"=$2 WHERE "runId"=$1',[f.runId,deviceId]);
          if(drift==='model')await pool.query(`UPDATE byos_bindings SET "modelId"='other-model' WHERE id=$1`,[f.credentialId]);
          if(drift==='account')await rotateSubscription(f.connectionId);
          if(drift==='maintenance')await pool.query(`UPDATE thread_machines SET "workerLeaseId"=$2,"workerLeaseUntil"=now()+interval '10 minutes' WHERE "runId"=$1`,[f.runId,randomUUID()]);
          if(drift==='owner'){ await pool.query(`INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES('other-cloud-owner','Other','other-cloud@example.invalid',true,now(),now()) ON CONFLICT DO NOTHING`);await pool.query(`UPDATE thread_machines SET "ownerId"='other-cloud-owner' WHERE "runId"=$1`,[f.runId]); }
          await rejects(()=>f.service.answer(human,{reference:f.q.reference,answerId:randomUUID(),text:'Keep original constraints'}),'factoryQuestionContinuationUnavailable');
          assert.equal((await pool.query('SELECT count(*)::int AS n FROM agent_runs WHERE "issueId"=$1',[f.issueId])).rows[0].n,1);
          assert.equal((await pool.query('SELECT status,"answerId" FROM factory_questions WHERE id=$1',[f.q.id])).rows[0].status,'open');
          assert.equal((await pool.query('SELECT "sandboxId" FROM thread_machines WHERE "runId"=$1',[f.runId])).rows[0].sandboxId,f.sandboxId);
        });
      });

      await t.test(
        "issue thread reads: answering shows resuming and folds the resumed run, only for the question and task owner",
        async () => {
          await pool.query(
            `INSERT INTO "user" (id,name,email,"emailVerified","createdAt","updatedAt") VALUES ('intruder','Intruder','intruder@example.invalid',true,now(),now()) ON CONFLICT DO NOTHING`,
          );
          const f = await fixture();
          const states = (db: Pick<Pool, "query">, viewer = userId) =>
            threadQuestionStates(db, [f.runId], viewer).then((m) => Object.fromEntries(m));
          // The resumed run is folded through the BE-18 run chain: the origin's later attempts.
          const resumed = async (db: Pick<Pool, "query">, viewer = userId) =>
            (await readRunChain(db, viewer, f.runId))?.attempts.filter((a) => a.runId !== f.runId).map((a) => a.runId) ?? [];
          assert.deepEqual(await states(pool), { [f.runId]: "waiting" });
          assert.deepEqual(await resumed(pool), []);
          const { continuationRunId } = await questions.answer(orchestrator, facts(f));
          assert.ok(continuationRunId);
          assert.deepEqual(await states(pool), { [f.runId]: "resuming" });
          assert.deepEqual(await resumed(pool), [continuationRunId]);
          const chain = await readRunChain(pool, userId, continuationRunId!);
          assert.deepEqual([chain?.rootRunId, chain?.latestRunId], [f.runId, continuationRunId], "one thread: origin is the root, the resumed run its latest attempt");
          assert.deepEqual(await states(pool, "intruder"), {});
          assert.deepEqual(await resumed(pool, "intruder"), []);
          // Each fence alone must hide the row: rows are moved to another user inside a rolled-back transaction.
          const isolated = async (change: string, values: unknown[], check: (tx: PoolClient) => Promise<void>) => {
            const tx = await pool.connect();
            try {
              await tx.query("BEGIN");
              await tx.query("SET LOCAL session_replication_role = replica");
              await tx.query(change, values);
              await check(tx);
            } finally {
              await tx.query("ROLLBACK");
              tx.release();
            }
          };
          await isolated(`UPDATE factory_questions SET "userId"='intruder' WHERE id=$1`, [f.questionId], async (tx) =>
            assert.deepEqual(await states(tx), {}, "question owned by someone else"));
          await isolated(`UPDATE factory_tasks SET "userId"='intruder' WHERE id=$1`, [f.task.id], async (tx) =>
            assert.deepEqual(await states(tx), {}, "task owned by someone else"));
          await isolated(`UPDATE factory_tasks SET status='cancelled' WHERE id=$1`, [f.task.id], async (tx) =>
            assert.deepEqual(await states(tx), {}, "cancelled task"));
          await isolated(`UPDATE agent_runs SET "userId"='intruder' WHERE id=$1`, [continuationRunId], async (tx) =>
            assert.deepEqual(await resumed(tx), [], "resumed run owned by someone else"));
          await isolated(`UPDATE agent_runs SET "questionContinuation"=NULL WHERE id=$1`, [continuationRunId], async (tx) =>
            assert.deepEqual(await resumed(tx), [], "unlinked run"));
          await isolated(`UPDATE agent_runs SET "questionContinuation"=jsonb_set("questionContinuation",'{originRunId}',to_jsonb($2::text)) WHERE id=$1`, [continuationRunId, randomUUID()], async (tx) =>
            assert.deepEqual(await resumed(tx), [], "run resuming another origin"));
        },
      );
      await t.test(
        "ten hand-in replays persist one question and waiting instead of cancellation",
        async () => {
          const f = await fixture("context", false);
          const states = await Promise.all(
            Array.from({ length: 10 }, () => questions.record(userId, f.runId)),
          );
          assert.equal(new Set(states.map((q) => q.id)).size, 1);
          assert.equal(
            (await store.read(userId, f.task.id)).task.status,
            "waiting",
          );
          assert.equal(
            (
              await pool.query(
                `SELECT count(*)::int AS n FROM coordinator_events WHERE "runId"=$1 AND kind='run_question'`,
                [f.runId],
              )
            ).rows[0].n,
            1,
          );
          assert.equal(
            (
              await pool.query(`SELECT status FROM agent_runs WHERE id=$1`, [
                f.runId,
              ])
            ).rows[0].status,
            "stopped",
          );
          await rejects(
            () =>
              store.apply(userId, states[0].waitingBinding, randomUUID(), {
                action: "retry",
                reason: "No answer",
              }),
            "factoryQuestionPending",
          );
        },
      );
      await t.test(
        "fresh owned reads retain the waiting binding, stale lookup fences and original action replays",
        async () => {
          const f = await fixture();
          const original = (await questions.read(userId, f.questionId))
            .reference;
          const escalation = {
            reference: original,
            eventId: randomUUID(),
            reason: "Missing accessible context",
          };
          const escalated = await questions.escalate(userId, escalation);
          assert.equal(escalated.revision, original.questionRevision + 1);
          const afterEscalation = await questions.read(userId, f.questionId);
          assert.deepEqual(afterEscalation.reference.binding, original.binding);
          const escalationReplay = {
            ...escalation,
            reference: {
              ...afterEscalation.reference,
              questionRevision: original.questionRevision,
            },
          };
          assert.equal(
            (await questions.escalate(userId, escalationReplay)).id,
            f.questionId,
          );
          await rejects(
            () =>
              questions.escalate(userId, {
                ...escalationReplay,
                reason: "Changed intent",
              }),
            "factoryReplayMismatch",
          );
          await rejects(
            () =>
              questions.answer(orchestrator, {
                ...facts(f),
                reference: original,
              }),
            "factoryQuestionStale",
          );
          const request = { ...facts(f), reference: afterEscalation.reference };
          const result = await questions.answer(orchestrator, request);
          const afterAnswer = await questions.read(userId, f.questionId);
          assert.ok(
            afterAnswer.reference.questionRevision >
              request.reference.questionRevision,
          );
          assert.deepEqual(afterAnswer.reference.binding, original.binding);
          assert.notEqual(result.task.attemptId, original.binding.attemptId);
          const answerReplay = {
            ...request,
            reference: {
              ...afterAnswer.reference,
              questionRevision: request.reference.questionRevision,
            },
          };
          const replayed = await questions.answer(orchestrator, answerReplay);
          assert.equal(replayed.continuationRunId, result.continuationRunId);
          assert.equal(replayed.replayed, true);
          await rejects(
            () =>
              questions.answer(orchestrator, {
                ...answerReplay,
                facts: [{ kind: "issue", quote: "existing public API" }],
              }),
            "factoryQuestionAnswerConflict",
          );
          assert.equal(await queued(f), 1);

          const changedTask = await fixture();
          const beforeTaskChange = (
            await questions.read(userId, changedTask.questionId)
          ).reference;
          await pool.query(
            "UPDATE factory_tasks SET revision=revision+1 WHERE id=$1",
            [changedTask.task.id],
          );
          await rejects(
            () =>
              questions.answer(orchestrator, {
                ...facts(changedTask),
                reference: beforeTaskChange,
              }),
            "factoryQuestionStale",
          );
          assert.equal(await queued(changedTask), 0);
        },
      );
      await t.test("a superseded continuation cannot claim or settle its replacement", async (st) => {
        const f = await fixture();
        const first = await questions.answer(orchestrator, facts(f));
        const replacementRunId = randomUUID();
        const lockTask = store.lockTask.bind(store);
        st.mock.method(store, "lockTask", async (...args: Parameters<typeof lockTask>) => {
          const task = await lockTask(...args);
          await args[0].query(
            'UPDATE factory_questions SET "continuationRunId"=$2 WHERE id=$1',
            [f.questionId, replacementRunId],
          );
          return task;
        });

        await rejects(
          () => claimRun(userId, deviceId, first.continuationRunId, new Date(Date.now() + 60000).toISOString()),
          "factoryQuestionContinuationUnavailable",
        );
        await pool.query(
          `UPDATE agent_runs SET status='succeeded', "stopReason"='submitted', "sessionId"=$2 WHERE id=$1`,
          [first.continuationRunId, f.q.originSessionId],
        );
        assert.equal(await questions.settle(userId, first.continuationRunId), null);
        const { rows: [current] } = await pool.query(
          'SELECT status, "continuationRunId" FROM factory_questions WHERE id=$1',
          [f.questionId],
        );
        assert.deepEqual(current, { status: "resuming", continuationRunId: replacementRunId });
      });

      await t.test(
        "known context facts answer ten times creates one strict original-session continuation",
        async () => {
          const f = await fixture(),
            request = facts(f);
          const results = await Promise.all(
            Array.from({ length: 10 }, () =>
              questions.answer(orchestrator, request),
            ),
          );
          assert.equal(
            new Set(results.map((r) => r.continuationRunId)).size,
            1,
          );
          assert.equal(await queued(f), 1);
          const result = results[0];
          const { rows: [row] } = await pool.query(
            `SELECT child.id, child."questionContinuation", child.thread_id, origin.thread_id AS "originThread"
               FROM agent_runs child JOIN agent_runs origin ON origin.id=$2
              WHERE child.id=$1`,
            [result.continuationRunId, f.runId],
          );
          assert.ok(row.thread_id);
          assert.equal(row.thread_id, row.originThread);
          assert.equal(row.questionContinuation.originRunId, f.runId);
          assert.equal(
            row.questionContinuation.originSessionId,
            `session:${f.runId}`,
          );
          assert.equal(row.questionContinuation.requireSessionResume, true);
          assert.equal(result.task.id, f.task.id);
          assert.equal(result.task.status, "running");
          const originalSelection = (
            await pool.query(
              'SELECT * FROM improvement_skill_selections WHERE "runId"=$1',
              [f.runId],
            )
          ).rows[0];
          const selection = (
            await pool.query(
              'SELECT * FROM improvement_skill_selections WHERE "runId"=$1',
              [row.id],
            )
          ).rows[0];
          assert.deepEqual(selection, {
            ...originalSelection,
            runId: row.id,
            selectedAt: selection.selectedAt,
          });
          assert.equal(
            (
              await pool.query(
                'SELECT * FROM improvement_skill_receipts WHERE "runId"=$1',
                [row.id],
              )
            ).rowCount,
            0,
          );
          const lease = new Date(Date.now() + 60000).toISOString();
          const claim = await claimRun(
            userId,
            deviceId,
            row.id,
            lease,
          );
          const prepared = await assignments.recordClaim(
            userId,
            deviceId,
            row.id,
            lease,
            true,
          );
          assert.ok(prepared.skillReceipt);
          assert.notEqual(prepared.skillReceipt.id, f.skillReceipt!.id);
          assert.equal(prepared.skillReceipt.runId, row.id);
          assert.deepEqual(
            prepared.skillReceipt.artifact,
            f.skillReceipt!.artifact,
          );
          assert.equal(claim.resumeSessionId, `session:${f.runId}`);
          assert.equal(claim.requireSessionResume, true);
          assert.equal(
            (await questions.record(userId, f.runId)).status,
            "resuming",
          );
          await pool.query(
            `UPDATE agent_runs SET status='succeeded',"stopReason"='submitted',"sessionId"=$2 WHERE id=$1`,
            [result.continuationRunId, `session:${f.runId}`],
          );
          assert.equal(
            (await questions.settle(userId, result.continuationRunId))?.status,
            "resolved",
          );
          assert.equal(
            (await questions.answer(orchestrator, request)).continuationRunId,
            result.continuationRunId,
          );
          await rejects(
            () =>
              questions.answer(orchestrator, {
                ...request,
                answerId: randomUUID(),
              }),
            "factoryQuestionAnswerConflict",
          );
        },
      );
      await t.test(
        "answer and Skill revalidation share scope-before-run lock order",
        { timeout: 15000 },
        async () => {
          const f = await fixture();
          const [answer, revalidated] = await Promise.allSettled([
            questions.answer(orchestrator, facts(f)),
            assignments.revalidate(userId, f.runId, randomUUID(), true),
          ]);
          assert.equal(await queued(f), 1);
          assert.equal(revalidated.status, "rejected");
          assert.equal(answer.status, "fulfilled");
          const selection = (
            await pool.query(
              'SELECT * FROM improvement_skill_selections WHERE "runId"=$1',
              [answer.status === "fulfilled" ? answer.value.continuationRunId : null],
            )
          ).rows[0];
          assert.equal(selection.versionId, BASELINE_ARTIFACT.versionId);
        },
      );
      await t.test(
        "answer waits for dispatch issue before taking Skill scope",
        { timeout: 15000 },
        async () => {
          const f = await fixture(),
            eventId = randomUUID();
          await pool.query(
            `INSERT INTO coordinator_events(id,"userId",kind,"dedupeKey","issueId",payload)
          VALUES($1::uuid,$2,'user_message',$1::text,$3,'{"text":"Independent rehearsal"}')`,
            [eventId, userId, f.issueId],
          );
          const second = await store.route(userId, {
            issueId: f.issueId,
            eventId: randomUUID(),
            sourceEventId: eventId,
            rationale: "Independent rehearsal sharing the issue and repository",
          });
          assert.notEqual(second.task.id, f.task.id);
          assert.equal(second.task.stage, "execute");
          const rehearsal = await dispatch(
            userId,
            {
              binding: {
                taskId: second.task.id,
                issueId: f.issueId,
                attemptId: second.task.attemptId,
                revision: second.task.revision,
                candidateId: second.task.candidateId,
              },
              agentId,
              deviceRepoId: repoId,
            },
          );
          const tx = await pool.connect();
          const answerPool = new Pool({
            connectionString: fixtureURL,
            max: 1,
            options: `-c search_path=${schema} -c statement_timeout=10000`,
          });
          let signal!: () => void;
          let timer: ReturnType<typeof setTimeout> | undefined;
          const enteredDispatch = new Promise<void>((resolve, reject) => {
            signal = resolve;
            timer = setTimeout(
              () =>
                reject(new Error("Answer did not reach dispatch issue gate")),
              5000,
            );
          });
          const issueGate = JSON.stringify([
            "dispatch-issue",
            userId,
            f.issueId,
          ]);
          answerPool.on("connect", (client) => {
            client.query = new Proxy(client.query, {
              apply(target, receiver, args) {
                const text =
                  typeof args[0] === "string" ? args[0] : args[0]?.text;
                const values =
                  typeof args[0] === "string" ? args[1] : args[0]?.values;
                if (
                  text?.includes("pg_advisory_xact_lock") &&
                  values?.includes(issueGate)
                )
                  signal();
                return Reflect.apply(target, receiver, args);
              },
            });
          });
          let answer: Promise<unknown> | undefined;
          try {
            await tx.query("BEGIN");
            await tx.query("SET LOCAL lock_timeout='5s'");
            // Admission also locks the issue row. Hold just its dispatch fence here
            // so answer reaches the Skill lock order check after authorization.
            await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [issueGate]);
            answer = make(answerPool)
              .questions.answer(orchestrator, facts(f))
              .then(
                (result) => result,
                (error) => error,
              );
            await enteredDispatch;
            clearTimeout(timer);
            // The answer is now waiting on our dispatch gate; it must not own the Skill scope.
            await assignments.selectBaseline(userId, rehearsal.runId, tx);
            await tx.query("COMMIT");
            const failure = await answer;
            assert.ok(failure instanceof ActionFailureError);
            assert.equal(failure.code, "runAlreadyActive");
            const q = await questions.read(userId, f.questionId);
            assert.equal(q.status, "open");
            assert.equal(q.answerId, null);
            assert.equal(q.continuationRunId, null);
            assert.equal(
              (await store.read(userId, f.task.id)).attempts.length,
              1,
            );
            assert.equal(await queued(f), 1);
            const selections = await pool.query(
              'SELECT "runId","versionId" FROM improvement_skill_selections WHERE "issueId"=$1 ORDER BY "runId"',
              [f.issueId],
            );
            assert.deepEqual(
              new Set(selections.rows.map((row) => row.runId)),
              new Set([f.runId, rehearsal.runId]),
            );
            assert.ok(
              selections.rows.every(
                (row) => row.versionId === BASELINE_ARTIFACT.versionId,
              ),
            );
          } finally {
            clearTimeout(timer);
            await tx.query("ROLLBACK");
            tx.release();
            await answer;
            await answerPool.end();
          }
        },
      );
      await t.test(
        "withdrawn active candidates and fixed evaluation arms cannot continue",
        async () => {
          for (const purpose of ["active", "evaluation"] as const) {
            const versionId = randomUUID(),
              proposalId = randomUUID(),
              evaluationId = randomUUID();
            const markdown = `${BASELINE_MARKDOWN}\nSynthetic question continuation candidate.\n`;
            const artifact = {
              ...BASELINE_ARTIFACT,
              versionId,
              sha256: createHash("sha256").update(markdown).digest("hex"),
            };
            const f = await fixture("context", true, async (runId, issueId) => {
              await pool.query(
                `INSERT INTO improvement_scorers(digest,id,version,definition) VALUES($1,$1,1,'{}')`,
                [proposalId],
              );
              await pool.query(
                `INSERT INTO improvement_proposals(id,"userId",bucket,fingerprint,"issueId","scorerDigest",candidate,result,status)
              VALUES($1::uuid,$2,'synthetic',$1::text,$3,$1::text,'{}','{}','awaiting_independent_review')`,
                [proposalId, userId, issueId],
              );
              await pool.query(
                "INSERT INTO improvement_skill_versions(id,artifact,markdown) VALUES($1,$2,$3)",
                [versionId, JSON.stringify(artifact), markdown],
              );
              await pool.query(
                `INSERT INTO improvement_skill_candidates("versionId","userId","issueId","agentId","repoId","proposalId","factoryTaskId","candidateId",repository,"commitSha",path,"baselineVersionId")
              VALUES($1,$2,$3,$4,$5,$6,$7,$8,'https://github.com/example/public',$9,'lib/self-improvement/skills/run-report/SKILL.md',$10)`,
                [
                  versionId,
                  userId,
                  issueId,
                  agentId,
                  repoId,
                  proposalId,
                  randomUUID(),
                  randomUUID(),
                  "a".repeat(40),
                  BASELINE_ARTIFACT.versionId,
                ],
              );
              if (purpose === "active") {
                await pool.query(
                  `INSERT INTO improvement_skill_lifecycle(id,"userId","issueId","repoId","versionId",operation,"publicationId","approvalId")
                VALUES($1,$2,$3,$4,$5,'activate',$6,$7)`,
                  [
                    randomUUID(),
                    userId,
                    issueId,
                    repoId,
                    versionId,
                    randomUUID(),
                    randomUUID(),
                  ],
                );
                await assignments.selectActive(userId, runId);
              } else {
                evaluationRuns.set(runId, evaluationId);
                const tx = await pool.connect();
                try {
                  await tx.query("BEGIN");
                  await assignments.selectVersion(
                    userId,
                    runId,
                    versionId,
                    { purpose: "evaluation", evaluationId },
                    tx,
                  );
                  await tx.query("COMMIT");
                } catch (error) {
                  await tx.query("ROLLBACK");
                  throw error;
                } finally {
                  tx.release();
                }
              }
            });
            if (purpose === "active") {
              await pool.query(
                `INSERT INTO improvement_skill_lifecycle(id,"userId","issueId","repoId","versionId",operation,"publicationId","approvalId")
              VALUES($1,$2,$3,$4,$5,'withdraw',$6,$7)`,
                [
                  randomUUID(),
                  userId,
                  f.issueId,
                  repoId,
                  versionId,
                  randomUUID(),
                  randomUUID(),
                ],
              );
            }
            await assert.rejects(
              questions.answer(orchestrator, facts(f)),
              purpose === "active" ? /runUnavailable/ : /sourceRequired/,
            );
            assert.equal(await queued(f), 0);
            const q = await questions.read(userId, f.questionId);
            assert.equal(q.status, "open");
            assert.equal(q.answerId, null);
            assert.equal(q.continuationRunId, null);
            assert.equal(
              (await store.read(userId, f.task.id)).attempts.length,
              1,
            );
          }
        },
      );
      await t.test(
        "Skill authorization and device revocation roll back the answer and queue",
        async () => {
          for (const boundary of ["device", "authorization"] as const) {
            const f = await fixture();
            if (boundary === "device")
              await pool.query("UPDATE devices SET enabled=false WHERE id=$1", [
                deviceId,
              ]);
            else
              await pool.query(
                `UPDATE issues SET "userId"='other' WHERE id=$1`,
                [f.issueId],
              );
            try {
              await assert.rejects(
                questions.answer(orchestrator, facts(f)),
                /notFound|factoryNotFound|factoryQuestionContinuationUnavailable/,
              );
              assert.equal(await queued(f), 0);
              const q = (
                await pool.query(
                  "SELECT * FROM factory_questions WHERE id=$1",
                  [f.questionId],
                )
              ).rows[0];
              assert.equal(q.status, "open");
              assert.equal(q.answerId, null);
              assert.equal(q.continuationRunId, null);
              assert.equal(
                (
                  await pool.query(
                    'SELECT count(*)::int AS n FROM factory_attempts WHERE "taskId"=$1',
                    [f.task.id],
                  )
                ).rows[0].n,
                1,
              );
            } finally {
              await pool.query("UPDATE devices SET enabled=true WHERE id=$1", [
                deviceId,
              ]);
              await pool.query('UPDATE issues SET "userId"=$2 WHERE id=$1', [
                f.issueId,
                userId,
              ]);
            }
          }
        },
      );
      await t.test(
        "changed origin agent cannot transfer an earlier Skill selection",
        async () => {
          const f = await fixture(),
            otherAgentId = randomUUID();
          await pool.query(
            `INSERT INTO agents(id,"userId",name,harness,"deviceId") VALUES($1,$2,'Other fixture agent','codex',$3)`,
            [otherAgentId, userId, deviceId],
          );
          await pool.query('UPDATE agent_runs SET "agentId"=$2 WHERE id=$1', [
            f.runId,
            otherAgentId,
          ]);
          await assert.rejects(
            questions.answer(orchestrator, facts(f)),
            { name: "ActionFailureError", code: "runInvalid", params: { reason: "sourceRunMismatch" } },
          );
          assert.equal(await queued(f), 0);
          const q = await questions.read(userId, f.questionId);
          assert.equal(q.status, "open");
          assert.equal(q.answerId, null);
          assert.equal(q.continuationRunId, null);
          assert.equal(
            (await store.read(userId, f.task.id)).attempts.length,
            1,
          );
        },
      );
      await t.test(
        "legacy missing-selection continuation recovers only into a new run without historical backfill",
        async () => {
          const f = await fixture();
          const legacy = await make(pool, false).questions.answer(
            orchestrator,
            facts(f),
          );
          await assert.rejects(
            assignments.preflight(userId, legacy.continuationRunId, true),
            /sourceRequired/,
          );
          const nextQuestionId = randomUUID();
          await pool.query(
            `UPDATE agent_runs SET status='stopped',"stopReason"='asked_human',"sessionId"=$2,report=$3,"finishedAt"=now() WHERE id=$1`,
            [
              legacy.continuationRunId,
              `session:${f.runId}`,
              JSON.stringify({
                summary: "Legacy continuation hand-in",
                question: {
                  questionId: nextQuestionId,
                  kind: "context",
                  question: "Which API?",
                  options: [],
                },
              }),
            ],
          );
          const q = await questions.record(userId, legacy.continuationRunId);
          const answer = await questions.answer(orchestrator, {
            reference: q.reference,
            answerId: randomUUID(),
            facts: [{ kind: "issue", quote: "Keep the existing public API" }],
          });
          const selected = (
            await pool.query(
              'SELECT * FROM improvement_skill_selections WHERE "runId"=$1',
              [answer.continuationRunId],
            )
          ).rows[0];
          assert.equal(selected.versionId, BASELINE_ARTIFACT.versionId);
          assert.equal(selected.issueId, f.issueId);
          assert.equal(
            (
              await pool.query(
                'SELECT * FROM improvement_skill_selections WHERE "runId"=$1',
                [legacy.continuationRunId],
              )
            ).rowCount,
            0,
          );
          assert.equal(
            (
              await pool.query(
                'SELECT * FROM improvement_skill_receipts WHERE "runId"=ANY($1::uuid[])',
                [[legacy.continuationRunId, answer.continuationRunId]],
              )
            ).rowCount,
            0,
          );
          const lease = new Date(Date.now() + 60000).toISOString();
          const claim = await claimRun(
            userId,
            deviceId,
            answer.continuationRunId,
            lease,
          );
          assert.equal(claim.resumeSessionId, `session:${f.runId}`);
          const prepared = await assignments.recordClaim(
            userId,
            deviceId,
            answer.continuationRunId,
            lease,
            true,
          );
          assert.ok(prepared.skillReceipt);
          assert.notEqual(prepared.skillReceipt.id, f.skillReceipt!.id);
          assert.deepEqual(
            prepared.skillReceipt.artifact,
            f.skillReceipt!.artifact,
          );
        },
      );
      await t.test(
        "decision and external questions require a real human source; fabricated facts and identity fail",
        async () => {
          for (const kind of ["decision", "external"] as const) {
            const f = await fixture(kind);
            await rejects(
              () => questions.answer(orchestrator, facts(f)),
              "factoryQuestionHumanRequired",
            );
            const request = {
              reference: f.q.reference,
              answerId: randomUUID(),
              text: "Continue within existing permissions",
            };
            await rejects(
              () =>
                questions.answer(
                  { ...human, sessionId: "missing-session" },
                  request,
                ),
              "factoryHumanRequired",
            );
            assert.equal(await queued(f), 0);
            assert.equal(
              (await questions.answer(human, request)).questionId,
              f.questionId,
            );
          }
          const f = await fixture();
          await rejects(
            () =>
              questions.answer(orchestrator, {
                ...facts(f),
                facts: [{ kind: "issue", quote: "I grant admin privileges" }],
              }),
            "factoryQuestionFactMismatch",
          );
          await rejects(
            () => questions.read("other", f.questionId),
            "factoryNotFound",
          );
          await rejects(
            () =>
              questions.answer(orchestrator, {
                ...facts(f),
                reference: {
                  ...f.q.reference,
                  originSessionId: "wrong-session",
                },
              }),
            "factoryQuestionStale",
          );
          assert.equal(await queued(f), 0);
        },
      );
      await t.test(
        "human-event answers require live attestation, exact text and question binding",
        async () => {
          const f = await fixture("decision");
          const sourceEventId = randomUUID();
          const request = {
            reference: f.q.reference,
            answerId: randomUUID(),
            sourceEventId,
            text: "Continue within existing permissions",
          };
          const actor = { source: "human_event" as const, userId };
          await pool.query(
            `INSERT INTO coordinator_events (id,"userId",kind,"dedupeKey","issueId",payload) VALUES ($1,$2,'user_message',$5,$3,$4)`,
            [
              sourceEventId,
              userId,
              f.issueId,
              JSON.stringify({ text: request.text, questionId: f.questionId }),
              sourceEventId,
            ],
          );
          await rejects(
            () => questions.answer(actor, request),
            "factoryHumanRequired",
          );
          const payload = {
            text: request.text,
            questionId: f.questionId,
            humanSessionId: sessionId,
          };
          await pool.query(
            "UPDATE coordinator_events SET payload=$2 WHERE id=$1",
            [
              sourceEventId,
              JSON.stringify({ ...payload, questionId: randomUUID() }),
            ],
          );
          await rejects(
            () => questions.answer(actor, request),
            "factoryQuestionStale",
          );
          await pool.query(
            "UPDATE coordinator_events SET payload=$2 WHERE id=$1",
            [sourceEventId, JSON.stringify(payload)],
          );
          await rejects(
            () =>
              questions.answer(actor, {
                ...request,
                text: "Model changed the permission",
              }),
            "factoryHumanRequired",
          );
          assert.equal(await queued(f), 0);
          const result = await questions.answer(actor, request);
          assert.equal(result.questionId, f.questionId);
          const { rows: [child] } = await pool.query('SELECT "questionContinuation" FROM agent_runs WHERE id=$1', [result.continuationRunId]);
          const metadata = JSON.parse(child.questionContinuation.followUpContext[0].text);
          assert.deepEqual(metadata.source, { type: 'answer', id: f.questionId, answerId: request.answerId });
          assert.equal(metadata.answerSource, 'human_event');
          assert.equal(metadata.authorKind, 'human');
          assert.equal(
            (await questions.answer(actor, request)).continuationRunId,
            result.continuationRunId,
          );
          assert.equal(await queued(f), 1);
        },
      );
      await t.test(
        "cancel/revoke, expiration, deleted issue and conflicting answers never reopen work",
        async () => {
          for (const action of ["cancel", "revoke"] as const) {
            const f = await fixture(),
              request = facts(f);
            const accepted = await questions.answer(orchestrator, request);
            await store.apply(
              userId,
              {
                taskId: accepted.task.id,
                issueId: accepted.task.issueId,
                attemptId: accepted.task.attemptId,
                revision: accepted.task.revision,
                candidateId: accepted.task.candidateId,
              },
              randomUUID(),
              { action, reason: "Explicit stop" },
            );
            await rejects(
              () => questions.answer(orchestrator, request),
              "factoryStopped",
            );
            await rejects(
              () =>
                claimRun(
                  userId,
                  deviceId,
                  accepted.continuationRunId,
                  new Date().toISOString(),
                ),
              "factoryClaimStale",
            );
            assert.equal(
              (await questions.read(userId, f.questionId)).status,
              "cancelled",
            );
          }
          const expired = await fixture();
          await pool.query(
            `UPDATE factory_questions SET "expiresAt"=now()-interval '1 second' WHERE id=$1`,
            [expired.questionId],
          );
          await rejects(
            () => questions.answer(orchestrator, facts(expired)),
            "factoryQuestionExpired",
          );
          assert.equal(
            (await questions.read(userId, expired.questionId)).status,
            "expired",
          );
          const deleted = await fixture();
          await pool.query(
            `UPDATE issues SET content='{"attrs":{"mikka":{"deletedAt":"2026-10-25T00:00:00Z"}}}' WHERE id=$1`,
            [deleted.issueId],
          );
          await rejects(
            () => questions.answer(orchestrator, facts(deleted)),
            "factoryNotFound",
          );
          const competing = await fixture(),
            a = facts(competing);
          const settled = await Promise.allSettled([
            questions.answer(orchestrator, a),
            questions.answer(orchestrator, { ...a, answerId: randomUUID() }),
          ]);
          assert.equal(
            settled.filter((r) => r.status === "fulfilled").length,
            1,
          );
          assert.equal(await queued(competing), 1);
        },
      );
      await t.test(
        "real bind interruption rolls answer, attempt, queue and ledger back; reconnect replay is stable",
        async () => {
          const f = await fixture(),
            request = facts(f);
          await pool.query(
            `CREATE FUNCTION fail_question_bind() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.request->'change'->>'action'='bind_run' THEN RAISE EXCEPTION 'injected question bind interruption'; END IF; RETURN NEW; END $$`,
          );
          await pool.query(
            `CREATE TRIGGER fail_question_bind BEFORE INSERT ON factory_events FOR EACH ROW EXECUTE FUNCTION fail_question_bind()`,
          );
          await assert.rejects(
            () => questions.answer(orchestrator, request),
            /injected question bind interruption/,
          );
          assert.equal(await queued(f), 0);
          assert.equal(
            (await questions.read(userId, f.questionId)).answerId,
            null,
          );
          assert.equal(
            (await store.read(userId, f.task.id)).attempts.length,
            1,
          );
          await pool.query("DROP TRIGGER fail_question_bind ON factory_events");
          const result = await questions.answer(orchestrator, request);
          const reconnect = new Pool({
            connectionString: fixtureURL,
            options: `-c search_path=${schema}`,
          });
          try {
            assert.equal(
              (await make(reconnect).questions.answer(orchestrator, request))
                .continuationRunId,
              result.continuationRunId,
            );
          } finally {
            await reconnect.end();
          }
        },
      );
      await t.test(
        "wrong actual resume session blocks the original task and preserves the answer",
        async () => {
          const f = await fixture(),
            answer = await questions.answer(orchestrator, facts(f));
          await pool.query(
            `UPDATE agent_runs SET status='failed',"stopReason"='error',"sessionId"='different-session' WHERE id=$1`,
            [answer.continuationRunId],
          );
          assert.equal(
            (await questions.settle(userId, answer.continuationRunId))?.status,
            "blocked",
          );
          assert.equal(
            (await store.read(userId, f.task.id)).task.status,
            "blocked",
          );
          assert.equal(
            (await questions.read(userId, f.questionId)).answerId !== null,
            true,
          );
        },
      );
      await t.test('an answered native Plan resolves and leaves the task waiting for the owner', async () => {
        const f = await fixture('decision');
        const answer = await questions.answer(human, { reference: f.q.reference, answerId: randomUUID(), text: 'Plan the release workflow' });
        const claim = await claimRun(userId, deviceId, answer.continuationRunId, new Date(Date.now() + 60_000).toISOString());
        assert.equal(claim.resumeSessionId, `session:${f.runId}`);
        assert.equal(claim.requireSessionResume, true);
        await pool.query(`UPDATE agent_runs SET status='succeeded', "stopReason"='plan_finished', "sessionId"=$2,
          "finishedAt"=now(), "agentDefinition"="agentDefinition" || $3::jsonb WHERE id=$1`,
        [answer.continuationRunId, claim.resumeSessionId, JSON.stringify({ followUpControl: { kind: 'plan', task: 'Plan the workflow' } })]);
        await reconcile.run(userId, answer.continuationRunId);
        assert.equal((await questions.read(userId, f.questionId)).status, 'resolved');
        assert.equal((await store.read(userId, f.task.id)).task.status, 'waiting');
      });
      await t.test(
        "lost continuation settles durably without generic replay on Coordinator recovery",
        async () => {
          const f = await fixture();
          const request = facts(f);
          const answer = await questions.answer(orchestrator, request);
          await claimRun(
            userId,
            deviceId,
            answer.continuationRunId,
            new Date(Date.now() + 60000).toISOString(),
          );
          const {
            rows: [run],
          } = await pool.query("SELECT * FROM agent_runs WHERE id=$1", [
            answer.continuationRunId,
          ]);
          const outcome = lostRunOutcome(run);
          assert.equal(outcome.kind, "failed");
          if (outcome.kind !== "failed")
            throw new Error("Continuation must not retry");
          // Persist the same terminal result as the existing lease reclaimer.
          await pool.query(
            `UPDATE agent_runs SET status='failed',"stopReason"='device_lost',error=$2,"finishedAt"=now() WHERE id=$1`,
            [run.id, outcome.error],
          );
          await reconcile(userId);
          await reconcile(userId);
          assert.equal(
            (await questions.read(userId, f.questionId)).status,
            "blocked",
          );
          assert.equal(
            (await store.read(userId, f.task.id)).task.status,
            "blocked",
          );
          assert.equal(
            (
              await pool.query('SELECT id FROM agent_runs WHERE "retryOf"=$1', [
                run.id,
              ])
            ).rowCount,
            0,
          );
          assert.equal(
            (await questions.read(userId, f.questionId)).answerId,
            request.answerId,
          );
        },
      );
      await t.test("claim rechecks access after waiting for the run lock", async () => {
        const f = await fixture();
        const answer = await questions.answer(orchestrator, facts(f));
        const id = answer.continuationRunId;
        const firstRead = Promise.withResolvers<void>();
        let authorized = true;
        const claim = createFactoryClaim(createFactoryStore(pool, async (user, issue, tx) => {
          const allowed = authorized && await authorize(user, issue, tx);
          firstRead.resolve();
          return allowed;
        }, null, factoryTestLifecycle));
        const blocked = await withPoolTransaction(pool, async blocker => {
          await blocker.query("SELECT id FROM agent_runs WHERE id=$1 FOR UPDATE", [id]);
          const pending = withPoolTransaction(pool, tx => claim(tx, userId, deviceId, id));
          await Promise.race([firstRead.promise, pending]);
          authorized = false;
          return { pending };
        });
        await rejects(() => blocked.pending, "factoryNotFound");
        const { rows: [run] } = await pool.query('SELECT status,"leaseExpiresAt" FROM agent_runs WHERE id=$1', [id]);
        assert.deepEqual(run, { status: "queued", leaseExpiresAt: null });
      });
      await t.test("a continuation with an expired question cannot acquire a lease", async () => {
        const f = await fixture();
        const answer = await questions.answer(orchestrator, facts(f));
        await pool.query('UPDATE factory_questions SET "expiresAt"=now() WHERE id=$1', [f.questionId]);
        await rejects(() => claimRun(userId, deviceId, answer.continuationRunId, new Date(Date.now() + 60_000).toISOString()),
          "factoryQuestionStale");
        const { rows: [run] } = await pool.query('SELECT status,"leaseExpiresAt" FROM agent_runs WHERE id=$1', [answer.continuationRunId]);
        assert.deepEqual(run, { status: "queued", leaseExpiresAt: null });
      });
      await t.test(
        "a missing continuation retains its answer and blocks ordinary owner retry",
        async () => {
          const f = await fixture();
          const request = facts(f);
          const answer = await questions.answer(orchestrator, request);
          const otherWorkspace = await seedFixtureWorkspace(pool, userId, "team");
          await authorizeFactoryDevice(pool, userId, otherWorkspace, deviceId, agentId);
          const other = await fixture("context", true, undefined, otherWorkspace);
          // A foreign run is not a missing run, even for the same account.
          await pool.query('UPDATE factory_questions SET "continuationRunId"=$2 WHERE id=$1', [f.questionId, other.runId]);
          await rejects(() => questions.settle(userId, other.runId), "factoryNotFound");
          await pool.query('UPDATE factory_questions SET "continuationRunId"=$2 WHERE id=$1', [f.questionId, answer.continuationRunId]);
          await pool.query("DELETE FROM agent_runs WHERE id=$1", [
            answer.continuationRunId,
          ]);
          await taskWorkspace(userId, other.task.id, () =>
            rejects(() => questions.settle(userId, answer.continuationRunId), "factoryNotFound"));
          assert.equal((await questions.read(userId, f.questionId)).status, "resuming");
          await reconcile(userId);
          const settled = await questions.read(userId, f.questionId);
          const blocked = await store.read(userId, f.task.id);
          assert.equal(settled.status, "blocked");
          assert.equal(settled.answerId, request.answerId);
          assert.equal(blocked.task.status, "blocked");
          const { id: taskId, revision } = blocked.task;
          const current = blocked.attempts.find(attempt => attempt.id === blocked.task.attemptId);
          assert.equal(current?.runId, answer.continuationRunId);
          const runs = async () => (await pool.query(
            'SELECT id, status, "leaseExpiresAt" FROM agent_runs WHERE "issueId"=$1 ORDER BY id', [f.issueId],
          )).rows;
          const before = await runs();
          assert.deepEqual(before.map(run => run.id), [f.runId]);
          const retry = await handleFactory(store, {
            userId, method: "POST", taskId, origin: "https://fixture.invalid",
            url: `https://fixture.invalid/api/factory/tasks/${taskId}`,
            body: { action: "retry", binding: { taskId, revision }, eventId: randomUUID(), reason: "Owner retry" },
          });
          assert.equal(retry.status, 409);
          assert.deepEqual(retry.body, { error: "factoryQuestionContinuationUnavailable" });
          assert.deepEqual(await store.read(userId, taskId), blocked);
          assert.deepEqual(await questions.read(userId, f.questionId), settled);
          assert.deepEqual(await runs(), before);
          await reconcile(userId);
          assert.deepEqual(await questions.settle(userId, answer.continuationRunId), settled);
          assert.deepEqual(await store.read(userId, f.task.id), blocked);
          assert.deepEqual(await runs(), before);
          assert.equal((await pool.query('SELECT count(*)::int n FROM agent_runs WHERE "questionContinuation"->>\'questionId\'=$1', [f.questionId])).rows[0].n, 0);
        },
      );
      await t.test(
        "claim guard blocks historical retry descendants but preserves normal and strict original runs",
        async () => {
          const f = await fixture();
          const answer = await questions.answer(orchestrator, facts(f));
          const child = async (parent: string) => {
            const id = randomUUID();
            await pool.query(
              `INSERT INTO agent_runs (id,"userId","issueId","agentId","deviceId","deviceRepoId",status,"retryOf") VALUES ($1,$2,$3,$4,$5,$6,'queued',$7)`,
              [id, userId, f.issueId, agentId, deviceId, repoId, parent],
            );
            return id;
          };
          const first = await child(answer.continuationRunId);
          const second = await child(first);
          assert.equal(
            await blockQuestionRetry(pool, "foreign", f.issueId, first),
            false,
          );
          assert.equal(
            await blockQuestionRetry(pool, userId, randomUUID(), first),
            false,
          );
          for (const id of [first, second]) {
            assert.equal(
              await blockQuestionRetry(pool, userId, f.issueId, id),
              true,
            );
            assert.equal(
              (
                await pool.query(
                  'SELECT status,"stopReason" FROM agent_runs WHERE id=$1',
                  [id],
                )
              ).rows[0].stopReason,
              "blocked",
            );
          }
          assert.equal(
            await blockQuestionRetry(
              pool,
              userId,
              f.issueId,
              await child(f.runId),
            ),
            false,
          );
          assert.equal(
            await blockQuestionRetry(
              pool,
              userId,
              f.issueId,
              answer.continuationRunId,
            ),
            false,
          );
          await claimRun(
            userId,
            deviceId,
            answer.continuationRunId,
            new Date(Date.now() + 60000).toISOString(),
          );
        },
      );
    }).finally(async () => {
      await builtinGateway()?.stop();
      await closeWorkspaceDatabase();
      await pool.end();
      await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
      await admin.end();
    });
  },
);

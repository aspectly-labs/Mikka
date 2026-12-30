import { observePoolCommits } from '../db/commit-effects';
import { addFactoryVisualEvidence, addFactoryPublicationEvidence } from '../../tests/helpers/factory-visual-evidence';
import { createLegacyFactoryStore as createFactoryStore } from '../../tests/helpers/factory-legacy';
import { seedFixtureWorkspace } from '../../tests/helpers/task-workspace';
import { isolatedPostgresURL } from "../../tests/helpers/isolated-postgres.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { betterAuth } from "better-auth";
import { hashPassword } from "better-auth/crypto";
import { Pool } from "pg";
import { orderMigrations } from "../../scripts/migration-order.mjs";
import {
  FactoryError,
  type FactoryBinding,
  type FactoryEvidence,
} from "./contract";
import { exerciseSkillApproval } from "../../tests/helpers/skill-approval";
import { createFactoryApprovals, createFactoryApprovalGates } from "./approval";
import { handleFactoryApproval } from "./approval-http";
import { approvalRequest } from "./approval-contract";
import { type FactoryTask } from "./store";
import { redactArtifact } from "./evidence";
import { factoryBrowserSession } from "./browser-human";
import { disposableDatabase } from '../../tests/helpers/e2e-target.mjs'

const binding = (task: FactoryTask): FactoryBinding => ({
  taskId: task.id,
  issueId: task.issueId,
  attemptId: task.attemptId,
  revision: task.revision,
  candidateId: task.candidateId,
});
const rejects = (fn: () => Promise<unknown>, code: string) =>
  assert.rejects(
    fn,
    (e: unknown) => e instanceof FactoryError && e.code === code,
  );

test("approval schema cannot accept a client-supplied human identity", () => {
  assert.equal(
    approvalRequest.safeParse({
      actor: { userId: "owner", sessionId: "human" },
    }).success,
    false,
  );
  assert.deepEqual(
    redactArtifact({
      token: "fixture-only",
      text: "Bearer fixture-only secret=fixture-only",
      nested: { apiKey: "fixture-only" },
    }),
    {
      token: "[REDACTED]",
      text: "[REDACTED] secret=[REDACTED]",
      nested: { apiKey: "[REDACTED]" },
    },
  );
});

test("evidence masks an installation token and a JWT whole (shared credential patterns)", () => {
  const b64url = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const jwt = `${b64url({ alg: "ES256", typ: "JWT" })}.${b64url({ aud: "fixture" })}.${"Ab_cD-ef".repeat(8)}`;
  const installation = ["ghs", "1234567", jwt].join("_");
  assert.deepEqual(redactArtifact({ log: `pushed with ${installation}`, list: [`jwt ${jwt}`] }), { log: "pushed with [REDACTED]", list: ["jwt [REDACTED]"] });
});

const dbURL = disposableDatabase() ? process.env.E2E_DATABASE_URL : undefined;

test(
  "PG17 human approval, task evidence and authenticated skill activation",
  { skip: !dbURL, timeout: 120000 },
  async (t) => {
    const fixtureURL = await isolatedPostgresURL(dbURL!);
    const schema = `factory_194_${randomUUID().replaceAll("-", "")}`;
    const admin = new Pool({ connectionString: fixtureURL, max: 1 });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    const pool = new Pool({
      connectionString: fixtureURL,
      max: 14,
      options: `-c search_path=${schema}`,
    });
    observePoolCommits(pool);
    const authorize = async (
      userId: string,
      issueId: string,
      tx: import("pg").PoolClient,
    ) =>
      Boolean(
        (
          await tx.query(
            "SELECT id FROM issues WHERE id=$1 AND \"userId\"=$2 AND content #>> '{attrs,mikka,deletedAt}' IS NULL FOR SHARE",
            [issueId, userId],
          )
        ).rowCount,
      );
    const { approval: approvalGate, publish: publishGate } = createFactoryApprovalGates();
    // #193 is deliberately absent. These gates are contract fixtures, not
    // independent review/verification evidence or a completion claim.
    const store = createFactoryStore(pool, authorize, {
      review: async () => true,
      verify: async () => true,
      approval: approvalGate,
      publish: publishGate,
    });
    const service = createFactoryApprovals(pool, authorize, store);
    const actor = {
      userId: "fixture-owner",
      sessionId: "fixture-browser-session",
    };
    const issueId = randomUUID(),
      agentId = randomUUID();
    try {
      assert.equal(
        (
          await pool.query("SHOW server_version_num")
        ).rows[0].server_version_num.slice(0, 2),
        "17",
      );
      const dir = new URL("../../drizzle/", import.meta.url);
      for (const file of orderMigrations(
        (await readdir(dir)).filter((n) => n.endsWith(".sql")),
      ))
        await pool.query(await readFile(new URL(file, dir), "utf8"));
      await pool.query(
        await readFile(
          new URL("20261029044004_factory_194_approvals.sql", dir),
          "utf8",
        ),
      );
      await pool.query(
        `INSERT INTO "user" (id,name,email,"emailVerified","createdAt","updatedAt") VALUES ('fixture-owner','Fixture','fixture@example.invalid',true,now(),now())`,
      );
      await pool.query(
        `INSERT INTO "session" (id,"userId",token,"expiresAt","createdAt","updatedAt") VALUES ($1,$2,'non-credential-fixture',now()+interval '1 hour',now(),now())`,
        [actor.sessionId, actor.userId],
      );
      await pool.query(
        `INSERT INTO account (id,"userId","providerId","accountId",password,"createdAt","updatedAt") VALUES ('fixture-credential',$1,'credential',$1,$2,now(),now())`,
        [actor.userId, await hashPassword("disposable-contract-password")],
      );
      await pool.query(
        `INSERT INTO issues (id,"userId",title,content,status,priority,"workspaceId","ownershipState") VALUES ($1,$2,'Approval fixture','{}','todo','normal',$3,'bound')`,
        [issueId, actor.userId, await seedFixtureWorkspace(pool, actor.userId)],
      );
      await pool.query(
        `INSERT INTO agents (id,"userId",name,harness) VALUES ($1,$2,'Fixture upstream','codex')`,
        [agentId, actor.userId],
      );
      async function prepare(
        stopStage = "approval",
        candidateEnvironment = "local-contract",
        repository = "fixture/Mikka",
      ) {
        const sourceEventId = randomUUID();
        await pool.query(
          `INSERT INTO coordinator_events (id,"userId",kind,"dedupeKey",payload) VALUES ($1,$2,'user_message',$3,'{"text":"contract fixture"}')`,
          [sourceEventId, actor.userId, `fixture:${sourceEventId}`],
        );
        let s = await store.route(actor.userId, {
          issueId,
          eventId: randomUUID(),
          sourceEventId,
          rationale: "Contract fixture",
        });
        const sha = randomUUID().replaceAll("-", "").padEnd(40, "0");
        for (const stage of ["execute", "review", "verify"] as const) {
          if (stopStage === stage) return s;
          const runId = randomUUID(),
            sessionId = `fixture-${stage}-${randomUUID()}`;
          await pool.query(
            `INSERT INTO agent_runs (id,"userId","issueId","agentId",kind,status,"sessionId","startedAt") VALUES ($1,$2,$3,$4,$6,'running',$5,clock_timestamp())`,
            [runId, actor.userId, issueId, agentId, sessionId, stage === "execute" ? "implement" : "acceptance"],
          );
          s = await store.apply(actor.userId, binding(s.task), randomUUID(), {
            action: "bind_run",
            runId,
          });
          if (stage === "execute")
            s = await store.apply(actor.userId, binding(s.task), randomUUID(), {
              action: "candidate",
              runId,
              candidate: {
                sha,
                repository,
                environment: candidateEnvironment,
                scope: "fixture backend",
              },
            });
          await pool.query(
            `UPDATE agent_runs SET status='succeeded',"stopReason"='submitted',report=$2,"finishedAt"=clock_timestamp() WHERE id=$1`,
            [
              runId,
              JSON.stringify({
                summary: `Fixture ${stage} result`,
                verify: {
                  status: "passed",
                  command: "fixture-only",
                  output: "Contract fixture; no Harness invocation",
                },
                publish: { commit: sha },
              }),
            ],
          );
          if (stage === "execute") {
            await addFactoryVisualEvidence(pool, runId);
            await addFactoryPublicationEvidence(pool, s.task.id);
          }
          const evidence: FactoryEvidence = {
            artifact: `run-report:${runId}`,
            kind: "report",
            runId,
            sessionId,
            candidateId: s.task.candidateId,
            sha,
            environment: candidateEnvironment,
            recordedAt: new Date().toISOString(),
          };
          // PostgreSQL has microseconds; use a server-derived, later timestamp.
          evidence.recordedAt = (
            await pool.query(
              "SELECT clock_timestamp()+interval '1 second' AS now",
            )
          ).rows[0].now.toISOString();
          s = await store.apply(actor.userId, binding(s.task), randomUUID(), {
            action: "finish",
            status: "passed",
            reason: "Upstream contract fixture only",
            evidence: [evidence],
            output: {},
          });
          s = await store.apply(actor.userId, binding(s.task), randomUUID(), {
            action: "advance",
            stage:
              stage === "execute"
                ? "review"
                : stage === "review"
                  ? "verify"
                  : "approval",
            reason: "Contract fixture",
          });
        }
        return s;
      }

      await t.test(
        "missing review/verify and absent gates stay closed",
        async () => {
          const s = await prepare("review");
          await rejects(
            () => service.evidence(actor, s.task.id),
            "factoryTransition",
          );
          const closed = createFactoryStore(pool, authorize, {
            approval: approvalGate,
            publish: publishGate,
          });
          await rejects(
            () =>
              closed.apply(actor.userId, binding(s.task), randomUUID(), {
                action: "finish",
                status: "passed",
                reason: "Cannot bypass #193",
                evidence: [],
                output: {},
              }),
            "factoryIndependentRunRequired",
          );
        },
      );
      await t.test(
        "raw artifact readback and missing/changed provenance",
        async () => {
          const s = await prepare(),
            e = await service.evidence(actor, s.task.id);
          const raw = await service.artifact(
            actor,
            s.task.id,
            e.evidence[0].artifact,
          );
          assert.equal(
            (raw.raw as { summary: string }).summary,
            "Fixture execute result",
          );
          await rejects(
            () =>
              service.artifact(
                actor,
                s.task.id,
                "https://example.invalid/fake.png",
              ),
            "factoryArtifactMissing",
          );
          await pool.query(
            `UPDATE agent_runs SET report=jsonb_set(report,'{summary}','"changed"') WHERE id=$1`,
            [e.evidence[0].runId],
          );
          await service.artifact(actor, s.task.id, e.evidence[0].artifact);
          await pool.query(
            `UPDATE factory_attempts SET "sessionId"='executor-session' WHERE "taskId"=$1 AND stage IN ('execute','review')`,
            [s.task.id],
          );
          await rejects(
            () => service.evidence(actor, s.task.id),
            "factoryIndependentEvidenceRequired",
          );
        },
      );

      const skills = await exerciseSkillApproval(t, { pool, actor, agentId, issueId, authorize, store, prepare });

      await t.test(
        "real HTTP + Better Auth + PG credential-only human approval",
        async (t) => {
          assert.deepEqual(
            (await pool.query('SELECT "providerId" FROM account WHERE "userId"=$1 ORDER BY "providerId"', [actor.userId])).rows,
            [{ providerId: "credential" }],
          );
          const s = await prepare();
          let origin = "";
          const makeAuth = (baseURL: string) =>
            betterAuth({
              database: pool,
              baseURL,
              secret: randomUUID() + randomUUID(),
              emailAndPassword: { enabled: true },
              logger: { disabled: true },
            });
          let sessionAuth: ReturnType<typeof makeAuth>;
          const server = createServer(async (req, res) => {
            try {
              const parts = [];
              for await (const part of req) parts.push(part);
              const body = Buffer.concat(parts).toString();
              const request = new Request(`${origin}${req.url}`, {
                method: req.method,
                headers: req.headers as Record<string, string>,
                ...(body ? { body } : {}),
              });
              if (req.url?.startsWith("/api/auth/")) {
                const response = await sessionAuth.handler(request);
                res.writeHead(response.status, {
                  "Content-Type": "application/json",
                  "Set-Cookie": response.headers.getSetCookie(),
                });
                res.end(await response.text());
                return;
              }
              const session = await factoryBrowserSession(
                request,
                (headers) =>
                  sessionAuth.api.getSession({
                    headers,
                    query: { disableCookieCache: true },
                  }),
              );
              const result = await handleFactoryApproval(skills.service, {
                actor: session ? { userId: session.user.id, sessionId: session.session.id } : null,
                authorization: session ? null : request.headers.get("authorization"),
                method: request.method,
                taskId: new URL(request.url).pathname.split("/")[4],
                origin: request.headers.get("origin"),
                url: request.url,
                body: body ? JSON.parse(body) : undefined,
              });
              res.writeHead(result.status, {
                "Content-Type": "application/json",
                "Cache-Control": "private, no-store",
              });
              res.end(JSON.stringify(result.body));
            } catch (error) {
              // Preserve failure classification without printing session/token bodies.
              console.error(
                "isolated-auth-fixture",
                error instanceof Error ? error.name : typeof error,
                error && typeof error === "object" && "code" in error
                  ? String(error.code)
                  : "no-code",
              );
              res.writeHead(500);
              res.end("local fixture failure");
            }
          });
          server.listen(0, "127.0.0.1");
          await once(server, "listening");
          origin = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`;
          sessionAuth = makeAuth(origin);
          try {
            const endpoint = `${origin}/api/factory/tasks/${s.task.id}/approval`;
            assert.equal((await fetch(endpoint)).status, 401);
            const signin = await fetch(`${origin}/api/auth/sign-in/email`, {
              method: "POST",
              headers: { "Content-Type": "application/json", Origin: origin },
              body: JSON.stringify({
                email: "fixture@example.invalid",
                password: "disposable-contract-password",
              }),
            });
            if (signin.status !== 200) {
              const body = (await signin.json().catch(() => null)) as {
                code?: unknown;
              } | null;
              assert.fail(
                `Isolated sign-in HTTP ${signin.status}; code=${typeof body?.code === "string" ? body.code : "unclassified"}`,
              );
            }
            const cookie = signin.headers
              .getSetCookie()
              .map((v) => v.split(";")[0])
              .join("; ");
            assert.ok(cookie);
            const headers = {
              Cookie: cookie,
              Origin: origin,
              "Content-Type": "application/json",
            };
            assert.equal(
              (
                await fetch(endpoint, {
                  headers: {
                    ...headers,
                    Authorization: "Bearer fixture-worker",
                  },
                })
              ).status,
              401,
            );
            assert.equal(
              (
                await fetch(endpoint, {
                  headers: {
                    ...headers,
                    Cookie: "better-auth.session_token=unsigned-fixture",
                  },
                })
              ).status,
              401,
            );
            const read = await fetch(endpoint, { headers });
            assert.equal(read.status, 200);
            const e = await read.json();
            const input = approvalRequest.parse({
              binding: e.binding,
              eventId: randomUUID(),
              candidate: e.manifest.candidate,
              evidenceDigest: e.evidenceDigest,
              action: "deploy_preview",
              target: "local-isolated-filesystem",
              targetEnvironment: "local-contract",
              expiresAt: new Date(Date.now() + 600000).toISOString(),
            });
            assert.equal(
              (
                await fetch(endpoint, {
                  method: "POST",
                  headers: { ...headers, Origin: "https://foreign.invalid" },
                  body: JSON.stringify({ operation: "approve", input }),
                })
              ).status,
              403,
            );
            const unsupported = await fetch(endpoint, {
              method: "POST",
              headers,
              body: JSON.stringify({ operation: "approve", input }),
            });
            assert.equal(unsupported.status, 409);
            assert.deepEqual(await unsupported.json(), { error: "factoryPublicationUnavailable" });
            const ledger = await service.ledger(actor, s.task.id);
            assert.deepEqual(ledger.approvals, []);
            assert.deepEqual(ledger.publications, []);

            await t.test("credential-only session requests changes and delegated credentials cannot replace it", async () => {
              const pending = await prepare();
              const rejectEndpoint = `${origin}/api/factory/tasks/${pending.task.id}/approval`;
              const before = await fetch(rejectEndpoint, { headers });
              assert.equal(before.status, 200);
              const evidence = await before.json();
              const rejection = {
                binding: evidence.binding,
                eventId: randomUUID(),
                candidateId: evidence.binding.candidateId,
                note: "Please correct the implementation.",
              };
              for (const token of ["mkp_", "mka_", "mkr_", ""].map(prefix => prefix + "x".repeat(43))) {
                const denied = await fetch(rejectEndpoint, {
                  method: "POST",
                  headers: { ...headers, Authorization: `Bearer ${token}` },
                  body: JSON.stringify({ operation: "reject", input: rejection }),
                });
                assert.equal(denied.status, 401);
                assert.deepEqual(await denied.json(), { error: "factoryHumanRequired" });
              }
              assert.equal(
                (await fetch(rejectEndpoint, {
                  method: "POST",
                  headers: { ...headers, Origin: "https://foreign.invalid" },
                  body: JSON.stringify({ operation: "reject", input: rejection }),
                })).status,
                403,
              );
              const rejected = await fetch(rejectEndpoint, {
                method: "POST",
                headers,
                body: JSON.stringify({ operation: "reject", input: rejection }),
              });
              assert.equal(rejected.status, 200, JSON.stringify(await rejected.clone().json()));
              const result = await rejected.json();
              assert.equal(result.rejectionId, rejection.eventId);
              assert.deepEqual(
                (await pool.query("SELECT stage,status FROM factory_tasks WHERE id=$1", [pending.task.id])).rows,
                [{ stage: "execute", status: "pending" }],
              );
              assert.equal((await service.ledger(actor, pending.task.id)).rejections.at(-1)!.actor.userId, actor.userId);
            });
            const skill = await skills.candidate();
            const activate = () => fetch(`${origin}/api/factory/tasks/${skill.task.id}/approval`, {
              method: "POST", headers, body: JSON.stringify({ operation: "approve", input: skill.request }),
            });
            const activated = await activate();
            assert.equal(activated.status, 200);
            assert.equal((await activated.json()).publicationId, (await skill.activations())[0].publicationId);
            // Actual sign-out invalidates this session, not the unrelated fixture session.
            assert.equal(
              (
                await fetch(`${origin}/api/auth/sign-out`, {
                  method: "POST",
                  headers,
                  body: "{}",
                })
              ).status,
              200,
            );
            assert.equal((await fetch(endpoint, { headers })).status, 401);
            assert.equal((await activate()).status, 401);
          } finally {
            await new Promise<void>((resolve, reject) =>
              server.close((error) => (error ? reject(error) : resolve())),
            );
          }
        },
      );
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
      await admin.end();
    }
  },
);

import { sql } from 'drizzle-orm'
import { agentRuns, coordinatorEvents, factoryAttempts, factoryCandidates, factoryEvents, factoryTasks, issues, runCaptures, runChunks } from '../../lib/db/schema'
import { pgStatement } from '../../lib/tenant-data/pg-statement'
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool, type PoolClient } from "pg";
import { emptyRunReport, type RunReport } from '@mikka/protocol/run';
import { observePoolCommits } from "../../lib/db/commit-effects";
import {
  createFactoryApprovalGates,
  createFactoryApprovals,
} from "../../lib/factory/approval";
import type {
  FactoryApprovalStore,
  FactoryTask,
} from "../../lib/factory/approval-dependencies";
import {
  FactoryError,
  type FactoryBinding,
} from "../../lib/factory/approval-contract";
import { factory194Target } from "./factory194-target";
import { addFactoryPublicationEvidence, addFactoryVisualEvidence } from './factory-visual-evidence';

export const binding = (t: FactoryTask): FactoryBinding => ({
  taskId: t.id,
  issueId: t.issueId,
  attemptId: t.attemptId,
  revision: t.revision,
  candidateId: t.candidateId,
});
type SeedKind = 'repository' | 'report' | 'deliverable';

/** Only the producer ran commands. The reviewer inspected that exact commit. */
function factory194Reports(sha: string, kind: SeedKind): Record<'execute' | 'review', RunReport> {
  return {
    execute: {
      ...emptyRunReport('Synthetic implementation'),
      ...(kind === 'repository' ? { publish: { branch: 'fixture', commit: sha, pushed: true, remote: null } } : { sourceCommit: sha }),
      ...(kind === 'deliverable' ? { deliverableCommit: sha } : {}),
      verify: { status: 'passed', command: 'pnpm test', exitCode: 0, timedOut: false, signal: null, output: 'Fixture passed' },
    },
    review: {
      ...emptyRunReport('Independent inspection of the submitted candidate'),
      check: { sha, readOnly: true }, reviewVerdict: 'passed',
      criteria: [{ text: 'Candidate matches the submitted change', passed: true, evidence: `Inspected fixture commit ${sha}` }],
    },
  };
}

export async function seedFactory194Candidate(
  db: Pick<PoolClient, 'query'>,
  task: { id: string; userId: string; issueId: string; workspaceId: string; candidateId: string; sourceEventId: string },
  candidate: { sha: string; repository: string; environment: string; scope: string },
  options: { capture?: boolean; kind?: SeedKind; agentId?: string; deviceId?: string; url?: string } = {},
) {
  const { sourceEventId } = task;
  const producerId = randomUUID(), kind = options.kind ?? 'repository';
  const candidateSha = kind === 'deliverable' ? null : candidate.sha;
  let captureId: string | null = null;
  await db.query(
    'INSERT INTO factory_candidates (id,"taskId",sha,repository,environment,scope,"runId",kind) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
    [
      task.candidateId,
      task.id,
      candidateSha,
      candidate.repository,
      candidate.environment,
      candidate.scope,
      producerId,
      kind,
    ],
  );
  await db.query('UPDATE factory_tasks SET "candidateId"=$2 WHERE id=$1', [task.id, task.candidateId]);
  const reports = factory194Reports(candidate.sha, kind);
  let publishedCapture: string | undefined;
  for (const [position, stage] of (['execute', 'review'] as const).entries()) {
    const runId = stage === 'execute' ? producerId : randomUUID(),
      sessionId = `synthetic-${stage}-${randomUUID()}`,
      recordedAt = new Date().toISOString();
    const evidence = {
      artifact: `run-report:${runId}`,
      kind: "report",
      runId,
      sessionId,
      candidateId: task.candidateId,
      sha: candidateSha,
      environment: candidate.environment,
      recordedAt,
    };
    await db.query(
      ...pgStatement(sql`INSERT INTO ${agentRuns} (id,"userId","issueId","sessionId",status,"stopRequestedAt",report,"startedAt","finishedAt","stopReason","workspaceId",kind,"agentId","deviceId",prompt) VALUES (${runId},${task.userId},${task.issueId},${sessionId},'succeeded',NULL,${JSON.stringify(reports[stage])},${recordedAt},${recordedAt},'submitted',${task.workspaceId},${stage === 'execute' ? 'implement' : 'acceptance'},${options.agentId ?? null},${options.deviceId ?? null},'Synthetic fixture')`),
    );
    const evidenceList: Record<string, unknown>[] = [evidence];
    if (stage === 'execute') {
      publishedCapture = await addFactoryVisualEvidence(db, runId);
      evidenceList.push({ ...evidence, artifact: `run-capture:${publishedCapture}`, kind: 'screenshot' });
    }
    if (options.capture && stage === 'execute') {
      captureId = await addFactoryVisualEvidence(db, runId);
      await db.query(...pgStatement(sql`UPDATE ${runCaptures} SET title='Home' WHERE id=${captureId} AND "userId"=${task.userId} AND "runId"=${runId}`));
      evidenceList.push({ ...evidence, artifact: `run-capture:${captureId}`, kind: "screenshot" });
    }
    await db.query(
      `INSERT INTO factory_attempts (id,"taskId","candidateId",stage,position,"runId","sessionId",status,evidence,output,"finishedAt",ordinal,reason)
      VALUES ($1,$2,$3,$4,$5,$6,$7,'passed',$8,$9,$10,1,'Synthetic completion')`,
      [
        randomUUID(),
        task.id,
        task.candidateId,
        stage,
        position + 1,
        runId,
        sessionId,
        JSON.stringify(evidenceList),
        JSON.stringify(stage === 'execute' ? { requestEpoch: sourceEventId } : {
          requestEpoch: sourceEventId,
          check: { stage, candidateId: task.candidateId, sha: candidate.sha, requestEpoch: sourceEventId,
            reportOnly: true, command: null, inferCommand: false },
          completion: { runId, check: reports.review.check, verify: reports.review.verify, reviewVerdict: reports.review.reviewVerdict },
        }),
        recordedAt,
      ],
    );
  }
  if (kind !== 'repository') return captureId;
  const receipt = await addFactoryPublicationEvidence(db, task.id, { captureId: publishedCapture, url: options.url });
  assert.equal(receipt?.runId, producerId);
  assert.equal(receipt?.candidateId, task.candidateId);
  assert.equal(receipt?.sha, candidate.sha);
  assert.deepEqual(receipt?.captures.map(entry => entry.captureId), [publishedCapture]);
  return captureId;
}

/** A test-only #192 port substitute. It is not an alternative production store,
 * independent Harness evidence, real OAuth approval or cloud provider acceptance. */
export async function factory194Fixture(connectionString: string) {
  const config = factory194Target(
    connectionString,
    process.env.CI === "true" && process.env.GITHUB_ACTIONS === "true",
  );
  const admin = new Pool({ ...config, max: 1 }),
    schema = `factory194_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const pool = new Pool({
    ...config,
    max: 12,
    options: `-c search_path=${schema}`,
  });
  observePoolCommits(pool);
  await pool.query(...pgStatement(sql`
    CREATE TABLE ${issues} (id uuid PRIMARY KEY,"userId" text,"workspaceId" uuid,"ownershipState" text NOT NULL DEFAULT 'pending',title text,content jsonb,revision integer,status text NOT NULL DEFAULT 'todo',scope text NOT NULL DEFAULT 'personal',"scopeVersion" integer NOT NULL DEFAULT 1);
    CREATE TABLE ${coordinatorEvents} (id uuid PRIMARY KEY,"userId" text,"botId" uuid,"issueId" uuid,kind text,payload jsonb);
    CREATE TABLE "session" (id text PRIMARY KEY,"userId" text,"expiresAt" timestamptz);
    CREATE TABLE account (id text,"userId" text,"providerId" text);
    CREATE TABLE "user" (id text PRIMARY KEY,name text);
    CREATE TABLE ${factoryTasks} (id uuid PRIMARY KEY,"userId" text,"workspaceId" uuid,"issueId" uuid,"attemptId" uuid,"candidateId" uuid,revision integer,stage text,status text,"botId" uuid,"sourceEventId" uuid,"scopeVersion" integer,reason text NOT NULL DEFAULT '',"threadId" uuid);
    CREATE TABLE ${factoryCandidates} (id uuid PRIMARY KEY,"taskId" uuid,sha text,repository text,environment text,scope text,"runId" uuid,kind text NOT NULL DEFAULT 'repository',UNIQUE("taskId",id));
    CREATE TABLE ${factoryAttempts} (id uuid PRIMARY KEY,"taskId" uuid,"candidateId" uuid,stage text,position integer,"runId" uuid,"sessionId" text,status text,evidence jsonb,output jsonb,"finishedAt" timestamptz,reason text NOT NULL DEFAULT '',ordinal integer DEFAULT 1,UNIQUE("taskId",id));
    CREATE TABLE ${factoryEvents} ("taskId" uuid,"eventId" uuid,request jsonb NOT NULL DEFAULT '{}',result jsonb NOT NULL DEFAULT '{}',"createdAt" timestamptz NOT NULL DEFAULT now(),PRIMARY KEY("taskId","eventId"));
    CREATE TABLE ${agentRuns} (id uuid PRIMARY KEY,"userId" text,"workspaceId" uuid,"issueId" uuid,"sessionId" text,status text,"stopRequestedAt" timestamptz,report jsonb,"startedAt" timestamptz,"finishedAt" timestamptz,"stopReason" text);
    ALTER TABLE ${agentRuns} ADD COLUMN "deviceId" uuid, ADD COLUMN "agentId" uuid, ADD COLUMN prompt text, ADD COLUMN "agentDefinition" jsonb, ADD COLUMN "leaseExpiresAt" timestamptz, ADD COLUMN kind text NOT NULL DEFAULT 'implement', ADD COLUMN "botId" uuid, ADD COLUMN "questionContinuation" jsonb;
    CREATE TABLE devices (id uuid PRIMARY KEY,"ownerId" text,enabled boolean);
    CREATE TABLE run_tokens (id uuid PRIMARY KEY,"runId" uuid,"userId" text,"tokenHash" text,"revokedAt" timestamptz,"expiresAt" timestamptz);
    CREATE TABLE ${runChunks} (id uuid PRIMARY KEY,"runId" uuid,chunk jsonb,"createdAt" timestamptz,seq integer NOT NULL DEFAULT 1);
    CREATE TABLE ${runCaptures} (id uuid PRIMARY KEY,"userId" text NOT NULL,"runId" uuid NOT NULL,"issueId" uuid,kind text NOT NULL,"contentType" text NOT NULL,source text NOT NULL DEFAULT 'local',status text NOT NULL,title text NOT NULL,size integer,sha256 text,"storageKey" text,"inlineContent" bytea,"durationMs" integer,"createdAt" timestamptz NOT NULL DEFAULT now(),"updatedAt" timestamptz NOT NULL DEFAULT now());
    CREATE TABLE run_capture_shares (id uuid PRIMARY KEY,"captureId" uuid,"tokenHash" text,"createdBy" text,"revokedAt" timestamptz);
    CREATE TABLE improvement_skill_candidates ("factoryTaskId" uuid,"candidateId" uuid,"userId" text);
    CREATE TABLE run_publications ("runId" uuid PRIMARY KEY,"userId" text,"issueId" uuid,"remoteUrl" text,"remoteKey" text,status text,"pullRequest" jsonb);
    CREATE TABLE run_capture_steps (id uuid PRIMARY KEY,"captureId" uuid NOT NULL,"userId" text NOT NULL,"atMs" integer NOT NULL,label text NOT NULL,source text NOT NULL,"createdAt" timestamptz NOT NULL DEFAULT now());
  `));
  await pool.query(
    await readFile(
      new URL("../fixtures/factory194-ledgers.sql", import.meta.url),
      "utf8",
    ),
  );
  const actor = {
    userId: "synthetic-owner",
    sessionId: "synthetic-browser-session",
  };
  const workspaceId = randomUUID();
  await pool.query(
    `INSERT INTO "session" VALUES ($1,$2,now()+interval '1 hour');`,
    [actor.sessionId, actor.userId],
  );
  await pool.query(
    `INSERT INTO account VALUES ('synthetic-github',$1,'github')`,
    [actor.userId],
  );
  const permission = { allowed: true };
  // Separate upstream Bot/source fence: issue authorization cannot replace it.
  const source = { allowed: true };
  const authorize = async (userId: string, issueId: string, tx: PoolClient) =>
    permission.allowed &&
    Boolean(
      (
        await tx.query(
          'SELECT id FROM factory_tasks WHERE "issueId"=$1 AND "userId"=$2',
          [issueId, userId],
        )
      ).rowCount,
    );
  const gates = createFactoryApprovalGates();
  function makeStore(): FactoryApprovalStore {
    return {
      async lockTask(tx, userId, taskId) {
        const {
          rows: [task],
        } = await tx.query<FactoryTask>(
          'SELECT * FROM factory_tasks WHERE id=$1 AND "userId"=$2 FOR UPDATE',
          [taskId, userId],
        );
        if (
          !task ||
          !source.allowed ||
          !(await authorize(userId, task.issueId, tx))
        )
          throw new FactoryError("factoryNotFound");
        return task;
      },
      async apply(userId, b, eventId, change, tx) {
        const {
          rows: [task],
        } = await tx.query<FactoryTask>(
          'SELECT * FROM factory_tasks WHERE id=$1 AND "userId"=$2 FOR UPDATE',
          [b.taskId, userId],
        );
        if (!task || task.revision !== b.revision)
          throw new FactoryError("factoryStale");
        await tx.query(
          'INSERT INTO factory_events ("taskId","eventId") VALUES ($1,$2)',
          [task.id, eventId],
        );
        if (change.action === "finish" && (change.status === "failed" || change.status === "blocked")) {
          // Contract substitute for #192: failing never needs a consumer gate.
          await tx.query(
            "UPDATE factory_attempts SET status=$2,output=COALESCE(output,'{}'::jsonb)||$3::jsonb,\"finishedAt\"=clock_timestamp() WHERE id=$1",
            [task.attemptId,change.status,JSON.stringify(change.output)],
          );
          return {
            task: (
              await tx.query<FactoryTask>(
                "UPDATE factory_tasks SET status=$2,reason=$3,revision=revision+1 WHERE id=$1 RETURNING *",
                [task.id,change.status,change.reason],
              )
            ).rows[0],
          };
        }
        if (change.action === "repair") {
          assert.equal(task.status, "failed");
          const attempt = randomUUID();
          await tx.query(
            `INSERT INTO factory_attempts (id,"taskId","candidateId",stage,position,status,evidence,output) VALUES ($1,$2,NULL,'execute',4,'pending','[]','{}')`,
            [attempt, task.id],
          );
          return {
            task: (
              await tx.query<FactoryTask>(
                "UPDATE factory_tasks SET stage='execute',status='pending',\"candidateId\"=NULL,revision=revision+1,\"attemptId\"=$2 WHERE id=$1 RETURNING *",
                [task.id, attempt],
              )
            ).rows[0],
          };
        }
        if (change.action === "finish") {
          const gate =
            task.stage === "approval"
              ? gates.approval
              : gates.publish;
          assert.equal(await gate(tx, task, {}, change), true);
          await tx.query(
            "UPDATE factory_attempts SET status='passed',output=$2,\"finishedAt\"=clock_timestamp() WHERE id=$1",
            [task.attemptId, JSON.stringify(change.output)],
          );
          return {
            task: (
              await tx.query<FactoryTask>(
                "UPDATE factory_tasks SET status='passed',revision=revision+1 WHERE id=$1 RETURNING *",
                [task.id],
              )
            ).rows[0],
          };
        }
        assert.equal(change.action, "advance");
        assert.equal(task.stage, "approval");
        assert.equal(task.status, "passed");
        const attempt = randomUUID();
        await tx.query(
          `INSERT INTO factory_attempts (id,"taskId","candidateId",stage,position,status,evidence,output) VALUES ($1,$2,$3,'publish',4,'pending','[]','{}')`,
          [attempt, task.id, task.candidateId],
        );
        return {
          task: (
            await tx.query<FactoryTask>(
              "UPDATE factory_tasks SET stage='publish',status='pending',revision=revision+1,\"attemptId\"=$2 WHERE id=$1 RETURNING *",
              [task.id, attempt],
            )
          ).rows[0],
        };
      },
    };
  }
  const store = makeStore();
  const service = createFactoryApprovals(pool, authorize, store);
  /** Attach a second producer screenshot for display and ownership checks. */
  async function prepare(options: { capture?: boolean; kind?: SeedKind; url?: string } = {}) {
    const task = {
      id: randomUUID(),
      userId: actor.userId,
      workspaceId,
      issueId: randomUUID(),
      attemptId: randomUUID(),
      candidateId: randomUUID(),
      revision: 8,
      stage: "approval",
      status: "pending",
    } satisfies FactoryTask & { workspaceId: string };
    const candidate = {
      sha: "a".repeat(40),
      repository: "https://github.com/alexj11324/Mikka.git",
      environment: `device:${randomUUID()}`,
      scope: "synthetic upstream approval contract",
    };
    const sourceEventId = randomUUID();
    await pool.query('INSERT INTO issues (id,"userId",title,content,revision,"workspaceId","ownershipState") VALUES($1,$2,$3,$4,1,$5,\'bound\')', [
      task.issueId,
      task.userId,
      "Synthetic publication task",
      JSON.stringify({
        type: "doc",
        content: [
          {
            type: "text",
            text: "Validate explicit isolated backend behavior, no live provider",
          },
        ],
      }),
      workspaceId,
    ]);
    await pool.query(
      "INSERT INTO coordinator_events VALUES($1,$2,NULL,$3,'user_message',$4)",
      [
        sourceEventId,
        task.userId,
        task.issueId,
        JSON.stringify({ text: "Synthetic authorized originating request" }),
      ],
    );
    await pool.query(
      'INSERT INTO factory_tasks (id,"userId","issueId","attemptId",revision,stage,status,"sourceEventId","workspaceId") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
      [
        task.id,
        task.userId,
        task.issueId,
        task.attemptId,
        task.revision,
        task.stage,
        task.status,
        sourceEventId,
        workspaceId,
      ],
    );
    const captureId = await seedFactory194Candidate(pool, { ...task, sourceEventId }, candidate, options);
    await pool.query(
      `INSERT INTO factory_attempts (id,"taskId","candidateId",stage,position,status,evidence,output) VALUES ($1,$2,$3,'approval',3,'pending','[]','{}')`,
      [task.attemptId, task.id, task.candidateId],
    );
    const approval = {
      binding: binding(task),
      eventId: randomUUID(),
      candidate,
      action: "deploy_preview" as const,
      target: "historical-preview",
      targetEnvironment: "preview",
      expiresAt: new Date(Date.now() + 600000).toISOString(),
    };
    return { task, candidate, approval, captureId };
  }
  return {
    permission,
    source,
    store,
    authorize,
    pool,
    actor,
    workspaceId,
    service,
    prepare,
    async close() {
      await pool.end();
      console.info("Factory194 retained schema", schema);
      await admin.end();
    },
  };
}

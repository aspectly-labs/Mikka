import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { factory194Fixture } from "../../tests/helpers/factory194";
import { factory194Target } from "../../tests/helpers/factory194-target";
import { FactoryError } from "./approval-contract";
import type { FactoryCaptureEvidence } from "./evidence";
import { publicationBindingHash } from "./publication-operation";
import { handleFactoryApproval } from "./approval-http";
import { disposableDatabase } from '../../tests/helpers/e2e-target.mjs'

const ci = process.env.CI === "true" && process.env.GITHUB_ACTIONS === "true";
const db =
  process.env.FACTORY194_TEST_URL ??
  (disposableDatabase() ? process.env.E2E_DATABASE_URL : undefined);
if (process.env.REQUIRE_DB === "1" && !db)
  throw new Error(
    "Factory approval DB test requires an explicit disposable database",
  );
if (db) {
  factory194Target(db, ci);
}
const rejects = (fn: () => Promise<unknown>, code: string) =>
  assert.rejects(fn, (e) => e instanceof FactoryError && e.code === code);
test(
  "Factory evidence, historical publications and the browser approval boundary",
  { skip: !db, timeout: 120000 },
  async (t) => {
    const f = await factory194Fixture(db!);
    try {
      const { actor, pool, service } = f;
      await t.test("artifact selection preserves ordered duplicates, redaction and the first invalid reference", async () => {
        const { task } = await f.prepare();
        const baseline = await service.evidence(actor, task.id);
        const [report, review] = baseline.evidence;
        assert.deepEqual(baseline.manifest.artifacts.filter(a => a.kind === 'report').map(a => [a.stage, a.runId, a.candidateId]),
          [['execute', report.runId, task.candidateId], ['review', review.runId, task.candidateId]]);
        assert.notEqual(report.runId, review.runId);
        assert.notEqual(report.sessionId, review.sessionId);
        const { rows } = await pool.query(`SELECT kind,report FROM agent_runs WHERE id=ANY($1::uuid[]) ORDER BY kind`, [[report.runId, review.runId]]);
        assert.deepEqual(rows.map(row => [row.kind, row.report.verify.status, row.report.verify.command]),
          [['acceptance', 'not_run', undefined], ['implement', 'passed', 'pnpm test']]);
        assert.deepEqual(rows[0].report.check, { sha: report.sha, readOnly: true });
        const id = randomUUID(), chunk = JSON.stringify({ token: "synthetic-private" });
        await pool.query('INSERT INTO run_chunks(id,"runId",chunk,"createdAt") VALUES ($1,$2,$3,$4)', [id, report.runId, chunk, report.recordedAt]);
        const log = { ...report, kind: "log", artifact: `run-chunk:${id}` };
        const save = (refs: unknown[]) => pool.query(`UPDATE factory_attempts SET evidence=$2 WHERE "taskId"=$1 AND stage='execute'`, [task.id, JSON.stringify(refs)]);
        await save([log, report, { ...log, recordedAt: "2100-01-01T00:00:00.000Z" }]);
        const page = await service.evidence(actor, task.id);
        assert.deepEqual(Object.keys(page).sort(), ["binding", "evidence", "evidenceDigest", "manifest"]);
        assert.doesNotMatch(JSON.stringify(page), /synthetic-private/);
        assert.deepEqual(page.manifest.artifacts.map(a => a.artifact), [log.artifact, report.artifact, log.artifact, review.artifact]);
        const read = () => service.artifact(actor, task.id, log.artifact);
        assert.deepEqual(await read(), {
          ...log, capture: undefined, raw: { token: "[REDACTED]" }, sourceSha256: createHash("sha256").update(chunk).digest("hex"),
          sourceTime: report.recordedAt, startedAt: report.recordedAt, finishedAt: report.recordedAt,
        });
        const malformed = { ...log, artifact: `run-chunk:${"-".repeat(36)}` };
        await save([log, null, malformed]);
        await rejects(read, "factoryEvidenceMismatch");
        await save([log, malformed, null]);
        await rejects(read, "factoryArtifactMissing");
      });
      await t.test("run captures are display-only evidence behind the existing owner, issue and source fences", async () => {
        const x = await f.prepare({ capture: true });
        const captureId = x.captureId!;
        const read = await service.evidence(actor, x.task.id);
        const entry = read.manifest.artifacts.find(a => "captureId" in a && a.captureId === captureId) as (FactoryCaptureEvidence & { artifact: string; kind: string; stage: string }) | undefined;
        assert.ok(entry && "captureId" in entry);
        assert.equal(entry.artifact, `run-capture:${captureId}`);
        assert.equal(entry.kind, "screenshot");
        assert.equal(entry.stage, "execute");
        assert.equal(entry.contentType, "image/png");
        assert.equal(entry.title, "Home");
        const { rows: [stored] } = await pool.query('SELECT "runId","issueId",octet_length("inlineContent") AS size FROM run_captures WHERE id=$1', [captureId]);
        assert.equal(stored.issueId, x.task.issueId);
        assert.equal(stored.runId, read.evidence[0].runId);
        assert.ok(stored.size > 0);
        assert.equal(entry.size, stored.size);
        assert.equal(entry.durationMs, null);
        await rejects(() => service.artifact(actor, x.task.id, entry.artifact), "factoryArtifactMissing");
        assert.deepEqual(await service.capture(actor, x.task.id, captureId), { ownerId: actor.userId, captureId });
        const rejectsCapture = (id = captureId) => rejects(() => service.capture(actor, x.task.id, id), "factoryArtifactMissing");
        await rejectsCapture(randomUUID());
        await rejects(() => service.capture({ userId: "someone-else", sessionId: actor.sessionId }, x.task.id, captureId), "factoryNotFound");
        f.permission.allowed = false;
        try { await rejects(() => service.capture(actor, x.task.id, captureId), "factoryNotFound"); }
        finally { f.permission.allowed = true; }
        f.source.allowed = false;
        try { await rejects(() => service.capture(actor, x.task.id, captureId), "factoryNotFound"); }
        finally { f.source.allowed = true; }
        await pool.query('UPDATE run_captures SET "issueId"=$2 WHERE id=$1', [captureId, randomUUID()]);
        await rejectsCapture();
        await pool.query('UPDATE run_captures SET "issueId"=$2 WHERE id=$1', [captureId, x.task.issueId]);
        await pool.query('UPDATE run_captures SET "userId"=$2 WHERE id=$1', [captureId, "someone-else"]);
        await rejectsCapture();
        await pool.query(`UPDATE run_captures SET "userId"=$2,kind='video' WHERE id=$1`, [captureId, actor.userId]);
        await rejects(() => service.capture(actor, x.task.id, captureId), "factoryEvidenceMismatch");
        await pool.query(`UPDATE run_captures SET kind='image',status='failed' WHERE id=$1`, [captureId]);
        await rejectsCapture();
        await pool.query(`UPDATE run_captures SET status='ready',"runId"=$2 WHERE id=$1`, [captureId, randomUUID()]);
        await rejectsCapture();
        await pool.query('UPDATE run_captures SET "runId"=$2,sha256=$3 WHERE id=$1', [captureId, stored.runId, "f".repeat(64)]);
        const changed = await service.evidence(actor, x.task.id);
        assert.equal(changed.evidenceDigest, read.evidenceDigest);
        assert.equal((await pool.query('SELECT count(*)::int AS n FROM factory_evidence_reads')).rows[0].n, 0);
        const sentBack = await f.prepare({ capture: true });
        const rejected = await service.reject(actor, { binding: sentBack.approval.binding, eventId: randomUUID(), candidateId: sentBack.approval.binding.candidateId!, failedEvidence: [`run-capture:${sentBack.captureId}`] });
        assert.ok(rejected.rejectionId);
        assert.equal((await service.ledger(actor, sentBack.task.id)).rejections[0].failedEvidenceCount, 1);
      });

      await t.test("a retired deployment target is refused before writing an approval", async () => {
        const { task, approval } = await f.prepare();
        const request = {
          actor, authorization: null, method: "POST", taskId: task.id,
          url: `https://fixture.invalid/api/factory/tasks/${task.id}/approval`, origin: "https://fixture.invalid",
          body: { operation: "approve", input: approval },
        };
        assert.equal((await handleFactoryApproval(service, { ...request, method: "GET", taskId: "invalid" })).status, 404);
        assert.equal((await handleFactoryApproval(service, { ...request, taskId: randomUUID() })).status, 422);
        assert.equal((await handleFactoryApproval(service, { ...request, authorization: "Bearer synthetic-worker" })).status, 401);
        assert.equal((await handleFactoryApproval(service, { ...request, origin: "https://other.invalid" })).status, 403);
        await rejects(() => service.approve(actor, { ...approval, actor }), "factoryInvalid");
        const response = await handleFactoryApproval(service, request);
        assert.deepEqual(response, { status: 409, body: { error: "factoryPublicationUnavailable" } });
        const ledger = await service.ledger(actor, task.id);
        assert.deepEqual(ledger.approvals, []);
        assert.deepEqual(ledger.publications, []);
        assert.deepEqual(ledger.binding, approval.binding);
      });

      await t.test("legacy deployment history replays only the stored result for the current task and owner", async () => {
        const { task, approval, candidate } = await f.prepare();
        const { action, target, targetEnvironment } = approval;
        const approvalId = randomUUID(), publicationId = randomUUID(), attemptId = randomUUID();
        const publish = { ...approval.binding, attemptId, revision: task.revision + 2 };
        const binding = { ...publish, revision: publish.revision + 1 };
        const request = { binding: publish, eventId: randomUUID(), approvalId, action, target, targetEnvironment };
        const input = { ...request, publicationId };
        const expiresAt = new Date(Date.now() - 3600000).toISOString();
        const reference = "vercel-deployment:dpl_historical";
        const receipt = {
          reference,
          verifiedTarget: {
            kind: "preview-deployment", operationId: "dpl_historical", target, environment: targetEnvironment,
            repository: candidate.repository, sha: candidate.sha, reference, observedAt: expiresAt,
            provider: {
              version: 2, name: "vercel", teamId: "team_history", projectId: "prj_history", deploymentId: "dpl_historical",
              publicationId, environment: targetEnvironment, bindingHash: publicationBindingHash({
                idempotencyKey: publicationId, candidate, authorization: { ...request, ownerId: actor.userId, humanSessionId: actor.sessionId, expiresAt },
              }),
            },
          },
        };
        const result = { publicationId, receipt, binding };
        await pool.query(`UPDATE factory_attempts SET status='passed' WHERE id=$1`, [task.attemptId]);
        await pool.query(
          `INSERT INTO factory_attempts(id,"taskId","candidateId",stage,position,status,evidence,output)
            VALUES($1,$2,$3,'publish',4,'pending','[]',$4)`, [attemptId, task.id, task.candidateId, { publicationId, approvalId }],
        );
        await pool.query(
          `UPDATE factory_tasks SET stage='publish',status='pending',"attemptId"=$2,revision=$3 WHERE id=$1`,
          [task.id, attemptId, publish.revision],
        );
        await pool.query(
          `INSERT INTO factory_approvals (id,"taskId","candidateId","attemptId","userId","principalId","humanSessionId",
            "eventId",request,candidate,action,target,evidence,"approvedRevision","publishAttemptId","publishRevision","expiresAt")
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'[]',$13,$14,$15,$16)`,
          [approvalId, task.id, task.candidateId, task.attemptId, actor.userId, `session:${actor.sessionId}`, actor.sessionId,
            approval.eventId, { ...approval, expiresAt }, candidate, action, target, task.revision, attemptId, publish.revision, expiresAt],
        );
        await pool.query(
          `INSERT INTO factory_publications (id,"approvalId","taskId","candidateId",action,target,"eventId",request,status)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'reserved')`,
          [publicationId, approvalId, task.id, task.candidateId, action, target, request.eventId, request],
        );
        await rejects(() => service.reject(actor, { binding: publish, eventId: randomUUID(), candidateId: task.candidateId! }), "factoryTransition");
        await rejects(() => service.reconcile(actor, input), "factoryPublicationUnavailable");
        assert.equal((await service.ledger(actor, task.id)).publications[0].status, "reserved");

        // A completed deployment from before cutover still has its original receipt.
        await pool.query(`UPDATE factory_attempts SET status='passed' WHERE id=$1`, [attemptId]);
        await pool.query(`UPDATE factory_tasks SET status='passed',revision=$2 WHERE id=$1`, [task.id, binding.revision]);
        await pool.query(
          `UPDATE factory_publications SET status='succeeded',receipt=$2,result=$3 WHERE id=$1`,
          [publicationId, receipt, result],
        );
        const ledger = await service.ledger(actor, task.id);
        assert.deepEqual(ledger.publications[0].receipt, receipt);
        assert.deepEqual(await service.reconcile(actor, input), result);
        await rejects(() => service.publish(actor, request), "factoryPublicationUnavailable");
        await rejects(() => service.reconcile(actor, { ...input, receipt }), "factoryInvalid");
        await rejects(() => service.reconcile(actor, { ...input, target: "other" }), "factoryReplayMismatch");
        await rejects(() => service.reconcile({ ...actor, userId: "foreign" }, input), "factoryNotFound");
        await rejects(() => service.reconcile({ ...actor, sessionId: "missing" }, input), "factoryHumanRequired");
        await rejects(() => service.revoke(actor, { binding, approvalId, eventId: randomUUID() }), "factoryPublicationAlreadyClaimed");
        f.source.allowed = false;
        try {
          await rejects(() => service.ledger(actor, task.id), "factoryNotFound");
          await rejects(() => service.evidence(actor, task.id), "factoryNotFound");
          await rejects(() => service.reconcile(actor, input), "factoryNotFound");
        } finally {
          f.source.allowed = true;
        }
        await pool.query(`UPDATE factory_tasks SET status='cancelled' WHERE id=$1`, [task.id]);
        await rejects(() => service.reconcile(actor, input), "factoryStopped");
        assert.deepEqual(await service.ledger(actor, task.id), ledger);
        await pool.query(`UPDATE factory_tasks SET status='passed',"candidateId"=NULL WHERE id=$1`, [task.id]);
        await rejects(() => service.reconcile(actor, input), "factoryStale");
        await pool.query(`UPDATE factory_tasks SET "candidateId"=$2 WHERE id=$1`, [task.id, task.candidateId]);
        await pool.query(`UPDATE factory_approvals SET "revokedAt"=now() WHERE id=$1`, [approvalId]);
        await rejects(() => service.reconcile(actor, input), "factoryApprovalInvalid");
        assert.deepEqual((await service.ledger(actor, task.id)).publications, ledger.publications);
      });
    } finally {
      await f.close();
    }
  },
);

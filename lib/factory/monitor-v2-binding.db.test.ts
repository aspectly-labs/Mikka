import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { createVercelPublicationAdapter, MIKKA_VERCEL } from "../../tests/helpers/factory-vercel-publication";
import { factory194Fixture } from "../../tests/helpers/factory194";
import { readFactoryPublicationReceiptV2 } from "./publication-receipt";
import { factoryCheckIndependent } from "./check-independence";
import { validateMonitorV2Observation } from "./monitor-v2-binding";
import { assertE2eTarget } from '../../tests/helpers/e2e-target.mjs'
const db = process.env.E2E_DATABASE_URL;
test("actual V2 publication reader and independent run binding on ephemeral PG", { skip: !db, timeout: 120000 }, async () => {
  assertE2eTarget(db);
  const f = await factory194Fixture(db!);
  try {
    const x = await f.prepare();
    const adapter = createVercelPublicationAdapter({ ...MIKKA_VERCEL, environment: "production" }, f.provider.client);
    const service = f.service([adapter]);
    const approved = await service.approve(f.actor, f.approvalRequestForHuman({ ...x.approval, action: "deploy_production", target: adapter.target, targetEnvironment: "production" }));
    await service.publish(f.actor, { ...approved, eventId: randomUUID(), action: "deploy_production", target: adapter.target, targetEnvironment: "production" });
    const tx = await f.pool.connect();
    try {
      await tx.query("BEGIN");
      await tx.query('SELECT id FROM factory_tasks WHERE id=$1 AND "userId"=$2 FOR UPDATE', [x.task.id, f.actor.userId]);
      const read = () => readFactoryPublicationReceiptV2(tx, f.actor.userId, x.task.id, x.task.candidateId!);
      const r = await read();
      const at = new Date().toISOString();
      const origin = "https://app.example.com";
      const o = {
        version: 2, startedAt: at, finishedAt: at, kind: "production-deployment", provider: r.verifiedTarget.provider,
        repository: r.candidate.repository, observedSha: r.candidate.sha, observedTarget: r.target,
        observedEnvironment: r.targetEnvironment, observedOperationId: r.verifiedTarget.operationId, observedReference: r.reference,
        health: {
          path: "/mikka/api/health", immutableStatus: 200, immutableBodyValid: true, aliasStatus: 200, aliasBodyValid: true,
          aliasOrigin: origin, aliasBefore: r.verifiedTarget.operationId, aliasAfter: r.verifiedTarget.operationId,
        },
      } as const;
      assert.equal(validateMonitorV2Observation(r, o, origin), "healthy");
      // Invokes the actual v2 ancestry predicate: an unbound monitor run must not
      // gain provenance from an otherwise valid publication and health result.
      assert.equal(await factoryCheckIndependent(tx, {
        id: x.task.id, userId: f.actor.userId, issueId: r.issueId, sourceEventId: "synthetic-source",
        stage: "monitor", status: "running", attemptId: "unbound-attempt", candidateId: r.candidateId,
      }, "unbound-run"), false);

      assert.equal(validateMonitorV2Observation(r, { ...o, startedAt: "2000-01-01T00:00:00Z" }, origin), "blocked");
      const mutations = [
        `UPDATE factory_publications SET status='uncertain'`,
        `DELETE FROM factory_publications`,
        `UPDATE factory_approvals SET "revokedAt"=now()`,
        `UPDATE factory_tasks SET status='cancelled'`,
        `UPDATE factory_tasks SET "candidateId"=NULL`,
      ];
      for (const sql of mutations) {
        await tx.query("SAVEPOINT negative_case");
        await tx.query(sql);
        await assert.rejects(read, /factoryPublicationReceipt/);
        await tx.query("ROLLBACK TO SAVEPOINT negative_case");
      }
      const historicalMutations = [
        `UPDATE factory_candidates SET sha=repeat('b',40)`,
        `UPDATE factory_publications SET receipt=jsonb_set(receipt,'{verifiedTarget,provider,bindingHash}',to_jsonb(repeat('0',64)))`,
        `UPDATE factory_publications SET receipt=jsonb_set(receipt,'{verifiedTarget,observedAt}','"2000-01-01T00:00:00.000Z"')`,
        `UPDATE factory_publications SET receipt=jsonb_set(receipt,'{verifiedTarget,observedAt}','"2999-01-01T00:00:00.000Z"')`,
      ];
      for (const sql of historicalMutations) {
        await tx.query("SAVEPOINT negative_case");
        await tx.query(sql);
        assert.equal((await read()).publicationId, r.publicationId);
        await tx.query("ROLLBACK TO SAVEPOINT negative_case");
      }
      // Synthetic current monitor assignment; actual ancestry predicate and
      // publication reader are both executed. No #192 runtime is substituted.
      await tx.query('CREATE TABLE factory_questions (id uuid,"taskId" uuid,"continuationRunId" uuid,result jsonb)');
      const monitorRun = randomUUID(), monitorAttempt = randomUUID();
      await tx.query(`INSERT INTO agent_runs(id,"userId","issueId","workspaceId","sessionId",status,kind) VALUES($1,$2,$3,$5,$4,'succeeded','acceptance')`, [monitorRun,f.actor.userId,r.issueId,"synthetic-monitor",f.workspaceId]);
      await tx.query(`INSERT INTO factory_attempts(id,"taskId","candidateId",stage,position,"runId","sessionId",status) VALUES($1,$2,$3,'monitor',5,$4,$5,'running')`, [monitorAttempt,x.task.id,r.candidateId,monitorRun,"synthetic-monitor"]);
      const task = { id:x.task.id,userId:f.actor.userId,issueId:r.issueId,sourceEventId:"synthetic-source",stage:"monitor",status:"running",attemptId:monitorAttempt,candidateId:r.candidateId };
      assert.equal(await factoryCheckIndependent(tx, task, monitorRun), true);
      assert.equal(validateMonitorV2Observation(r, { ...o, health: { ...o.health, immutableStatus: 503 } }, origin), "unhealthy");
      await tx.query("ROLLBACK");
    } finally { tx.release(); }
  } finally { await f.close(); }
});

import { seedFixtureWorkspace } from '../../tests/helpers/task-workspace';
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { Pool } from 'pg';
import { orderMigrations } from '../../scripts/migration-order.mjs';
import { createFactoryStore } from './store';
import { createFactoryApprovals } from './approval';
import { handleFactoryApproval } from './approval-http';
import { PublicationDeferred } from './publication-operation';
import { FactoryError } from './approval-contract';
import { createTestDatabase, dropTestDatabase } from '../../tests/support/drop-test-database';

const base = process.env.E2E_DATABASE_URL;
const required = process.env.REQUIRE_DB === '1' || (process.env.CI === 'true' && process.env.GITHUB_ACTIONS === 'true');
if (required) assert.ok(base, 'E2E_DATABASE_URL is required');
function guarded(url: string) {
  const u = new URL(url);
  assert.ok(['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname), 'loopback only');
  assert.match(u.pathname, /^\/[a-z0-9_]+_e2e$/);
  return u;
}

test('B2/B4: failed publications are terminal and a superseded candidate invalidates its approvals', { skip: !base, timeout: 120_000 }, async () => {
  const admin = guarded(base!);
  const name = `fac_x_${randomUUID().replaceAll('-', '')}_e2e`;
  const adminPool = new Pool({ connectionString: admin.toString(), max: 1 });
  await createTestDatabase(adminPool, name, 'template0');
  const target = new URL(admin.toString()); target.pathname = `/${name}`; guarded(target.toString());
  const pool = new Pool({ connectionString: target.toString(), max: 4 });
  try {
    const dir = new URL('../../drizzle/', import.meta.url);
    for (const f of orderMigrations((await readdir(dir)).filter(f => f.endsWith('.sql')))) await pool.query(await readFile(new URL(f, dir), 'utf8'));
    const { rows: cons } = await pool.query(`SELECT conname, convalidated FROM pg_constraint WHERE conname IN ('factory_publications_status_v2_check','factory_publications_status_check') ORDER BY 1`);
    assert.deepEqual(cons, [{ conname: 'factory_publications_status_v2_check', convalidated: true }]);
    // B4 is derived from candidateId, not stored.
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name='factory_approvals' AND column_name IN ('invalidatedAt','invalidationReason')`)).rows[0].n, 0);
    const [deviceId, agentId, issueId, taskId, implAttempt, reviewAttempt, verifyAttempt, implRun, reviewRun, candidateId, approvalId] = Array.from({ length: 11 }, () => randomUUID());
    const sha = 'b'.repeat(40);
    await pool.query(`INSERT INTO "user" (id,name,email,"emailVerified","createdAt","updatedAt") VALUES ('owner','O','o@example.invalid',true,now(),now()),('other','X','x@example.invalid',true,now(),now())`);
    await pool.query(`INSERT INTO devices (id,"ownerId",name,harnesses,"lastSeenAt","sessionOpenedAt") VALUES ($1,'owner','Mac','[]',now(),now())`, [deviceId]);
    await pool.query(`INSERT INTO agents (id,"userId",name,harness) VALUES ($1,'owner','Coder','codex')`, [agentId]);
    await pool.query(`INSERT INTO issues (id,"userId",title,content,status,priority,"workspaceId","ownershipState") VALUES ($1,'owner','Fixture','{}','todo','normal',$2,'bound')`, [issueId, await seedFixtureWorkspace(pool, 'owner')]);
    const sourceEventId = randomUUID();
    await pool.query(`INSERT INTO coordinator_events (id,"userId",kind,"dedupeKey",payload) VALUES ($1,'owner','user_message',$2,'{"text":"synthetic"}')`, [sourceEventId, sourceEventId]);
    const report = { criteria: [
      { criterionId: randomUUID(), text: 'Button renders', passed: true, evidence: 'ran it; token=abc123 seen' },
      { text: 'Mixed case Authorization: Bearer xyz', passed: false },
      { passed: 'yes' },
    ], verify: { status: 'passed', command: 'pnpm test', exitCode: 0, timedOut: false, signal: null } };
    await pool.query(`INSERT INTO agent_runs (id,"userId","agentId","deviceId","issueId",status,kind,prompt,report) VALUES ($1,'owner',$3,$4,$5,'succeeded','implement','p',NULL),($2,'owner',$3,$4,$5,'succeeded','review','p',$6)`, [implRun, reviewRun, agentId, deviceId, issueId, JSON.stringify(report)]);
    await pool.query(`INSERT INTO run_publications ("runId","userId","issueId","remoteUrl","remoteKey",status,"pullRequest") VALUES ($1,'owner',$2,'https://github.com/o/r','o/r','published','{"url":"https://github.com/o/r/pull/7","state":"open"}')`, [implRun, issueId]);
    const c = await pool.connect();
    await c.query('BEGIN');
    await c.query(`INSERT INTO factory_tasks (id,"userId","issueId","sourceEventId",route,stage,status,"attemptId",reason) VALUES ($1,'owner',$2,$3,'{}','verify','failed',$4,'fixture')`, [taskId, issueId, sourceEventId, verifyAttempt]);
    await c.query(`INSERT INTO factory_attempts (id,"taskId",stage,ordinal,position,status,"runId",reason) VALUES ($1,$4,'execute',1,1,'passed',$5,'x'),($2,$4,'review',1,2,'passed',$6,'x'),($3,$4,'verify',1,3,'failed',NULL,'x')`, [implAttempt, reviewAttempt, verifyAttempt, taskId, implRun, reviewRun]);
    await c.query(`INSERT INTO factory_candidates (id,"taskId",sha,repository,environment,scope,"runId") VALUES ($1,$2,$3,'o/r','device:x','repo',$4)`, [candidateId, taskId, sha, implRun]);
    await c.query(`UPDATE factory_tasks SET "candidateId"=$2 WHERE id=$1`, [taskId, candidateId]);
    await c.query('COMMIT'); c.release();

    const seedApproval = async (id: string, cand: string, tgt: string) => pool.query(`INSERT INTO factory_approvals (id,"taskId","candidateId","attemptId","userId","principalId","humanSessionId","eventId",request,candidate,action,target,"evidenceDigest",evidence,"approvedRevision","publishAttemptId","publishRevision","expiresAt") VALUES ($1,$2,$3,$4,'owner','session:s','s',$5,'{}','{}','deploy_preview',$6,'d','[]',1,$4,1,now()+interval '1 hour')`, [id, taskId, cand, verifyAttempt, randomUUID(), tgt]);
    await seedApproval(approvalId, candidateId, 'preview');
    const pub = randomUUID();
    await pool.query(`INSERT INTO factory_publications (id,"approvalId","taskId","candidateId",action,target,"eventId",request,status) VALUES ($1,$2,$3,$4,'deploy_preview','preview',$5,'{}','failed')`, [pub, approvalId, taskId, candidateId, randomUUID()]);
    await assert.rejects(pool.query(`UPDATE factory_publications SET status='bogus' WHERE id=$1`, [pub]), /factory_publications_status_v2_check/);

    const store = createFactoryStore(pool, async () => true, null, { independent: async () => true });
    const service = createFactoryApprovals(pool, async () => true, store);
    const state = async () => {
      const approval = (await service.ledger({ userId: 'owner' }, taskId)).approvals.find((a: { id: string }) => a.id === approvalId);
      return { gone: approval.invalidationReason !== null, invalidationReason: approval.invalidationReason };
    };
    const binding = async () => { const { rows: [t] } = await pool.query(`SELECT id AS "taskId","issueId","attemptId",revision,"candidateId" FROM factory_tasks WHERE id=$1`, [taskId]); return t; };
    // retry keeps the same candidate: the approval still counts.
    await store.apply('owner', await binding(), randomUUID(), { action: 'retry', reason: 'flake' });
    assert.deepEqual(await state(), { gone: false, invalidationReason: null });
    await pool.query(`UPDATE factory_tasks SET status='failed' WHERE id=$1`, [taskId]);
    await pool.query(`UPDATE factory_attempts SET status='failed' WHERE id=(SELECT "attemptId" FROM factory_tasks WHERE id=$1)`, [taskId]);
    // repair drops the candidate: every approval of the old one reads as superseded.
    await store.apply('owner', await binding(), randomUUID(), { action: 'repair', reason: 'fix it' });
    assert.deepEqual(await state(), { gone: true, invalidationReason: 'candidateSuperseded' });
    await pool.query(`UPDATE factory_tasks SET status='failed' WHERE id=$1`, [taskId]);
    await pool.query(`UPDATE factory_attempts SET status='failed' WHERE id=(SELECT "attemptId" FROM factory_tasks WHERE id=$1)`, [taskId]);
    await store.apply('owner', await binding(), randomUUID(), { action: 'retry', reason: 'again' });
    assert.deepEqual(await state(), { gone: true, invalidationReason: 'candidateSuperseded' }, 'still superseded after a later retry');
    // A revoked approval reads as revoked, not superseded.
    await pool.query(`UPDATE factory_approvals SET "revokedAt"=now() WHERE id=$1`, [approvalId]);
    assert.deepEqual(await state(), { gone: false, invalidationReason: null });

    // BE-4 retry: the old logical UNIQUE is gone; the partial key ignores failed rows.
    const { rows: keys } = await pool.query(`SELECT c.relname, i.indisvalid, pg_get_expr(i.indpred, i.indrelid) AS pred FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid WHERE c.relname='factory_publications_active_key'`);
    assert.deepEqual(keys, [{ relname: 'factory_publications_active_key', indisvalid: true, pred: "(status <> 'failed'::text)" }]);
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM pg_constraint WHERE conname='factory_publications_taskId_candidateId_action_target_key'`)).rows[0].n, 0);
    const [a2, a3, a4] = [randomUUID(), randomUUID(), randomUUID()];
    for (const id of [a2, a3, a4]) await seedApproval(id, candidateId, 'preview');
    const reserve = (approvalId: string) => pool.query(
      `INSERT INTO factory_publications (id,"approvalId","taskId","candidateId",action,target,"eventId",request,status)
       VALUES ($1,$2,$3,$4,'deploy_preview','preview',$5,'{}','reserved')`,
      [randomUUID(), approvalId, taskId, candidateId, randomUUID()],
    );
    const attempts = await Promise.allSettled([reserve(a2), reserve(a3)]);
    assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
    const conflict = attempts.find(result => result.status === 'rejected');
    assert.equal(conflict?.reason.constraint, 'factory_publications_active_key');
    await assert.rejects(reserve(a4), { constraint: 'factory_publications_active_key' });
    const active = await pool.query(`SELECT status FROM factory_publications WHERE "taskId"=$1 ORDER BY "createdAt"`, [taskId]);
    assert.deepEqual(active.rows.map(row => row.status), ['failed', 'reserved']);

    // A failed historical publication stays terminal through the browser and service paths.
    const actor = { userId: 'owner', sessionId: 's' };
    await pool.query(`INSERT INTO "session" (id,"userId",token,"expiresAt","createdAt","updatedAt")
      VALUES ($1,$2,$3,now()+interval '1 hour',now(),now())`, [actor.sessionId, actor.userId, randomUUID()]);
    const snap = async (id: string) => (await pool.query(`SELECT to_jsonb(p) AS j FROM factory_publications p WHERE id=$1`, [id])).rows[0].j;
    const aF = randomUUID();
    await seedApproval(aF, candidateId, 'preview');
    const req = { binding: await binding(), eventId: randomUUID(), approvalId: aF, action: 'deploy_preview', target: 'preview', targetEnvironment: 'preview' };
    const fpub = randomUUID();
    await pool.query(`INSERT INTO factory_publications (id,"approvalId","taskId","candidateId",action,target,"eventId",request,status,receipt) VALUES ($1,$2,$3,$4,'deploy_preview','preview',$5,$6,'failed','{"operationId":"dpl_err"}')`, [fpub, aF, taskId, candidateId, req.eventId, JSON.stringify(req)]);
    const failedRow = await snap(fpub);
    const input = { ...req, publicationId: fpub };
    await assert.rejects(service.reconcile(actor, input), (error: unknown) =>
      error instanceof PublicationDeferred && error.state === 'failed');
    const http = await handleFactoryApproval(service, {
      actor, authorization: null, method: 'POST', taskId, origin: 'https://app.example', url: 'https://app.example/x',
      body: { operation: 'reconcile', input },
    });
    assert.deepEqual(http, { status: 409, body: { error: 'factoryPublicationFailed', publicationId: fpub, status: 'failed', nextOperation: null } });
    await assert.rejects(service.publish(actor, req), (error: unknown) =>
      error instanceof FactoryError && error.code === 'factoryPublicationUnavailable');
    assert.deepEqual(await snap(fpub), failedRow);
  } finally {
    await dropTestDatabase(adminPool, name, pool);
    await adminPool.end();
  }
});

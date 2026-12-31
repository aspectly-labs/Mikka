import { seedFactory194Candidate } from '../../tests/helpers/factory194';
import { withPoolTransaction } from '../db/pool-transaction';
import { approvalEvidence } from './evidence';
import { factoryCheckIndependent } from './check-independence';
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
import { changeSchema } from './contract';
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

test('only successful activations can replay and a superseded candidate invalidates its approvals', { skip: !base, timeout: 120_000 }, async () => {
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
    const [deviceId, agentId, issueId, taskId, approvalAttempt, candidateId, approvalId] = Array.from({ length: 7 }, () => randomUUID());
    const candidate = { sha: 'b'.repeat(40), environment: `device:${deviceId}`, repository: 'https://github.com/o/r.git', scope: 'repo' };
    await pool.query(`INSERT INTO "user" (id,name,email,"emailVerified","createdAt","updatedAt") VALUES ('owner','O','o@example.invalid',true,now(),now()),('other','X','x@example.invalid',true,now(),now())`);
    await pool.query(`INSERT INTO devices (id,"ownerId",name,harnesses,"lastSeenAt","sessionOpenedAt") VALUES ($1,'owner','Mac','[]',now(),now())`, [deviceId]);
    await pool.query(`INSERT INTO agents (id,"userId",name,harness) VALUES ($1,'owner','Coder','codex')`, [agentId]);
    const workspaceId = await seedFixtureWorkspace(pool, 'owner');
    await pool.query(`INSERT INTO issues (id,"userId",title,content,status,priority,"workspaceId","ownershipState") VALUES ($1,'owner','Fixture','{}','todo','normal',$2,'bound')`, [issueId, workspaceId]);
    const sourceEventId = randomUUID();
    await pool.query(`INSERT INTO coordinator_events (id,"userId",kind,"dedupeKey",payload) VALUES ($1,'owner','user_message',$2,'{"text":"synthetic"}')`, [sourceEventId, sourceEventId]);
    const store = createFactoryStore(pool, async () => true, null, { independent: factoryCheckIndependent });
    const evidence = await withPoolTransaction(pool, async tx => {
      await tx.query(`INSERT INTO factory_tasks (id,"userId","workspaceId","issueId","sourceEventId",route,stage,status,"attemptId",revision,reason)
        VALUES ($1,'owner',$2,$3,$4,'{}','approval','pending',$5,1,'Awaiting approval')`,
      [taskId, workspaceId, issueId, sourceEventId, approvalAttempt]);
      await seedFactory194Candidate(tx, { id: taskId, userId: 'owner', workspaceId, issueId, sourceEventId, candidateId },
        candidate, { agentId, deviceId, url: 'https://github.com/o/r/pull/7' });
      await tx.query(`INSERT INTO factory_attempts (id,"taskId","candidateId",stage,ordinal,position,status,reason,output)
        VALUES ($1,$2,$3,'approval',1,3,'pending','Awaiting approval',$4)`,
      [approvalAttempt, taskId, candidateId, { requestEpoch: sourceEventId }]);
      return approvalEvidence(tx, await store.lockTask(tx, 'owner', taskId));
    });
    assert.deepEqual(evidence.manifest.artifacts.map(artifact => artifact.stage), ['execute', 'review']);
    const actor = { userId: 'owner', sessionId: 's' };
    await pool.query(`INSERT INTO "session" (id,"userId",token,"expiresAt","createdAt","updatedAt")
      VALUES ($1,$2,$3,now()+interval '1 hour',now(),now())`, [actor.sessionId, actor.userId, randomUUID()]);
    const target = { action: 'activate_skill', target: 'mikka-builtin:run-report', targetEnvironment: 'preview' };
    const approval = { binding: { taskId, revision: 1 }, candidate: evidence.manifest.candidate, eventId: randomUUID(), ...target };
    const seedApproval = async (id: string, eventId = randomUUID()) => pool.query(`INSERT INTO factory_approvals
      (id,"taskId","candidateId","attemptId","userId","principalId","humanSessionId","eventId",request,candidate,action,target,evidence,"approvedRevision","publishAttemptId","publishRevision","expiresAt")
      VALUES ($1,$2,$3,$4,'owner','session:s','s',$5,$6,$7,$8,$9,$10,1,$4,1,now())`,
    [id, taskId, candidateId, approvalAttempt, eventId, { ...approval, eventId }, approval.candidate,
      target.action, target.target, evidence.manifest]);
    await seedApproval(approvalId, approval.eventId);
    const binding = async () => { const { rows: [t] } = await pool.query(`SELECT id AS "taskId","issueId","attemptId",revision,"candidateId" FROM factory_tasks WHERE id=$1`, [taskId]); return t; };
    const publicationId = randomUUID();
    const request = { ...target, approvalId, binding: await binding(), eventId: randomUUID() };
    await pool.query(`INSERT INTO factory_publications (id,"approvalId","taskId","candidateId",action,target,"eventId",request,status)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'failed')`, [publicationId, approvalId, taskId, candidateId, target.action, target.target, request.eventId, request]);
    await assert.rejects(pool.query(`UPDATE factory_publications SET status='bogus' WHERE id=$1`, [publicationId]), /factory_publications_status_v2_check/);

    const service = createFactoryApprovals(pool, async () => true, store, {
      readRegisteredCandidate: async () => assert.fail('replay must never start activation'),
      passingEvaluation: async () => assert.fail('replay must never rerun a judgment'),
    });
    assert.equal(changeSchema.safeParse({ action: 'retry_publication', publicationId, reason: 'retry' }).success, false);
    const publication = async () => (await pool.query('SELECT * FROM factory_publications WHERE id=$1', [publicationId])).rows[0];
    for (const status of ['reserved', 'uncertain', 'failed']) {
      await pool.query('UPDATE factory_publications SET status=$2 WHERE id=$1', [publicationId, status]);
      const before = await service.ledger(actor, taskId);
      assert.deepEqual(before.publications, []);
      const stored = await publication();
      assert.equal(stored.status, status);
      const task = await store.read(actor.userId, taskId);
      await assert.rejects(service.approve(actor, approval), { code: 'factoryPublicationReceiptRequired' });
      const response = await handleFactoryApproval(service, {
        actor, authorization: null, method: 'POST', taskId, origin: 'https://app.example', url: 'https://app.example/x',
        body: { operation: 'reconcile', input: { ...request, publicationId } },
      });
      assert.deepEqual(response, { status: 409, body: { error: 'factoryPublicationReceiptRequired' } });
      assert.deepEqual(await publication(), stored);
      assert.deepEqual(await service.ledger(actor, taskId), before);
      assert.deepEqual(await store.read(actor.userId, taskId), task);
    }
    const state = async () => {
      const approval = (await service.ledger({ userId: 'owner' }, taskId)).approvals.find((a: { id: string }) => a.id === approvalId);
      return { gone: approval.invalidationReason !== null, invalidationReason: approval.invalidationReason };
    };
    assert.deepEqual(await state(), { gone: false, invalidationReason: null });
    // repair drops the candidate: every approval of the old one reads as superseded.
    const repaired = await store.apply('owner', await binding(), randomUUID(), { action: 'repair', reason: 'fix it' });
    assert.equal(repaired.task.stage, 'execute');
    assert.equal(repaired.task.candidateId, null);
    assert.deepEqual(await state(), { gone: true, invalidationReason: 'candidateSuperseded' });
    await pool.query(`UPDATE factory_tasks SET status='failed' WHERE id=$1`, [taskId]);
    await pool.query(`UPDATE factory_attempts SET status='failed' WHERE id=(SELECT "attemptId" FROM factory_tasks WHERE id=$1)`, [taskId]);
    await store.apply('owner', await binding(), randomUUID(), { action: 'retry', reason: 'again' });
    assert.deepEqual(await state(), { gone: true, invalidationReason: 'candidateSuperseded' }, 'still superseded after a later retry');
    // A revoked approval reads as revoked, not superseded.
    await pool.query(`UPDATE factory_approvals SET "revokedAt"=now() WHERE id=$1`, [approvalId]);
    assert.deepEqual(await state(), { gone: false, invalidationReason: null });

    // Verify the migration and the database uniqueness guard independently of the task lock.
    const { rows: keys } = await pool.query(`SELECT c.relname, i.indisvalid, pg_get_expr(i.indpred, i.indrelid) AS pred FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid WHERE c.relname='factory_publications_active_key'`);
    assert.deepEqual(keys, [{ relname: 'factory_publications_active_key', indisvalid: true, pred: "(status <> 'failed'::text)" }]);
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM pg_constraint WHERE conname='factory_publications_taskId_candidateId_action_target_key'`)).rows[0].n, 0);
    const [a2, a3, a4] = [randomUUID(), randomUUID(), randomUUID()];
    for (const id of [a2, a3, a4]) await seedApproval(id);
    const publish = (approvalId: string) => pool.query(
      `INSERT INTO factory_publications (id,"approvalId","taskId","candidateId",action,target,"eventId",request,status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'{}','succeeded')`,
      [randomUUID(), approvalId, taskId, candidateId, target.action, target.target, randomUUID()],
    );
    const attempts = await Promise.allSettled([publish(a2), publish(a3)]);
    assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
    const conflict = attempts.find(result => result.status === 'rejected');
    assert.equal(conflict?.reason.constraint, 'factory_publications_active_key');
    await assert.rejects(publish(a4), { constraint: 'factory_publications_active_key' });
    const active = await pool.query(`SELECT status FROM factory_publications WHERE "taskId"=$1 ORDER BY "createdAt"`, [taskId]);
    assert.deepEqual(active.rows.map(row => row.status), ['failed', 'succeeded']);
  } finally {
    await dropTestDatabase(adminPool, name, pool);
    await adminPool.end();
  }
});

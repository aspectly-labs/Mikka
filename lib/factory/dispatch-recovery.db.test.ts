import { withPoolTransaction } from '../db/pool-transaction';
import { freezeWorkerDefinition } from '../agent-kit/worker';
import { seedFixtureWorkspace } from '../../tests/helpers/task-workspace';
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { Pool } from 'pg';
import { orderMigrations } from '../../scripts/migration-order.mjs';
import { createFactoryDispatchRecovery, recordFactoryDispatchFailure } from './dispatch-recovery';
import { createTestDatabase, dropTestDatabase } from '../../tests/support/drop-test-database';
import { disposableDatabase, E2E_DB_RULE } from '../../tests/helpers/e2e-target.mjs';

const available = disposableDatabase();
if (!available && (process.env.REQUIRE_DB === '1' || process.env.GITHUB_ACTIONS === 'true')) throw new Error(E2E_DB_RULE);

test('dispatch failure, status and exactly-once re-dispatch on a real database', { skip: !available, timeout: 120_000 }, async () => {
  const admin = new URL(process.env.E2E_DATABASE_URL!);
  const name = `fac_x_${randomUUID().replaceAll('-', '')}_e2e`;
  const adminPool = new Pool({ connectionString: admin.toString(), max: 1 });
  await createTestDatabase(adminPool, name, 'template0');
  const target = new URL(admin.toString()); target.pathname = `/${name}`;
  const pool = new Pool({ connectionString: target.toString(), max: 8 });
  try {
    const dir = new URL('../../drizzle/', import.meta.url);
    for (const f of orderMigrations((await readdir(dir)).filter(f => f.endsWith('.sql')))) await pool.query(await readFile(new URL(f, dir), 'utf8'));
    const recovery = createFactoryDispatchRecovery(pool, async () => false);
    const [deviceId, agentId, issueId, eventId] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await pool.query(`INSERT INTO "user" (id,name,email,"emailVerified","createdAt","updatedAt") VALUES ('owner','O','o@example.invalid',true,now(),now()),('other','X','x@example.invalid',true,now(),now())`);
    await pool.query(`INSERT INTO devices (id,"ownerId",name,harnesses,"lastSeenAt") VALUES ($1,'owner','Mac','[{"harness":"codex","installed":true}]',now()-interval '10 minutes')`, [deviceId]);
    await pool.query(`INSERT INTO agents (id,"userId",name,harness) VALUES ($1,'owner','Coder','codex')`, [agentId]);
    await pool.query(`INSERT INTO issues (id,"userId",title,content,status,priority,"workspaceId","ownershipState") VALUES ($1,'owner','Fixture','{}','todo','normal',$2,'bound')`, [issueId, await seedFixtureWorkspace(pool, 'owner')]);
    await pool.query(`INSERT INTO coordinator_events (id,"userId",kind,"dedupeKey",payload) VALUES ($1,'owner','user_message',$2,'{"text":"synthetic"}')`, [eventId, eventId]);
    async function task(status = 'queued') {
      const [taskId, attemptId, runId] = [randomUUID(), randomUUID(), randomUUID()];
      await withPoolTransaction(pool, async tx => {
        await tx.query(`INSERT INTO agent_runs (id,"userId","agentId","deviceId","issueId",status,kind,prompt) VALUES ($1,'owner',$2,$3,$4,$5,'implement','p')`, [runId, agentId, deviceId, issueId, status]);
        await tx.query(`INSERT INTO factory_tasks (id,"userId","issueId","sourceEventId",route,stage,status,"attemptId",reason) VALUES ($1,'owner',$2,$3,'{}','execute','running',$4,'fixture')`, [taskId, issueId, randomUUID(), attemptId]);
        await tx.query(`INSERT INTO factory_attempts (id,"taskId",stage,ordinal,position,status,"runId",reason) VALUES ($1,$2,'execute',1,1,'running',$3,'fixture')`, [attemptId, taskId, runId]);
      });
      return { taskId, runId };
    }
    const events = async (kind?: string) => (await pool.query(`SELECT 1 FROM coordinator_events${kind ? ' WHERE kind=$1' : ''}`, kind ? [kind] : [])).rowCount;
    const record = (runId: string) => withPoolTransaction(pool, tx => recordFactoryDispatchFailure(tx, 'owner', runId, null));
    // Write path: a run queued on the offline device records one failure event, however often the queue path repeats.
    const a = await task();
    assert.equal(await record(a.runId), 'deviceOffline');
    assert.equal(await record(a.runId), 'deviceOffline');
    assert.equal(await events('run_dispatch_failed'), 1, 'one failure event per run and reason');
    // b: queued without an event (device dropped after queueing); running: already claimed.
    const b = await task(), running = await task('running');
    assert.equal(await record(running.runId), null, 'a claimed run is not a dispatch failure');

    // GET is strictly read-only (BE-16): reasonCode computed live, table unchanged.
    const before = await events();
    assert.equal(await recovery.status('other', a.taskId), null, 'other owner sees nothing');
    const first = await recovery.status('owner', b.taskId);
    assert.equal(first?.failure?.reasonCode, 'deviceOffline');
    assert.equal(first?.device?.online, false);
    assert.equal(first?.clarification?.options[1].action, 'cloudKeySettings');
    assert.equal((await recovery.status('owner', running.taskId))?.failure, null);
    assert.equal(await events(), before, 'reading status does not dispatch');

    assert.deepEqual(await recovery.deviceOnline('owner', deviceId, true), [], 'still offline: nothing resumes');
    await pool.query(`UPDATE devices SET "lastSeenAt"=now(),"sessionOpenedAt"=now(),"sessionClosedAt"=NULL WHERE id=$1`, [deviceId]);
    assert.deepEqual(await recovery.deviceOnline('owner', deviceId, false), [a.runId], 'already online before: only the run with a failure event');
    // Concurrent session reports right after coming back: each pending run gets exactly one re-dispatch.
    const results = await Promise.all([recovery.deviceOnline('owner', deviceId, true), recovery.deviceOnline('owner', deviceId, true)]);
    assert.deepEqual(results.flat(), [b.runId]);
    assert.deepEqual(await recovery.deviceOnline('owner', deviceId, true), [], 'idempotent on repeat');
    assert.equal(await events('run_redispatched'), 2, 'exactly one run_redispatched per run');
    assert.equal((await pool.query(`SELECT 1 FROM agent_runs WHERE status='queued'`)).rowCount, 2, 'nothing queued twice');
    assert.equal((await recovery.status('owner', a.taskId))?.device?.online, true);
    assert.equal((await recovery.status('owner', a.taskId))?.cloudDispatchAvailable, false, 'cloud dispatch off until #438');

    const blocked = await task();
    const chosen = freezeWorkerDefinition({ harness: 'claude_code', instructions: '', prompt: 'p', parent: null, executionId: null });
    await pool.query('UPDATE agent_runs SET "agentDefinition"=$2 WHERE id=$1', [blocked.runId, chosen]);
    assert.equal((await recovery.status('owner', blocked.taskId))?.failure?.reasonCode, 'harnessUnavailable');
    assert.equal(await record(blocked.runId), 'harnessUnavailable');
    assert.equal(await record(b.runId), null);
    assert.deepEqual(await recovery.deviceOnline('owner', deviceId), []);
    await pool.query('UPDATE devices SET harnesses=$2 WHERE id=$1', [deviceId, JSON.stringify([{ harness: 'claude_code', installed: true }])]);
    assert.deepEqual(await recovery.deviceOnline('owner', deviceId), [blocked.runId]);
    const cloud = await recovery.switchToCloud('owner', a.taskId);
    assert.deepEqual([cloud.status, cloud.body.error], [409, 'cloudDispatchUnavailable']);
    assert.equal((await recovery.switchToCloud('other', a.taskId)).status, 404);
  } finally {
    await dropTestDatabase(adminPool, name, pool);
    await adminPool.end();
  }
});

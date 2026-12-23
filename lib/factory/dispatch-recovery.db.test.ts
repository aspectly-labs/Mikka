import { seedFixtureWorkspace } from '../../tests/helpers/task-workspace';
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { Pool } from 'pg';
import { orderMigrations } from '../../scripts/migration-order.mjs';
import { createFactoryDispatchRecovery, recordFactoryDispatchFailure } from './dispatch-recovery';
import { handleFactoryDispatchRecovery } from './dispatch-recovery-http';
import { freezeWorkerDefinition } from '../agent-kit/worker';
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

test('dispatch failure, status and exactly-once re-dispatch on a real database', { skip: !base, timeout: 120_000 }, async t => {
  const admin = guarded(base!);
  const name = `fac_x_${randomUUID().replaceAll('-', '')}_e2e`;
  const adminPool = new Pool({ connectionString: admin.toString(), max: 1 });
  await createTestDatabase(adminPool, name, 'template0');
  const target = new URL(admin.toString()); target.pathname = `/${name}`; guarded(target.toString());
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
      await pool.query(`INSERT INTO agent_runs (id,"userId","agentId","deviceId","issueId",status,kind,prompt) VALUES ($1,'owner',$2,$3,$4,$5,'implement','p')`, [runId, agentId, deviceId, issueId, status]);
      const c = await pool.connect();
      await c.query('BEGIN');
      await c.query(`INSERT INTO factory_tasks (id,"userId","issueId","sourceEventId",route,stage,status,"attemptId",reason) VALUES ($1,'owner',$2,$3,'{}','execute','running',$4,'fixture')`, [taskId, issueId, randomUUID(), attemptId]);
      await c.query(`INSERT INTO factory_attempts (id,"taskId",stage,ordinal,position,status,"runId",reason) VALUES ($1,$2,'execute',1,1,'running',$3,'fixture')`, [attemptId, taskId, runId]);
      await c.query('COMMIT'); c.release();
      return { taskId, attemptId, runId };
    }
    const events = async (kind?: string) => (await pool.query(`SELECT 1 FROM coordinator_events${kind ? ' WHERE kind=$1' : ''}`, kind ? [kind] : [])).rowCount;
    const record = async (runId: string, attemptId: string | null = null) => {
      const c = await pool.connect();
      try { return await recordFactoryDispatchFailure(c, 'owner', runId, attemptId); } finally { c.release(); }
    };
    // Write path: a run queued on the offline device records one failure event, however often the queue path repeats.
    const a = await task();
    assert.equal(await record(a.runId), 'deviceOffline');
    assert.equal(await record(a.runId), 'deviceOffline');
    assert.equal(await events('run_dispatch_failed'), 1, 'one failure event per run and reason');
    // b: queued without an event (device dropped after queueing); running: already claimed.
    const b = await task(), running = await task('running');
    assert.equal(await record(running.runId), null, 'a claimed run is not a dispatch failure');

    // GET is strictly read-only (BE-16): reasonCode computed live, table unchanged.
    // Full-row hash of every table the status read could plausibly touch: coordinator_events, agent_runs, devices and all factory_* tables.
    const { rows: watched } = await pool.query(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'
      AND (table_name IN ('coordinator_events','agent_runs','devices') OR table_name LIKE 'factory\\_%') ORDER BY 1`);
    assert.ok(watched.length >= 5 && ['agent_runs', 'devices', 'coordinator_events', 'factory_tasks', 'factory_attempts'].every(t => watched.some(w => w.t === t)), 'snapshot covers the expected tables');
    const snapshot = async () => Object.fromEntries(await Promise.all(watched.map(async ({ t }) =>
      [t, (await pool.query(`SELECT count(*)::int AS n, md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) AS h FROM "${t}" x`)).rows[0]])));
    const before = await snapshot();
    assert.equal(await recovery.status('other', a.taskId), null, 'other owner sees nothing');
    const first = await recovery.status('owner', b.taskId);
    assert.equal(first?.failure?.reasonCode, 'deviceOffline');
    assert.equal(first?.device?.online, false);
    assert.equal(first?.clarification?.options[1].action, 'cloudKeySettings');
    assert.equal((await recovery.status('owner', running.taskId))?.failure, null);
    // a has a run_dispatch_failed event, so a write to coordinator_events keyed on its run would touch rows.
    assert.equal((await recovery.status('owner', a.taskId))?.failure?.reasonCode, 'deviceOffline');
    assert.deepEqual(await snapshot(), before, 'GET wrote nothing');

    assert.deepEqual(await recovery.deviceOnline('owner', deviceId, true), [], 'still offline: nothing resumes');
    await pool.query(`UPDATE devices SET "lastSeenAt"=now(),"sessionOpenedAt"=now(),"sessionClosedAt"=NULL WHERE id=$1`, [deviceId]);
    assert.deepEqual(await recovery.deviceOnline('owner', deviceId, false), [a.runId], 'already online before: only the run with a failure event');
    // Concurrent session reports right after coming back: each pending run gets exactly one re-dispatch.
    const results = await Promise.all(Array.from({ length: 6 }, () => recovery.deviceOnline('owner', deviceId, true)));
    assert.deepEqual(results.flat(), [b.runId]);
    assert.deepEqual(await recovery.deviceOnline('owner', deviceId, true), [], 'idempotent on repeat');
    assert.equal(await events('run_redispatched'), 2, 'exactly one run_redispatched per run');
    assert.equal((await pool.query(`SELECT 1 FROM agent_runs WHERE status='queued'`)).rowCount, 2, 'nothing queued twice');
    assert.equal((await recovery.status('owner', a.taskId))?.device?.online, true);
    assert.equal((await recovery.status('owner', a.taskId))?.cloudDispatchAvailable, false, 'cloud dispatch off until #438');

    // QA: two re-dispatches racing on a fresh run, 20 rounds. Exactly one run_redispatched row per run,
    // one winner, nothing rejected. The dedupeKey unique constraint is what guarantees it.
    for (let round = 0; round < 20; round++) {
      const c = await task();
      const settled = await Promise.allSettled([recovery.deviceOnline('owner', deviceId, true), recovery.deviceOnline('owner', deviceId, true)]);
      assert.deepEqual(settled.filter(r => r.status === 'rejected'), [], 'no error leaks out');
      const won = settled.flatMap(r => r.status === 'fulfilled' ? r.value : []);
      assert.deepEqual(won, [c.runId], 'exactly one dispatch');
      assert.equal((await pool.query(`SELECT 1 FROM coordinator_events WHERE kind='run_redispatched' AND "dedupeKey"=$1`, [`run_redispatched:${c.runId}`])).rowCount, 1);
      await pool.query(`UPDATE agent_runs SET status='running' WHERE id=$1`, [c.runId]);
    }
    const cloud = await recovery.switchToCloud('owner', a.taskId);
    assert.deepEqual([cloud.status, cloud.body.error], [409, 'cloudDispatchUnavailable']);
    assert.equal((await recovery.switchToCloud('other', a.taskId)).status, 404);
    await t.test('status and initial failure follow the frozen Run harness, with old-run Agent fallback', async () => {
      const chooseInstalled = (harness: 'codex' | 'claude_code') => pool.query('UPDATE devices SET harnesses=$2::jsonb WHERE id=$1', [deviceId, JSON.stringify([{ harness, installed: true }])]);
      const frozen = async () => {
        const current = await task();
        const definition = freezeWorkerDefinition({ harness: 'claude_code', instructions: '', prompt: 'p', parent: null, executionId: null });
        await pool.query(`UPDATE agent_runs SET "agentDefinition"=$2::jsonb WHERE id=$1`, [current.runId, JSON.stringify(definition)]);
        return current;
      };
      const explain = async (taskId: string) => {
        const result = await handleFactoryDispatchRecovery(recovery, { userId: 'owner', taskId, action: 'status' });
        assert.equal(result.status, 200);
        assert.equal(result.headers['Cache-Control'], 'private, no-store');
        return result.body.failure;
      };
      const missing = await frozen(), legacy = await task();
      // The registered Agent is Codex, but this Run was frozen on Claude.
      await chooseInstalled('codex');
      assert.deepEqual(await explain(missing.taskId), { reasonCode: 'harnessUnavailable' });
      assert.equal(await record(missing.runId, missing.attemptId), 'harnessUnavailable');
      assert.equal(await record(missing.runId, missing.attemptId), 'harnessUnavailable');
      assert.equal(await explain(legacy.taskId), null, 'a historical Run still follows its Agent');
      assert.equal(await record(legacy.runId, legacy.attemptId), null);

      await chooseInstalled('claude_code');
      const ready = await frozen();
      assert.equal(await explain(missing.taskId), null, 'restoring the frozen CLI clears the live reason');
      assert.equal(await explain(ready.taskId), null, 'the live Agent CLI is not an extra requirement for the projection');
      assert.equal(await record(ready.runId, ready.attemptId), null, 'no initial failure for a supported frozen CLI');
      assert.deepEqual(await explain(legacy.taskId), { reasonCode: 'harnessUnavailable' });
      assert.equal(await record(legacy.runId, legacy.attemptId), 'harnessUnavailable', 'legacy absent snapshot retains the existing Agent fallback');

      const { rows: receipts } = await pool.query(`SELECT kind,payload FROM coordinator_events
        WHERE "runId"=$1 AND kind='run_dispatch_failed'`, [missing.runId]);
      assert.deepEqual(receipts, [{ kind: 'run_dispatch_failed', payload: { taskId: missing.taskId, deviceId, reasonCode: 'harnessUnavailable' } }]);
      const { rows: state } = await pool.query(`SELECT status,"deviceId" FROM agent_runs WHERE id=ANY($1::uuid[])`, [[missing.runId, ready.runId, legacy.runId]]);
      assert.deepEqual(state, Array.from({ length: 3 }, () => ({ status: 'queued', deviceId })), 'the projection and outcome never alter scheduling or custody');
    });
  } finally {
    await dropTestDatabase(adminPool, name, pool);
    await adminPool.end();
  }
});

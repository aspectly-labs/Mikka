import { seedFixtureWorkspace } from '../../tests/helpers/task-workspace';
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { Pool } from 'pg';
import { orderMigrations } from '../../scripts/migration-order.mjs';
import { recordFactoryDispatchFailure, redispatchQueuedFactoryRuns } from './dispatch-recovery';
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

test('dispatch failure and exactly-once owner re-dispatch on a real database', { skip: !base, timeout: 120_000 }, async () => {
  const admin = guarded(base!);
  const name = `fac_x_${randomUUID().replaceAll('-', '')}_e2e`;
  const adminPool = new Pool({ connectionString: admin.toString(), max: 1 });
  await createTestDatabase(adminPool, name, 'template0');
  const target = new URL(admin.toString()); target.pathname = `/${name}`; guarded(target.toString());
  const pool = new Pool({ connectionString: target.toString(), max: 8 });
  try {
    const dir = new URL('../../drizzle/', import.meta.url);
    for (const f of orderMigrations((await readdir(dir)).filter(f => f.endsWith('.sql')))) await pool.query(await readFile(new URL(f, dir), 'utf8'));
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
    const record = async ({ runId, attemptId }: { runId: string; attemptId: string }, userId = 'owner') => {
      const client = await pool.connect();
      try { return await recordFactoryDispatchFailure(client, userId, runId, attemptId); }
      finally { client.release(); }
    };
    const reconnect = (wasUnavailable: boolean) => redispatchQueuedFactoryRuns(pool, 'owner', deviceId, wasUnavailable);
    // Write path: a run queued on the offline device records one failure event, however often the queue path repeats.
    const a = await task();
    assert.equal(await record(a), 'deviceOffline');
    assert.equal(await record(a), 'deviceOffline');
    assert.equal(await events('run_dispatch_failed'), 1, 'one failure event per run and reason');
    const failure = await pool.query(`SELECT payload FROM coordinator_events WHERE "dedupeKey"=$1 AND "userId"='owner'`,
      [`run_dispatch_failed:${a.runId}:deviceOffline`]);
    assert.deepEqual(failure.rows[0].payload, { taskId: a.taskId, deviceId, reasonCode: 'deviceOffline' });
    // b: queued without an event (device dropped after queueing); running: already claimed.
    const b = await task(), running = await task('running');
    assert.equal(await record(running), null, 'a claimed run is not a dispatch failure');

    // Rejected dispatches and reconnects leave all run, device, event and Factory rows untouched.
    const { rows: watched } = await pool.query(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'
      AND (table_name IN ('coordinator_events','agent_runs','devices') OR table_name LIKE 'factory\\_%') ORDER BY 1`);
    assert.ok(watched.length >= 5 && ['agent_runs', 'devices', 'coordinator_events', 'factory_tasks', 'factory_attempts'].every(t => watched.some(w => w.t === t)), 'snapshot covers the expected tables');
    const snapshot = async () => Object.fromEntries(await Promise.all(watched.map(async ({ t }) =>
      [t, (await pool.query(`SELECT count(*)::int AS n, md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) AS h FROM "${t}" x`)).rows[0]])));
    const offline = await snapshot();
    assert.deepEqual(await reconnect(true), [], 'still offline: nothing resumes');
    assert.deepEqual(await snapshot(), offline);
    await pool.query(`UPDATE devices SET "lastSeenAt"=now(),"sessionOpenedAt"=now(),"sessionClosedAt"=NULL,enabled=false WHERE id=$1`, [deviceId]);
    const disabled = await snapshot();
    assert.deepEqual(await reconnect(true), [], 'a disabled device cannot resume runs');
    assert.equal(await record(b, 'other'), null, 'another owner cannot record a failure');
    assert.deepEqual(await snapshot(), disabled);
    await pool.query('UPDATE devices SET enabled=true WHERE id=$1', [deviceId]);
    const online = await snapshot();
    assert.deepEqual(await redispatchQueuedFactoryRuns(pool, 'other', deviceId, true), [], 'another owner cannot resume runs');
    assert.deepEqual(await snapshot(), online);
    assert.deepEqual(await reconnect(false), [a.runId], 'already online before: only the run with a failure event');
    // Concurrent session reports right after coming back: each pending run gets exactly one re-dispatch.
    const results = await Promise.all(Array.from({ length: 6 }, () => reconnect(true)));
    assert.deepEqual(results.flat(), [b.runId]);
    assert.deepEqual(await reconnect(true), [], 'idempotent on repeat');
    assert.equal(await events('run_redispatched'), 2, 'exactly one run_redispatched per run');
    assert.equal((await pool.query(`SELECT 1 FROM agent_runs WHERE status='queued'`)).rowCount, 2, 'nothing queued twice');

    // QA: two re-dispatches racing on a fresh run, 20 rounds. Exactly one run_redispatched row per run,
    // one winner, nothing rejected. The dedupeKey unique constraint is what guarantees it.
    for (let round = 0; round < 20; round++) {
      const c = await task();
      const settled = await Promise.allSettled([reconnect(true), reconnect(true)]);
      assert.deepEqual(settled.filter(r => r.status === 'rejected'), [], 'no error leaks out');
      const won = settled.flatMap(r => r.status === 'fulfilled' ? r.value : []);
      assert.deepEqual(won, [c.runId], 'exactly one dispatch');
      assert.equal((await pool.query(`SELECT 1 FROM coordinator_events WHERE kind='run_redispatched' AND "dedupeKey"=$1`, [`run_redispatched:${c.runId}`])).rowCount, 1);
      await pool.query(`UPDATE agent_runs SET status='running' WHERE id=$1`, [c.runId]);
    }
  } finally {
    await dropTestDatabase(adminPool, name, pool);
    await adminPool.end();
  }
});

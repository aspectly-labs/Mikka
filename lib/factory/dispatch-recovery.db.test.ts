import { withPoolTransaction } from '../db/pool-transaction';
import { freezeWorkerDefinition } from '../agent-kit/worker';
import { seedFixtureWorkspace } from '../../tests/helpers/task-workspace';
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { Pool } from 'pg';
import { orderMigrations } from '../../scripts/migration-order.mjs';
import { recordFactoryDispatchFailure, redispatchQueuedFactoryRuns } from './dispatch-recovery';
import { createTestDatabase, dropTestDatabase } from '../../tests/support/drop-test-database';
import { disposableDatabase, E2E_DB_RULE } from '../../tests/helpers/e2e-target.mjs';

const available = disposableDatabase();
if (!available && (process.env.REQUIRE_DB === '1' || process.env.GITHUB_ACTIONS === 'true')) throw new Error(E2E_DB_RULE);

test('dispatch failure and exactly-once owner re-dispatch honor the frozen CLI on a real database', { skip: !available, timeout: 120_000 }, async () => {
  const admin = new URL(process.env.E2E_DATABASE_URL!);
  const name = `fac_x_${randomUUID().replaceAll('-', '')}_e2e`;
  const adminPool = new Pool({ connectionString: admin.toString(), max: 1 });
  await createTestDatabase(adminPool, name, 'template0');
  const target = new URL(admin.toString()); target.pathname = `/${name}`;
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
      await withPoolTransaction(pool, async tx => {
        await tx.query(`INSERT INTO agent_runs (id,"userId","agentId","deviceId","issueId",status,kind,prompt) VALUES ($1,'owner',$2,$3,$4,$5,'implement','p')`, [runId, agentId, deviceId, issueId, status]);
        await tx.query(`INSERT INTO factory_tasks (id,"userId","issueId","sourceEventId",route,stage,status,"attemptId",reason) VALUES ($1,'owner',$2,$3,'{}','execute','running',$4,'fixture')`, [taskId, issueId, randomUUID(), attemptId]);
        await tx.query(`INSERT INTO factory_attempts (id,"taskId",stage,ordinal,position,status,"runId",reason) VALUES ($1,$2,'execute',1,1,'running',$3,'fixture')`, [attemptId, taskId, runId]);
      });
      return { taskId, attemptId, runId };
    }
    const events = async (kind: string) => (await pool.query('SELECT 1 FROM coordinator_events WHERE kind=$1', [kind])).rowCount;
    const record = ({ runId, attemptId }: { runId: string; attemptId: string }, userId = 'owner') =>
      withPoolTransaction(pool, tx => recordFactoryDispatchFailure(tx, userId, runId, attemptId));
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
    await pool.query(`UPDATE devices SET "sessionOpenedAt"=now()-interval '1 hour',"sessionClosedAt"=NULL,enabled=false WHERE id=$1`, [deviceId]);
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
    const results = await Promise.all([reconnect(true), reconnect(true)]);
    assert.deepEqual(results.flat(), [b.runId]);
    assert.deepEqual(await reconnect(true), [], 'idempotent on repeat');
    assert.equal(await events('run_redispatched'), 2, 'exactly one run_redispatched per run');
    assert.equal((await pool.query(`SELECT 1 FROM agent_runs WHERE status='queued'`)).rowCount, 2, 'nothing queued twice');

    const blocked = await task();
    const chosen = freezeWorkerDefinition({ harness: 'claude_code', instructions: '', prompt: 'p', parent: null, executionId: null });
    await pool.query('UPDATE agent_runs SET "agentDefinition"=$2 WHERE id=$1', [blocked.runId, chosen]);
    assert.equal(await record(blocked), 'harnessUnavailable');
    assert.equal(await record(b), null);
    const waiting = await snapshot();
    assert.deepEqual(await reconnect(false), [], 'a prior failure cannot bypass the frozen CLI');
    assert.deepEqual(await reconnect(true), [], 'a new session cannot bypass the frozen CLI');
    assert.deepEqual(await snapshot(), waiting);
    await pool.query('UPDATE devices SET harnesses=$2 WHERE id=$1', [deviceId, JSON.stringify([{ harness: 'claude_code', installed: true }])]);
    assert.deepEqual(await reconnect(false), [blocked.runId]);
    assert.deepEqual(await reconnect(false), [], 'installing the selected CLI resumes the run only once');
    assert.equal(await record(b), 'harnessUnavailable', 'a run without a frozen definition still requires the agent CLI');
  } finally {
    await dropTestDatabase(adminPool, name, pool);
    await adminPool.end();
  }
});

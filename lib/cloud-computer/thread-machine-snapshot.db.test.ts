import { seedFixtureWorkspace } from '../../tests/helpers/task-workspace'
import { templateModelsFixture } from '../../tests/support/template-models'
import { REGISTRATION_COMPLETE } from '../computer/registration-command'
// Thread-level filesystem snapshots: one image per task machine, only after a
// native safe point; restore only for the same queued task, owner, workspace,
// repository and template kind. Real migrations, fake provider; disposable
// *_e2e PG on loopback. Run with MIKKA_THREAD_SNAPSHOTS=1 (the suite sets it).
import assert from "node:assert/strict";
import test from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { Pool } from "pg";
import { orderMigrations } from "../../scripts/migration-order.mjs";
import { createTestDatabase, dropTestDatabase } from "../../tests/support/drop-test-database";

type UploadedFile = { path: string; data: string };
function uploadedFiles(path: string | UploadedFile[], body?: unknown): UploadedFile[] {
  return typeof path === 'string' ? [{ path, data: typeof body === 'string' ? body : '' }] : path;
}
function uploadedBootstrap(path: string | UploadedFile[], body?: unknown): { deviceId: string; credential: string } | undefined {
  const file = uploadedFiles(path, body).find(item => /^\/run\/mikka-viewer\/thread-[\w-]+\.json$/.test(item.path));
  return file ? JSON.parse(file.data) : undefined;
}

const url = process.env.E2E_DATABASE_URL;
if (url) {
  const u = new URL(url);
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(u.hostname), "loopback only");
  assert.match(u.pathname, /^\/[a-z0-9_]+_e2e$/, "database name must end in _e2e");
} else if (process.env.REQUIRE_DB === "1") assert.fail("REQUIRE_DB=1 needs E2E_DATABASE_URL");

test("thread filesystem snapshots and worker claims stay with the assigned task machine", { skip: !url, timeout: 180000 }, async (t) => {
  const admin = new Pool({ connectionString: url, max: 1 });
  const database = `thr_snap_${randomUUID().replaceAll("-", "")}_e2e`;
  await createTestDatabase(admin, database, 'template0');
  const target = new URL(url!);
  target.pathname = `/${database}`;
  const savedEnv: [string, string | undefined][] = [
    ['MIKKA_DATABASE_URL', process.env.MIKKA_DATABASE_URL], ['DATABASE_URL', process.env.DATABASE_URL],
    ['E2B_CODEX_TEMPLATE', process.env.E2B_CODEX_TEMPLATE], ['MIKKA_THREAD_SNAPSHOTS', process.env.MIKKA_THREAD_SNAPSHOTS],
    ['E2B_API_KEY', process.env.E2B_API_KEY], ['E2B_TEAM_ID', process.env.E2B_TEAM_ID],
    ['MIKKA_CLOUD_WORKER_URL', process.env.MIKKA_CLOUD_WORKER_URL], ['MIKKA_CLOUD_WORKER_SHA', process.env.MIKKA_CLOUD_WORKER_SHA],
  ];
  const templates = templateModelsFixture();
  const pool = new Pool({ connectionString: target.toString(), max: 4 });
  let appPool: Pool | undefined;
  try {
    const dir = new URL("../../drizzle/", import.meta.url);
    for (const f of orderMigrations((await readdir(dir)).filter((f) => f.endsWith(".sql"))))
      await pool.query(await readFile(new URL(f, dir), "utf8"));
    process.env.MIKKA_DATABASE_URL = process.env.DATABASE_URL = target.toString();
    process.env.MIKKA_THREAD_SNAPSHOTS = '1';
    process.env.E2B_API_KEY = 'synthetic-only';
    process.env.E2B_TEAM_ID = 'fixture';
    process.env.MIKKA_CLOUD_WORKER_URL = 'https://worker.example.invalid/mikka';
    const db = await import("../db");
    appPool = db.pool;
    const { ensureThreadMachine, parkThreadMachine, restoreThreadMachineFromSnapshot, threadMachineAction, threadMachineArchiveProvider, threadMachineProvider } = await import("./thread-machines");
    const { threadLifecycleProvider } = await import("./thread-lifecycle-provider");

    const owner = "owner", workspaceId = randomUUID(), botId = randomUUID(), botDevice = randomUUID(), agentId = randomUUID(), repoId = randomUUID();
    await pool.query(`INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES ($1,'Fixture','thr-snapshot@example.invalid',true,now(),now())`, [owner]);
    await seedFixtureWorkspace(pool, owner, 'team', workspaceId);
    await pool.query(`INSERT INTO devices (id,"ownerId",name,kind) VALUES ($1,$2,'bot','cloud')`, [botDevice, owner]);
    await pool.query(`INSERT INTO agents (id,"userId",harness,name,"deviceId") VALUES ($1,$2,'codex','Fixture',$3)`, [agentId, owner, botDevice]);
    await pool.query(`INSERT INTO device_repos (id,"deviceId","userId","repoPath","remoteUrl") VALUES ($1,$2,$3,'v2/github.com/acme/app','https://github.com/acme/app.git')`, [repoId, botDevice, owner]);
    await pool.query(`INSERT INTO bots (id,"workspaceId","ownerId",name) VALUES ($1,$2,$3,'Fixture Bot')`, [botId, workspaceId, owner]);
    await pool.query(`INSERT INTO cloud_machines ("workspaceId","ownerId","sandboxId","operationId","runtimeReady",state,"deviceId") VALUES ($1,$2,'sandbox-bot',$3,true,'running',$4)`, [workspaceId, owner, randomUUID(), botDevice]);
    const actor = { userId: owner, workspaceId } as Parameters<typeof ensureThreadMachine>[1];
    let number = 0;
    const task = async () => {
      const id = randomUUID();
      await pool.query(`INSERT INTO issues (id,"userId","workspaceId",title,content,status,priority,scope) VALUES ($1,$2,$5,'Fixture task',jsonb_build_object('type','doc','attrs',jsonb_build_object('mikka',jsonb_build_object('number',$4::int)),'content','[]'::jsonb),$3,'normal','personal')`, [id, owner, 'doing', ++number, workspaceId]);
      return id;
    };
    const run = async (issueId: string | null, status = "queued") => {
      const runId = randomUUID();
      await pool.query(`INSERT INTO agent_runs (id,"userId","agentId","botId","issueId","deviceId","deviceRepoId",status,prompt) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'Fixture')`, [runId, owner, agentId, botId, issueId, botDevice, repoId, status]);
      await pool.query(`INSERT INTO computer_run_bindings ("runId","botId","workspaceId","ownerId") VALUES ($1,$2,$3,$4)`, [runId, botId, workspaceId, owner]);
      if (issueId && status === 'queued') {
        const { bindCloudWorkerFixture } = await import('../../tests/support/cloud-worker-admission')
        await bindCloudWorkerFixture(pool, { userId: owner, issueId, botId, runId })
      }
      return runId;
    };
    const machine = async (runId: string) => (await pool.query('SELECT * FROM thread_machines WHERE "runId"=$1', [runId])).rows[0];
    // A task-owned machine with its own device/repository, optionally paused
    // with a filesystem snapshot and a sandbox the provider may or may not have.
    const seeded = async (issueId: string | null, opts: { state?: string; sandboxId?: string | null; snapshotState?: string; snapshotId?: string | null; templateKind?: string; status?: string } = {}) => {
      const runId = await run(issueId, opts.status ?? 'succeeded');
      const device = randomUUID(), machineRepo = randomUUID(), sandboxId = opts.sandboxId === undefined ? `sandbox-${runId}` : opts.sandboxId;
      await pool.query(`INSERT INTO devices (id,"ownerId",name,kind,"nameLocked") VALUES ($1,$2,'Thread computer','cloud',true)`, [device, owner]);
      await pool.query(`INSERT INTO device_repos (id,"deviceId","userId","repoPath","remoteUrl") VALUES ($1,$2,$3,'v2/github.com/acme/app','https://github.com/acme/app.git')`, [machineRepo, device, owner]);
      await pool.query(`INSERT INTO thread_machines ("runId","workspaceId","ownerId","botId","issueId","sandboxId","snapshotId","operationId",state,"deviceId","repoId","templateKind","filesystemSnapshotId","snapshotState","snapshotTakenAt")
        VALUES ($1,$2,$3,$4,$5,$6,$15,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [runId, workspaceId, owner, botId, issueId, sandboxId, randomUUID(), opts.state ?? 'paused', device, machineRepo,
        opts.templateKind ?? 'codex', opts.snapshotId ?? null, opts.snapshotState ?? 'none', opts.snapshotId ? new Date() : null,
        templates.templates.codex.templateId]);
      return { runId, device, machineRepo, sandboxId };
    };
    const recordingSandbox = (sandboxId: string, onBootstrap?: (bootstrap: { deviceId: string; credential: string }) => Promise<void>) => {
      let bootstrap: { deviceId: string; credential: string } | undefined;
      return {
        sandboxId,
        files: { read: async () => templates.sha, write: async (path: string | UploadedFile[], body: unknown) => { bootstrap = uploadedBootstrap(path, body) ?? bootstrap; } },
        commands: { run: async (command: string) => {
          if (command.includes('mv /home/user/.mikka/bootstrap.next /home/user/.mikka/bootstrap.json')) {
            assert.ok(bootstrap);
            if (onBootstrap) await onBootstrap(bootstrap);
          }
          return { stdout: command.includes(REGISTRATION_COMPLETE) ? REGISTRATION_COMPLETE + '\n' : '', stderr: '', exitCode: 0 };
        } },
      };
    };
    const markTokenUsed = async (sandboxId: string) => recordingSandbox(sandboxId, async bootstrap => {
      await pool.query(`UPDATE device_tokens SET "lastUsedAt"=clock_timestamp() WHERE "boundDeviceId"=$1 AND "tokenHash"=$2 AND "revokedAt" IS NULL`,
        [bootstrap.deviceId, createHash('sha256').update(bootstrap.credential).digest('hex')]);
      await pool.query('UPDATE devices SET "lastSeenAt"=clock_timestamp(),"sessionOpenedAt"=clock_timestamp(),"sessionClosedAt"=NULL WHERE id=$1', [bootstrap.deviceId]);
    });
    const fakeProvider = (overrides: Partial<typeof threadMachineProvider> = {}) => {
      const calls: string[] = [];
      const provider: typeof threadMachineProvider = {
        connect: overrides.connect ?? (async (id: string) => { calls.push(`connect:${id}`); return { sandboxId: id } as never; }),
        create: overrides.create ?? (async (template: string, op: string) => { calls.push(`create:${template}`); return { sandboxId: `sandbox-${op}` } as never; }),
        kill: overrides.kill ?? (async (id: string) => { calls.push(`kill:${id}`); }),
        ...(overrides.prepareKill ? { prepareKill: overrides.prepareKill } : {}),
      };
      return { calls, provider };
    };

    await t.test('legacy snapshots with missing geometry retain their checkout and never fall back to a fresh template', async () => {
      const prior = { MIKKA_EDITION: process.env.MIKKA_EDITION, E2B_API_KEY: process.env.E2B_API_KEY, E2B_TEAM_ID: process.env.E2B_TEAM_ID }
      Object.assign(process.env, { MIKKA_EDITION: 'cloud', E2B_API_KEY: 'synthetic-only', E2B_TEAM_ID: 'fixture' })
      try {
        const snapshotId = 'fixture-legacy-snapshot'
        const row = await seeded(await task(), { sandboxId: null, snapshotState: 'ready', snapshotId, status: 'queued' })
        const leaseId = randomUUID()
        await pool.query('UPDATE thread_machines SET "workerLeaseId"=$2 WHERE "runId"=$1', [row.runId, leaseId])
        await pool.query(`INSERT INTO e2b_resource_accounts (kind,id,"ownerId",scope) VALUES ('snapshot',$1,$2,'team:fixture')`, [snapshotId, owner])
        const createSpy = t.mock.method(threadMachineProvider, 'create', async () => { throw new Error('snapshot restore must not fall back to template') })
        await assert.rejects(restoreThreadMachineFromSnapshot(pool, actor, row.runId, leaseId, { sandboxId: null }, 'codex'),
          { code: 'e2b_template_unavailable', detail: 'E2B snapshot has no verified compute record' })
        const retained = await machine(row.runId)
        assert.equal(retained.filesystemSnapshotId, snapshotId)
        assert.equal(retained.snapshotState, 'ready')
        assert.equal(retained.sandboxId, null)
        assert.equal(createSpy.mock.callCount(), 0)
      } finally {
        for (const [name, value] of Object.entries(prior)) {
          if (value === undefined) delete process.env[name]
          else process.env[name] = value
        }
      }
    });

    await t.test('park takes one snapshot, and a lost create ACK is reconciled instead of repeated', async () => {
      const issueId = await task(), seededRun = await seeded(issueId, { state: 'running', snapshotState: 'none' });
      const created: string[] = [], listed: string[] = [], pauses: string[] = [];
      let lists = 0;
      t.mock.method(threadLifecycleProvider, 'info', async () => ({ state: 'running' as const, endAt: null }));
      t.mock.method(threadMachineArchiveProvider, 'connectRunning', async (_owner: string, id: string) => ({ sandboxId: id, commands: { run: async () => ({ exitCode: 0, stdout: '', stderr: '' }) } }) as never);
      t.mock.method(threadLifecycleProvider, 'createSnapshot', async () => { created.push('snapshot'); throw new Error('lost snapshot response'); });
      // The first listing (before creating) proves none exists; the reconcile
      // after the lost response finds exactly one.
      t.mock.method(threadLifecycleProvider, 'listSnapshots', async () => {
        listed.push('list');
        return ++lists === 1 ? [] : [{ snapshotId: 'snap-lost', names: [] }];
      });
      await parkThreadMachine(pool, actor, seededRun.runId, async (id: string) => { pauses.push(id); });
      const parked = await machine(seededRun.runId);
      assert.equal(parked.state, 'paused');
      assert.equal(parked.filesystemSnapshotId, 'snap-lost');
      assert.equal(parked.snapshotState, 'ready');
      assert.ok(parked.snapshotTakenAt);
      assert.ok(parked.snapshotOperationId);
      assert.deepEqual(created, ['snapshot']); assert.equal(listed.length, 2); assert.deepEqual(pauses, [seededRun.sandboxId]);
      // Replaying the same park over the paused row never creates a second image.
      await parkThreadMachine(pool, actor, seededRun.runId, async (id: string) => { pauses.push(id); });
      assert.deepEqual(created, ['snapshot']); assert.equal((await machine(seededRun.runId)).filesystemSnapshotId, 'snap-lost');
      // A crash before reconciliation leaves `creating`; the retry adopts the
      // exact per-run image and still does not create another one.
      await pool.query(`UPDATE thread_machines SET "snapshotState"='creating',"filesystemSnapshotId"=NULL,"snapshotTakenAt"=NULL WHERE "runId"=$1`, [seededRun.runId]);
      await parkThreadMachine(pool, actor, seededRun.runId, async () => {});
      const reconciled = await machine(seededRun.runId);
      assert.equal(reconciled.filesystemSnapshotId, 'snap-lost'); assert.equal(reconciled.snapshotState, 'ready');
      assert.deepEqual(created, ['snapshot']);
    });

    await t.test('archive retirement follows Work Thread, keeps shared images, and retains the old unbound Task scope', async () => {
      const { admitWorkThread } = await import('../threads/store');
      const forThread = async (issueId: string | null) => admitWorkThread(db.db, { ownerId: owner, workspaceId, botId: null, issueId, environmentId: null });
      const bind = async (id: string, threadId: string) => pool.query('UPDATE agent_runs SET thread_id=$2,"workspaceId"=$3 WHERE id=$1', [id, threadId, workspaceId]);
      const deleted: string[] = [];
      t.mock.method(threadLifecycleProvider, 'info', async () => ({ state: 'running' as const, endAt: null }));
      t.mock.method(threadMachineArchiveProvider, 'connectRunning', async (_owner: string, id: string) => ({ sandboxId: id,
        commands: { run: async () => ({ exitCode: 0, stdout: '', stderr: '' }) } }) as never);
      t.mock.method(threadLifecycleProvider, 'listSnapshots', async () => []);
      t.mock.method(threadLifecycleProvider, 'createSnapshot', async (id: string) => ({ snapshotId: 'new-' + id, names: [] }));
      t.mock.method(threadLifecycleProvider, 'deleteSnapshot', async (id: string) => { deleted.push(id); });

      const issue = await task();
      const [here, other] = await Promise.all([forThread(issue), forThread(issue)]);
      assert.notEqual(here, other);
      const active = await seeded(issue, { state: 'running' });
      const prior = await seeded(issue, { snapshotId: 'prior-image', snapshotState: 'ready' });
      const sharedHere = await seeded(issue, { snapshotId: 'shared-image', snapshotState: 'ready' });
      const sibling = await seeded(issue, { snapshotId: 'shared-image', snapshotState: 'ready' });
      const unbound = await seeded(issue, { snapshotId: 'legacy-image', snapshotState: 'ready' });
      await Promise.all([bind(active.runId, here), bind(prior.runId, here), bind(sharedHere.runId, here), bind(sibling.runId, other)]);
      await parkThreadMachine(pool, actor, active.runId, async () => {});
      assert.equal((await machine(active.runId)).filesystemSnapshotId, 'new-' + active.sandboxId);
      assert.equal((await machine(sibling.runId)).filesystemSnapshotId, 'shared-image', 'the other Work Thread kept its restore point');
      assert.equal((await machine(unbound.runId)).filesystemSnapshotId, 'legacy-image', 'unproven unbound history cannot be claimed by a bound Thread');
      assert.deepEqual(await Promise.all([prior, sharedHere].map(async row => (await machine(row.runId)).filesystemSnapshotId)), [null, null]);
      assert.deepEqual(deleted, ['prior-image'], 'unreference a shared old row without deleting the provider image');

      const legacy = await seeded(issue, { state: 'running' });
      await parkThreadMachine(pool, actor, legacy.runId, async () => {});
      assert.equal((await machine(unbound.runId)).filesystemSnapshotId, null, 'both positively Task-only rows preserve the existing replacement');
      assert.equal((await machine(sibling.runId)).filesystemSnapshotId, 'shared-image', 'Task-only fallback never sweeps bound siblings');
      assert.deepEqual(deleted, ['prior-image', 'legacy-image']);

      const standalone = await forThread(null);
      const newest = await seeded(null, { state: 'running' });
      const oldest = await seeded(null, { snapshotId: 'standalone-old', snapshotState: 'ready' });
      await Promise.all([bind(newest.runId, standalone), bind(oldest.runId, standalone)]);
      await parkThreadMachine(pool, actor, newest.runId, async () => {});
      assert.equal((await machine(newest.runId)).filesystemSnapshotId, 'new-' + newest.sandboxId);
      assert.equal((await machine(oldest.runId)).filesystemSnapshotId, 'standalone-old');
      assert.deepEqual(deleted, ['prior-image', 'legacy-image'], 'a Task-free capture never prunes another run');
    });

    await t.test('a failed or unscrubbed snapshot never fails the pause', async () => {
      let mode: 'create' | 'scrub' = 'create';
      let created = 0;
      t.mock.method(threadLifecycleProvider, 'info', async () => ({ state: 'running' as const, endAt: null }));
      t.mock.method(threadMachineArchiveProvider, 'connectRunning', async (_owner: string, id: string) => {
        if (mode === 'scrub') throw new Error('scrub connect unavailable');
        return { sandboxId: id, commands: { run: async () => ({ exitCode: 0, stdout: '', stderr: '' }) } } as never;
      });
      t.mock.method(threadLifecycleProvider, 'createSnapshot', async () => { created++; throw new Error('snapshot unavailable'); });
      t.mock.method(threadLifecycleProvider, 'listSnapshots', async () => []);
      for (const failure of ['create', 'scrub'] as const) {
        mode = failure;
        const issueId = await task(), seededRun = await seeded(issueId, { state: 'running', snapshotState: 'none' });
        let paused = 0;
        await parkThreadMachine(pool, actor, seededRun.runId, async () => { paused++; });
        const parked = await machine(seededRun.runId);
        assert.equal(parked.state, 'paused', failure);
        assert.equal(parked.snapshotState, 'failed', failure);
        assert.equal(parked.filesystemSnapshotId, null, failure);
        assert.equal(paused, 1, failure);
      }
      assert.equal(created, 1, 'only the create attempt reached the provider');
    });

    await t.test('a missing sandbox restores from the task snapshot and finishes running', async () => {
      const issueId = await task(), seededRun = await seeded(issueId, { sandboxId: 'gone-vm', snapshotId: 'snap-task-1', snapshotState: 'ready', status: 'queued' });
      await pool.query(`UPDATE thread_machines SET lifecycle=lifecycle||'{"creationMissingAt":1}'::jsonb WHERE "runId"=$1`, [seededRun.runId])
      const before = await machine(seededRun.runId);
      const called: string[] = [];
      t.mock.method(threadLifecycleProvider, 'createFromSnapshot', async (snapshotId: string, operationId: string) => {
        called.push(`${snapshotId}:${operationId}`);
        return markTokenUsed('restored-vm') as never;
      });
      const { calls, provider } = fakeProvider({ connect: async (id: string) => {
        calls.push(`connect:${id}`);
        if (id === 'gone-vm') throw { status: 404 };
        return markTokenUsed(id) as never;
      } });
      const previousEdition = process.env.MIKKA_EDITION;
      process.env.MIKKA_EDITION = 'cloud';
      try {
        assert.deepEqual(await ensureThreadMachine(pool, actor, seededRun.runId, provider), { runId: seededRun.runId, state: 'running' });
      } finally {
        if (previousEdition === undefined) delete process.env.MIKKA_EDITION; else process.env.MIKKA_EDITION = previousEdition;
      }
      const running = await machine(seededRun.runId);
      assert.equal(running.state, 'running'); assert.equal(running.sandboxId, 'restored-vm');
      assert.equal(running.epoch, before.epoch + 2, 'provisioning and restore each advance the fence');
      assert.equal(running.lifecycle?.creationProof, 'lease_v1', 'the restore operation starts with lease-gated creation proof');
      assert.equal(running.lifecycle?.creationMissingAt, undefined, 'missing evidence from the old operation is not inherited');
      assert.equal(running.filesystemSnapshotId, 'snap-task-1', 'the source image stays until a newer one replaces it');
      assert.equal(running.snapshotState, 'failed', 'the source image is stale for the restored VM');
      assert.equal(called.length, 1); assert.ok(called[0].startsWith('snap-task-1:'));
      assert.deepEqual(calls, ['connect:gone-vm']);
    });

    await t.test('a stop that wins during restore ends the row and kills the late sandbox', async () => {
      const issueId = await task(), seededRun = await seeded(issueId, { sandboxId: 'gone-vm', snapshotId: 'snap-task-2', snapshotState: 'ready', status: 'queued' });
      let release!: () => void; const blocked = new Promise<void>(resolve => { release = resolve; });
      let created!: () => void; const creating = new Promise<void>(resolve => { created = resolve; });
      t.mock.method(threadLifecycleProvider, 'createFromSnapshot', async () => {
        created(); await blocked;
        return { sandboxId: 'late-vm' } as never;
      });
      const { calls, provider } = fakeProvider({ connect: async (id: string) => { calls.push(`connect:${id}`); throw { status: 404 }; } });
      const start = ensureThreadMachine(pool, actor, seededRun.runId, provider);
      await creating;
      await assert.rejects(threadMachineAction(pool, actor, seededRun.runId, 'end'), /Thread creation cleanup pending/);
      assert.equal((await machine(seededRun.runId)).state, 'ended');
      release();
      await assert.rejects(start, /Retained task machine unavailable|Thread provisioning cancelled/);
      const ended = await machine(seededRun.runId);
      assert.equal(ended.state, 'ended'); assert.equal(ended.sandboxId, 'late-vm');
      assert.ok(calls.includes('kill:late-vm'), calls.join(','));
    });

    await t.test('another task or template never contributes a snapshot', async () => {
      const restored: string[] = [];
      t.mock.method(threadLifecycleProvider, 'createFromSnapshot', async () => { restored.push('restore'); return { sandboxId: 'snap-vm' } as never; });
      // A snapshot belongs to the machine row's task; a different issue on the
      // run must not restore it and must fall back to the official template.
      const otherIssue = await task(), runIssue = await task();
      const foreign = await seeded(runIssue, { sandboxId: 'gone-vm', snapshotId: 'snap-foreign', snapshotState: 'ready', status: 'queued' });
      await pool.query('UPDATE thread_machines SET "issueId"=$2 WHERE "runId"=$1', [foreign.runId, otherIssue]);
      const created: string[] = [];
      const { provider } = fakeProvider({ connect: async () => { throw { status: 404 }; },
        create: async (template: string) => { created.push(template); throw new Error('fixture template sandbox'); } });
      await assert.rejects(ensureThreadMachine(pool, actor, foreign.runId, provider));
      assert.deepEqual(restored, [], 'foreign task snapshot must not restore');
      assert.deepEqual(created, [templates.templates.codex.templateId]);
      // Same task, different harness template: the snapshot is refused before I/O.
      const issueId = await task(), mismatch = await seeded(issueId, { sandboxId: 'gone-vm', snapshotId: 'snap-template', snapshotState: 'ready', templateKind: 'claude', status: 'queued' });
      await assert.rejects(ensureThreadMachine(pool, actor, mismatch.runId, provider), /Retained task machine unavailable/);
      assert.deepEqual(restored, [], 'a different harness template must not restore');
    });

    await t.test('an unusable snapshot fails closed, releases its lease, and never creates a blank sandbox on retry', async () => {
      const issueId = await task(), seededRun = await seeded(issueId, { sandboxId: 'gone-vm-unusable', snapshotId: 'snap-missing', snapshotState: 'ready', status: 'queued' });
      const created: string[] = [];
      t.mock.method(threadLifecycleProvider, 'createFromSnapshot', async () => { throw { status: 404 }; });
      t.mock.method(threadLifecycleProvider, 'deleteSnapshot', async () => undefined);
      const { provider } = fakeProvider({
        connect: async () => { throw { status: 404 }; },
        create: async (template: string) => { created.push(template); return markTokenUsed('blank-vm') as never; },
      });
      await assert.rejects(ensureThreadMachine(pool, actor, seededRun.runId, provider), /Retained task machine unavailable/);
      assert.deepEqual(created, [], 'unusable snapshot must never silently boot a blank template');
      const row = await machine(seededRun.runId);
      assert.equal(row.snapshotState, 'unavailable');
      assert.equal(row.sandboxId, null);
      assert.equal(row.state, 'error');
      assert.equal(row.workerLeaseId, null, 'deferFailedStart must release workerLeaseId even after restore cleared sandboxId');
      // A subsequent retry with sandboxId=NULL and snapshotState=unavailable must also fail closed, not allocate a blank template.
      await assert.rejects(ensureThreadMachine(pool, actor, seededRun.runId, provider), /Retained task machine unavailable/);
      assert.deepEqual(created, [], 'retry after unusable snapshot must still refuse blank template fallback');
      const afterRetry = await machine(seededRun.runId);
      assert.equal(afterRetry.snapshotState, 'unavailable');
      assert.equal(afterRetry.state, 'error');
      assert.equal(afterRetry.workerLeaseId, null);
    });

    await t.test('a paused sandbox the provider still has resumes without restoring', async () => {
      const issueId = await task(), seededRun = await seeded(issueId, { sandboxId: 'live-vm', snapshotId: 'snap-live', snapshotState: 'ready', status: 'queued' });
      const before = await machine(seededRun.runId);
      const { calls, provider } = fakeProvider({ connect: async (id: string) => { calls.push(`connect:${id}`); return markTokenUsed(id) as never; } });
      const restored: string[] = [];
      t.mock.method(threadLifecycleProvider, 'createFromSnapshot', async () => { restored.push('restore'); return { sandboxId: 'restored-vm' } as never; });
      assert.deepEqual(await ensureThreadMachine(pool, actor, seededRun.runId, provider), { runId: seededRun.runId, state: 'running' });
      const running = await machine(seededRun.runId);
      assert.equal(running.sandboxId, 'live-vm'); assert.equal(running.epoch, before.epoch + 1);
      assert.equal(running.snapshotState, 'failed', 'a resumed VM makes its parked image stale');
      assert.equal(running.filesystemSnapshotId, 'snap-live');
      assert.deepEqual(calls, ['connect:live-vm']); assert.deepEqual(restored, []);
    });

    // Cloud claims need a complete Factory schema and real task admissions.
    await t.test('each admitted worker claims only its own machine once, under current membership and policy', async () => {
      const { claimCloudRun } = await import('../computer/claim');
      const connectionId = randomUUID(), bindingId = randomUUID();
      await pool.query(`INSERT INTO byos_connections(id,"ownerId","workspaceId",provider,state,epoch,"secretName","secretDigest","providerSubject")
        VALUES($1,$2,$3,'codex','connected',1,$4,$5,$6)`,
      [connectionId, owner, workspaceId, 'fixture-subscription', 'a'.repeat(64), 'fixture-subject']);
      await pool.query(`INSERT INTO byos_bindings(id,"ownerId","workspaceId","consumerId","connectionId","connectionRevision",route,"modelId")
        VALUES($1,$2,$3,$4,$5,1,'codex_cli','gpt-6-luna')`, [bindingId, owner, workspaceId, agentId, connectionId]);
      const assigned = async () => {
        const entry = await seeded(await task(), { state: 'running', status: 'queued' });
        await pool.query('UPDATE agent_runs SET "deviceId"=$2,"deviceRepoId"=$3 WHERE id=$1', [entry.runId, entry.device, entry.machineRepo]);
        return entry;
      };
      const a = await assigned(), b = await assigned(), revoked = await assigned();
      const expires = new Date(Date.now() + 90_000);
      const claim = (entry = a) => claimCloudRun(pool, actor, entry.runId, entry.device, expires, bindingId);
      assert.equal(await claimCloudRun(pool, actor, a.runId, botDevice, expires, bindingId), null, 'Bot worker cannot claim a thread');
      assert.equal(await claimCloudRun(pool, actor, a.runId, b.device, expires, bindingId), null, 'another thread cannot claim it');
      assert.equal(await claimCloudRun(pool, { ...actor, userId: 'bob' }, a.runId, a.device, expires, bindingId), null, 'another owner cannot claim it');
      assert.equal(await claimCloudRun(pool, { ...actor, workspaceId: randomUUID() }, a.runId, a.device, expires, bindingId), null, 'another workspace cannot claim it');
      assert.equal(await claimCloudRun(pool, actor, a.runId, a.device, expires, randomUUID()), null, 'unbound subscription denied');
      await pool.query(`UPDATE mikka_workspace_members SET status='suspended' WHERE "workspaceId"=$1 AND "userId"=$2`, [workspaceId, owner]);
      try {
        assert.equal(await claim(), null, 'membership revocation denies a correctly bound cloud run');
        assert.equal((await pool.query('SELECT status FROM agent_runs WHERE id=$1', [a.runId])).rows[0].status, 'queued');
        assert.equal((await pool.query('SELECT 1 FROM byos_native_runs WHERE "runId"=$1', [a.runId])).rowCount, 0);
      } finally {
        await pool.query(`UPDATE mikka_workspace_members SET status='active' WHERE "workspaceId"=$1 AND "userId"=$2`, [workspaceId, owner]);
      }
      await pool.query(`INSERT INTO workspace_computer_policies("workspaceId",permission,version) VALUES ($1,'deny',1)`, [workspaceId]);
      assert.equal(await claim(), null);
      await pool.query('DELETE FROM workspace_computer_policies WHERE "workspaceId"=$1', [workspaceId]);
      await pool.query(`UPDATE factory_tasks SET status='revoked' WHERE "attemptId" IN
        (SELECT id FROM factory_attempts WHERE "runId"=$1)`, [revoked.runId]);
      assert.equal(await claim(revoked), null, 'a revoked Blueprint grant blocks a correctly placed worker');
      assert.equal((await pool.query('SELECT 1 FROM byos_native_runs WHERE "runId"=$1', [revoked.runId])).rowCount, 0);
      assert.equal((await claim())?.display, ':1');
      assert.equal((await claim(b))?.botId, botId);
      assert.equal(await claim(), null, 'one claim only');
    });
  } finally {
    try { await dropTestDatabase(admin, database, pool, appPool) }
    finally {
      try { await admin.end() } catch { /* best effort */ }
      for (const [name, value] of savedEnv) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
      templates.restore();
    }
  }
});

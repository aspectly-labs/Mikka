import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { Pool, type PoolClient } from 'pg'
import { disposableDatabase } from '../../tests/helpers/e2e-target.mjs'
import { prepareThreadRegistration, type ThreadRegistrationPreparation } from './thread-registration'

const url = process.env.E2E_DATABASE_URL
const allowed = disposableDatabase(process.env, url)
if (process.env.REQUIRE_DB === '1' && !allowed) throw new Error('Isolated loopback test database required')

const steps = ['devices:INSERT', 'device_repos:INSERT', 'thread_machines:UPDATE', 'device_tokens:UPDATE', 'device_tokens:INSERT']

test('prepareThreadRegistration executes five parameterized writes in order and preserves rollback/clock invariants', { skip: !allowed }, async t => {
  const admin = new Pool({ connectionString: url })
  const schema = 'credential_batch_' + randomUUID().replaceAll('-', '')
  await admin.query('CREATE SCHEMA ' + schema)
  const pool = new Pool({ connectionString: url, options: '-c search_path=' + schema, max: 5 })
  const input: ThreadRegistrationPreparation = {
    runId: randomUUID(), deviceId: randomUUID(), repoId: randomUUID(), ownerId: 'fixture-owner', workspaceId: randomUUID(),
    repoPath: 'v2/github.com/fixture/repository', baseBranch: 'main', verifyCommand: 'pnpm test', remoteUrl: 'https://github.com/fixture/repository',
    tokenId: randomUUID(), tokenSha256: 'a'.repeat(64),
  }
  const oldToken = randomUUID()
  try {
    await pool.query(`CREATE TABLE devices(id uuid PRIMARY KEY,"ownerId" text NOT NULL,name text NOT NULL,kind text NOT NULL DEFAULT 'local',"nameLocked" boolean DEFAULT false,"removedAt" timestamptz,"createdAt" timestamptz DEFAULT now());
      CREATE TABLE device_repos(id uuid PRIMARY KEY,"deviceId" uuid NOT NULL REFERENCES devices(id),"userId" text NOT NULL,"repoPath" text NOT NULL,"baseBranch" text DEFAULT 'main',"verifyCommand" text,"remoteUrl" text,UNIQUE("deviceId","repoPath"));
      CREATE TABLE thread_machines("runId" uuid PRIMARY KEY,"ownerId" text NOT NULL,"deviceId" uuid,"repoId" uuid);
      CREATE TABLE device_tokens(id uuid PRIMARY KEY,"userId" text NOT NULL,name text NOT NULL,"tokenHash" text NOT NULL UNIQUE,"boundDeviceId" uuid REFERENCES devices(id),"boundWorkspaceId" uuid,"expiresAt" timestamptz,"revokedAt" timestamptz,"lastUsedAt" timestamptz);
      CREATE SEQUENCE step_sequence;
      CREATE TABLE statement_log(n bigint,step text);
      CREATE FUNCTION record_step() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO statement_log VALUES(nextval('step_sequence'),TG_TABLE_NAME||':'||TG_OP);
        IF current_setting('test.fail_step',true)=TG_TABLE_NAME||':'||TG_OP THEN
          RAISE EXCEPTION 'fixture statement failure' USING ERRCODE='P0001';
        END IF;
        RETURN NULL;
      END $$;
      CREATE TRIGGER log_device AFTER INSERT ON devices FOR EACH STATEMENT EXECUTE FUNCTION record_step();
      CREATE TRIGGER log_repo AFTER INSERT ON device_repos FOR EACH STATEMENT EXECUTE FUNCTION record_step();
      CREATE TRIGGER log_machine AFTER UPDATE ON thread_machines FOR EACH STATEMENT EXECUTE FUNCTION record_step();
      CREATE TRIGGER log_revoke AFTER UPDATE ON device_tokens FOR EACH STATEMENT EXECUTE FUNCTION record_step();
      CREATE TRIGGER log_token AFTER INSERT ON device_tokens FOR EACH STATEMENT EXECUTE FUNCTION record_step();`)
    const reset = async (p = input) => {
      await pool.query('TRUNCATE statement_log,device_tokens,device_repos,thread_machines,devices')
      await pool.query(`INSERT INTO devices(id,"ownerId",name,kind,"nameLocked","removedAt")VALUES($1,$2,'existing name','cloud',true,'2026-11-06T00:00:00Z')`, [p.deviceId, p.ownerId])
      await pool.query('INSERT INTO thread_machines("runId","ownerId")VALUES($1,$2)', [p.runId, p.ownerId])
      await pool.query(`INSERT INTO device_tokens(id,"userId",name,"tokenHash","boundDeviceId","expiresAt")VALUES($1,$2,'old','old-hash',$3,'2026-11-08T00:00:00Z')`, [oldToken, p.ownerId, p.deviceId])
      await pool.query('TRUNCATE statement_log')
      await pool.query("SELECT setval('step_sequence',1,false)")
    }

    await t.test('issues five parameterized statements in order and returns a valid clock floor', async () => {
      await reset()
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        const calls: { text: string; values: unknown[] | undefined }[] = []
        const wrapped = {
          query(text: string, values?: unknown[]) {
            calls.push({ text, values })
            return client.query(text, values)
          },
        } as Pick<PoolClient, 'query'>
        const result = await prepareThreadRegistration(wrapped, {
          ...input,
          verifyCommand: "python -c \"from private_fixture_module import value\"; '\\\\'; DROP TABLE devices; --",
        })
        assert.equal(calls.length, 5)
        assert(calls.every(call => Array.isArray(call.values)))
        assert(result.now instanceof Date && Number.isFinite(result.now.getTime()))
        assert.deepEqual((await client.query('SELECT step FROM statement_log ORDER BY n')).rows.map(r => r.step), steps)
        assert.equal((await client.query('SELECT "lastUsedAt" FROM device_tokens WHERE id=$1', [input.tokenId])).rows[0].lastUsedAt, null)
        assert.ok((await client.query('SELECT "revokedAt" FROM device_tokens WHERE id=$1', [oldToken])).rows[0].revokedAt instanceof Date)
      } finally { await client.query('ROLLBACK'); client.release() }
    })

    for (const step of steps) {
      await t.test('error halts remaining statements and preserves full rollback: ' + step, async () => {
        await reset()
        const client = await pool.connect()
        try {
          await client.query('BEGIN')
          await client.query("SELECT set_config('test.fail_step',$1,true)", [step])
          await assert.rejects(
            prepareThreadRegistration(client, input),
            (e: unknown) => Boolean(e && typeof e === 'object' && 'code' in e && e.code === 'P0001'),
          )
          await client.query('ROLLBACK')
          assert.equal(Number((await pool.query('SELECT last_value FROM step_sequence')).rows[0].last_value), steps.indexOf(step) + 1)
          assert.equal((await pool.query('SELECT id FROM device_tokens WHERE id=$1', [input.tokenId])).rowCount, 0)
        } finally { await client.query('ROLLBACK'); client.release() }
      })
    }
  } finally {
    await pool.end()
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE')
    await admin.end()
  }
})

test('prepareThreadRegistration rejects malformed clock responses without leaking input', async () => {
  const input: ThreadRegistrationPreparation = {
    runId: randomUUID(), deviceId: randomUUID(), repoId: randomUUID(), ownerId: 'private-owner-marker', workspaceId: randomUUID(),
    repoPath: 'private-path-marker', baseBranch: 'main', verifyCommand: 'private-command-marker', remoteUrl: null,
    tokenId: randomUUID(), tokenSha256: 'e'.repeat(64),
  }
  for (const badRow of [{ now: new Date(NaN) }, {}]) {
    let calls = 0
    const client = {
      query: async () => {
        calls++
        return { command: calls === 5 ? 'INSERT' : 'UPDATE', rowCount: 1, rows: calls === 5 ? [badRow] : [] }
      },
    } as unknown as Pick<PoolClient, 'query'>
    await assert.rejects(
      prepareThreadRegistration(client, input),
      (error: unknown) => error instanceof TypeError && !String(error).includes(input.ownerId) && !String(error).includes(input.tokenSha256),
    )
    assert.equal(calls, 5)
  }
})

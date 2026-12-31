import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { Pool } from 'pg'
import { disposableDatabase } from '../tests/helpers/e2e-target.mjs'
import { SubscriptionRepository } from './subscription-repository'

const databaseURL = process.env.E2E_DATABASE_URL
const disposable = disposableDatabase(process.env, databaseURL)
if (process.env.REQUIRE_DB === '1' && !disposable) throw new Error('Subscription selection tests require an isolated local database')

test('reconnect reserves one new account without retargeting existing native worker bindings', { skip: !disposable }, async () => {
  const admin = new Pool({ connectionString: databaseURL })
  const schema = 'subscription_reconnect_' + randomUUID().replaceAll('-', '')
  await admin.query(`CREATE SCHEMA ${schema}`)
  const pool = new Pool({ connectionString: databaseURL, options: `-c search_path=${schema}` })
  try {
    for (const file of [
      '20261027164503_byos_credential_publications.sql', '20261027164504_byos_bindings_oauth.sql',
      '20261029043631_byos_account_label.sql', '20261029043633_byos_connection_removed.sql',
      '20261030233002_byos_model_catalog.sql', '20261101120000_byos_connection_paused.sql',
    ]) await pool.query(await readFile(new URL(`../drizzle/${file}`, import.meta.url), 'utf8'))
    await pool.query(`CREATE TABLE agents(id uuid PRIMARY KEY,"userId" text);
      CREATE TABLE workspace_personal_policies ("workspaceId" uuid PRIMARY KEY,subscriptions boolean);
      CREATE TABLE byos_enrollment_transfers ("connectionId" uuid PRIMARY KEY,epoch bigint,"operationId" uuid)`)
    const repo = new SubscriptionRepository(pool)
    const workspace = randomUUID(), agent = randomUUID(), owner = 'alice'
    await pool.query('INSERT INTO agents VALUES($1,$2)', [agent, owner])
    const initial = await repo.create(owner, workspace, 'codex')
    const publish = (id: string, account: string) => pool.query(`UPDATE byos_connections
      SET state='connected',epoch=2,"credentialVersion"=1,"secretName"=$2,"secretDigest"=$3,"providerSubject"=$2,
        "accountLabel"=$2||'@fixture.invalid',"operationId"=NULL,"operationKind"=NULL,"operationDeadline"=NULL WHERE id=$1`,
    [id, account, 'f'.repeat(64)])
    await publish(initial, 'initial')
    const pin = await repo.bind(owner, workspace, agent, initial, 2, 'codex_cli', 'fixture-model')
    const current = (id: string) => repo.nativeBinding(owner, agent, 'codex', id, workspace, { currentConnection: true })
    await pool.query('UPDATE byos_connections SET "credentialVersion"="credentialVersion"+1 WHERE id=$1', [initial])
    assert.equal((await current(pin))?.connectionId, initial, 'same-account credential refresh preserves the binding')
    const original = await repo.connection(owner, initial)
    await assert.rejects(repo.replacement(original, 2), { code: 'stale_binding' }, 'revocation is required first')
    const sibling = await repo.acquire(owner, workspace, 'codex')
    // The custody worker has completed disconnect, incremented the epoch and cleared its references.
    await pool.query(`UPDATE byos_connections SET state='disconnected',epoch=epoch+1,
      "secretName"=NULL,"secretDigest"=NULL,"providerSubject"=NULL WHERE id=$1`, [initial])
    for (const patch of [{ ownerId: 'bob' }, { workspaceId: randomUUID() }, { provider: 'claude' as const }]) {
      await assert.rejects(repo.replacement({ ...original, ...patch }, 2), { code: 'stale_binding' })
    }
    await assert.rejects(repo.replacement(original, 1), { code: 'stale_binding' })
    const attempts = await Promise.allSettled(Array.from({ length: 5 }, () => repo.replacement(original, 2)))
    const successes = attempts.flatMap(result => result.status === 'fulfilled' ? [result.value] : [])
    assert.equal(successes.length, 1)
    for (const attempt of attempts) if (attempt.status === 'rejected') assert.equal(attempt.reason.code, 'stale_binding')
    const [next] = successes
    assert.notEqual(next.id, initial)
    assert.notEqual(next.id, sibling.connectionId)
    assert.equal(next.accountLabel, null)
    assert.equal(next.epoch, '1')
    assert.equal(next.state, 'pending')
    const retired = await repo.connection(owner, initial)
    assert.ok(retired.removedAt)
    assert.equal(retired.accountLabel, 'initial@fixture.invalid')
    assert.equal((await repo.replacement(retired, 2)).id, next.id)
    assert.equal((await repo.connection(owner, sibling.connectionId)).state, 'pending')
    await publish(next.id, 'different-account')
    await assert.rejects(repo.replacement(retired, 2), { code: 'stale_binding' })
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM byos_connections')).rows[0].count, 3)
    const newPin = await repo.bind(owner, workspace, agent, next.id, 2, 'codex_cli', 'fixture-model')
    assert.equal((await current(newPin))?.connectionId, next.id)
    assert.equal(await current(pin), null)
    assert.equal((await repo.bindingConnection(owner, pin)).binding.connectionId, initial)
  } finally {
    await pool.end()
    await admin.query(`DROP SCHEMA ${schema} CASCADE`)
    await admin.end()
  }
})

test('native execution checks the selected owner binding and connection in one snapshot', { skip: !disposable }, async t => {
  const admin = new Pool({ connectionString: databaseURL })
  const schema = `native_binding_${randomUUID().replaceAll('-', '')}`
  await admin.query(`CREATE SCHEMA ${schema}`)
  const pool = new Pool({ connectionString: databaseURL, options: `-c search_path=${schema}` })
  const workspaceId = randomUUID(), agentId = randomUUID(), connectionId = randomUUID(), bindingId = randomUUID(), olderId = randomUUID()
  const client = await pool.connect()
  const expected = { id: bindingId, ownerId: 'owner', workspaceId, consumerId: agentId, connectionId, connectionRevision: 7, route: 'codex_cli', modelId: 'fixture-model' }
  try {
    await client.query(`CREATE TABLE agents (id uuid PRIMARY KEY,"userId" text);
      CREATE TABLE byos_connections (id uuid PRIMARY KEY,"ownerId" text,provider text,state text,epoch bigint,paused boolean);
      CREATE TABLE byos_bindings (id uuid PRIMARY KEY,"ownerId" text,"workspaceId" text,"consumerId" text,"connectionId" uuid,"connectionRevision" bigint,route text,"modelId" text,"createdAt" timestamptz DEFAULT now());
      CREATE TABLE workspace_personal_policies ("workspaceId" uuid PRIMARY KEY,subscriptions boolean NOT NULL DEFAULT true)`)
    const olderConnection = randomUUID(), claudeConnection = randomUUID(), claudeBinding = randomUUID()
    await client.query(`INSERT INTO agents VALUES ($1,'owner')`, [agentId])
    await client.query(`INSERT INTO byos_connections VALUES ($1,'owner','codex','connected',7,false),
      ($2,'owner','codex','connected',6,false),($3,'owner','claude','connected',1,false)`, [connectionId, olderConnection, claudeConnection])
    await client.query(`INSERT INTO byos_bindings VALUES
      ($1,'owner',$2,$3,$4,7,'codex_cli','fixture-model',now()),
      ($5,'owner',$2,$3,$6,6,'codex_cli','older-model',now()-interval '1 day'),
      ($7,'owner',$2,$3,$8,1,'claude_code_cli','claude-model',now()+interval '1 second')`,
    [bindingId, workspaceId, agentId, connectionId, olderId, olderConnection, claudeBinding, claudeConnection])
    let reads = 0
    const query = ((text: string, values?: unknown[]) => { reads++; return client.query(text, values) }) as Pool['query']
    const repository = new SubscriptionRepository({ query })
    const { nativeRunBinding } = await import('./computer/native-run-binding')
    assert.deepEqual(await nativeRunBinding({ query }, 'owner', agentId, 'codex', workspaceId), expected)
    assert.equal(reads, 1)
    assert.equal((await nativeRunBinding(client, 'owner', agentId, 'codex', workspaceId, olderId))?.id, olderId)
    assert.equal((await nativeRunBinding(client, 'owner', agentId, 'claude_code', workspaceId))?.id, claudeBinding)
    assert.equal(await repository.nativeBinding('owner', agentId, 'unknown'), null)

    t.beforeEach(async () => { await client.query('BEGIN') })
    t.afterEach(async () => { await client.query('ROLLBACK') })
    const mutations = {
      'a reassigned agent': `UPDATE agents SET "userId"='other'`,
      'a foreign subscription': `UPDATE byos_bindings SET "ownerId"='other'; UPDATE byos_connections SET "ownerId"='other'`,
      'a different workspace': `UPDATE byos_bindings SET "workspaceId"='${randomUUID()}'`,
      'disabled member credentials': `INSERT INTO workspace_personal_policies VALUES ('${workspaceId}',false)`,
      'a deleted binding': `DELETE FROM byos_bindings WHERE id='${bindingId}'`,
    }
    for (const [kind, sql] of Object.entries(mutations)) await t.test(`refuses a pin with ${kind}`, async () => {
      await client.query(sql)
      assert.equal(await nativeRunBinding(client, 'owner', agentId, 'codex', workspaceId, bindingId), null)
      assert.equal(await repository.nativeBinding('owner', agentId, 'codex', bindingId, workspaceId), null)
    })

    for (const change of ['paused=true', 'epoch=8', "state='disconnected'", "provider='claude'", `"ownerId"='other'`]) {
      await t.test(`never falls back to an older connection after ${change}`, async () => {
        await client.query(`UPDATE byos_connections SET ${change} WHERE id=$1`, [connectionId])
        assert.equal(await nativeRunBinding(client, 'owner', agentId, 'codex', workspaceId), null)
      })
    }

    await t.test('local claim can still read the disconnected selection as metadata', async () => {
      await client.query(`UPDATE byos_connections SET state='disconnected' WHERE id=$1`, [connectionId])
      reads = 0
      assert.deepEqual(await repository.nativeBinding('owner', agentId, 'codex'), expected)
      assert.equal(reads, 1)
    })
  } finally {
    client.release()
    await pool.end()
    await admin.query(`DROP SCHEMA ${schema} CASCADE`)
    await admin.end()
  }
})

test('a frozen binding and its owner-scoped connection use one fresh query without custody fields', { skip: !disposable }, async () => {
  const admin = new Pool({ connectionString: databaseURL })
  const schema = `subscription_authority_${randomUUID().replaceAll('-', '')}`
  await admin.query(`CREATE SCHEMA ${schema}`)
  const pool = new Pool({ connectionString: databaseURL, options: `-c search_path=${schema}` })
  try {
    await pool.query(`CREATE TABLE byos_connections (id uuid PRIMARY KEY,"ownerId" text,"workspaceId" text,provider text,state text,epoch bigint,quota jsonb,"accountLabel" text,paused boolean,"custodyAccessRef" text,"modelCatalog" jsonb);
      CREATE TABLE byos_bindings (id uuid PRIMARY KEY,"ownerId" text,"workspaceId" text,"consumerId" text,"connectionId" uuid,"connectionRevision" bigint,route text,"modelId" text);
      CREATE TABLE workspace_personal_policies ("workspaceId" uuid PRIMARY KEY,subscriptions boolean NOT NULL DEFAULT true)`)
    const workspace = randomUUID(), custodyWorkspace = randomUUID(), consumer = randomUUID(), bindingId = randomUUID(), connectionId = randomUUID()
    const modelCatalog = { revision: '7', models: ['fixture-model'], fastSupport: { 'fixture-model': true } }
    await pool.query(`INSERT INTO byos_connections VALUES ($1,'alice',$2,'claude','connected',7,'{}','Fixture',false,'private-fixture-reference',$3)`, [connectionId, custodyWorkspace, modelCatalog])
    await pool.query(`INSERT INTO byos_bindings VALUES ($1,'alice',$2,$3,$4,7,'claude_cpa','fixture-model')`, [bindingId, workspace, consumer, connectionId])
    let reads = 0
    const query = ((text: string, values?: unknown[]) => { reads++; return pool.query(text, values) }) as Pool['query']
    const repository = new SubscriptionRepository({ query })
    const first = await repository.bindingConnection('alice', bindingId)
    assert.equal(reads, 1)
    assert.deepEqual(first.binding, { id: bindingId, ownerId: 'alice', workspaceId: workspace, consumerId: consumer, connectionId, connectionRevision: 7, route: 'claude_cpa', modelId: 'fixture-model' })
    assert.deepEqual(first.connection, { id: connectionId, ownerId: 'alice', workspaceId: custodyWorkspace, provider: 'claude', state: 'connected', epoch: '7', quota: {}, accountLabel: 'Fixture', paused: false })

    await pool.query('INSERT INTO workspace_personal_policies VALUES ($1,false),($2,true)', [workspace, custodyWorkspace])
    await assert.rejects(repository.bindingConnection('alice', bindingId), { code: 'binding_required' })
    await pool.query('UPDATE workspace_personal_policies SET subscriptions=NOT subscriptions')
    assert.deepEqual(await repository.bindingConnection('alice', bindingId), first)
    assert.deepEqual(await repository.bindingConnection('alice', bindingId, true), {
      binding: first.binding, connection: { ...first.connection, modelCatalog },
    })

    await pool.query(`UPDATE byos_connections SET state='disconnected',epoch=8,paused=true WHERE id=$1`, [connectionId])
    const revoked = await repository.bindingConnection('alice', bindingId)
    assert.equal(reads, 5, 'one query per binding read across policy and connection changes')
    assert.equal(revoked.connection?.state, 'disconnected')
    assert.equal(revoked.connection?.epoch, '8')
    assert.equal(revoked.connection?.paused, true)
    assert.equal(revoked.binding.connectionRevision, 7)

    await pool.query(`UPDATE byos_connections SET "ownerId"='bob' WHERE id=$1`, [connectionId])
    assert.deepEqual(await repository.bindingConnection('alice', bindingId), { binding: first.binding, connection: null }, 'a foreign connection is not exposed through an owned binding')
    await assert.rejects(repository.bindingConnection('bob', bindingId), { code: 'binding_required' })
    await assert.rejects(repository.bindingConnection('alice', randomUUID()), { code: 'binding_required' })
  } finally {
    await pool.end()
    await admin.query(`DROP SCHEMA ${schema} CASCADE`)
    await admin.end()
  }
})

test('concurrent Connect reserves one bounded owner/workspace/provider acquisition', { skip: !disposable }, async () => {
  const admin = new Pool({ connectionString: databaseURL })
  const schema = `subscription_acquire_${randomUUID().replaceAll('-', '')}`
  await admin.query(`CREATE SCHEMA ${schema}`)
  const pool = new Pool({ connectionString: databaseURL, options: `-c search_path=${schema}` })
  try {
    await pool.query(`CREATE TABLE byos_connections (id uuid PRIMARY KEY,"ownerId" text NOT NULL,"workspaceId" text NOT NULL,provider text NOT NULL,state text NOT NULL,epoch bigint DEFAULT 1,"operationId" uuid,"operationKind" text,"operationDeadline" timestamptz,"removedAt" timestamptz,"createdAt" timestamptz DEFAULT now(),CHECK (("operationId" IS NULL)=("operationKind" IS NULL)),CHECK (("operationId" IS NULL)=("operationDeadline" IS NULL)))`)
    await pool.query(`CREATE TABLE byos_enrollment_transfers ("connectionId" uuid PRIMARY KEY,epoch bigint NOT NULL,"operationId" uuid NOT NULL)`)
    const repo = new SubscriptionRepository(pool), workspace = randomUUID()
    const starts = await Promise.all(Array.from({ length: 6 }, () => repo.acquire('alice', workspace, 'codex')))
    assert.equal(new Set(starts.map(start => start.connectionId)).size, 1)
    assert.equal(starts.filter(start => start.created).length, 1)
    const { rows: [reserved] } = await pool.query(`SELECT state,"operationKind","operationId",epoch,"operationDeadline">now() AND "operationDeadline"<=now()+interval '5 minutes' AS bounded FROM byos_connections WHERE id=$1`, [starts[0].connectionId])
    assert.equal(reserved.state, 'pending')
    assert.equal(reserved.operationKind, 'acquire')
    assert.ok(reserved.operationId)
    assert.equal(reserved.epoch, '1')
    assert.equal(reserved.bounded, true)
    for (const other of [await repo.acquire('bob', workspace, 'codex'), await repo.acquire('alice', randomUUID(), 'codex'), await repo.acquire('alice', workspace, 'claude')]) assert.notEqual(other.connectionId, starts[0].connectionId)
    await pool.query(`UPDATE byos_connections SET "operationDeadline"=now()-interval '1 second' WHERE id=$1`, [starts[0].connectionId])
    assert.notEqual((await repo.acquire('alice', workspace, 'codex')).connectionId, starts[0].connectionId)
    const enrollment = await repo.acquire('alice', workspace, 'codex')
    await pool.query(`INSERT INTO byos_enrollment_transfers SELECT id,epoch,"operationId" FROM byos_connections WHERE id=$1`, [enrollment.connectionId])
    const before = (await pool.query('SELECT * FROM byos_connections WHERE id=$1', [enrollment.connectionId])).rows
    assert.notEqual((await repo.acquire('alice', workspace, 'codex')).connectionId, enrollment.connectionId, 'web sign-in does not take over a recoverable desktop enrollment')
    assert.deepEqual((await pool.query('SELECT * FROM byos_connections WHERE id=$1', [enrollment.connectionId])).rows, before)
  } finally {
    await pool.end()
    await admin.query(`DROP SCHEMA ${schema} CASCADE`)
    await admin.end()
  }
})

test('subscription selections are current saved chats in the authorized workspace, never binding history', { skip: !disposable }, async () => {
  const admin = new Pool({ connectionString: databaseURL })
  const schema = `subscription_selections_${randomUUID().replaceAll('-', '')}`
  await admin.query(`CREATE SCHEMA ${schema}`)
  const pool = new Pool({ connectionString: databaseURL, options: `-c search_path=${schema}` })
  try {
    await pool.query(`CREATE TABLE bots (id uuid PRIMARY KEY,"ownerId" text,"workspaceId" uuid,name text,color text DEFAULT 'encre',shape text DEFAULT 'cercle',"archivedAt" timestamptz);
      CREATE TABLE coordinator_bots ("ownerId" text,"workspaceId" uuid,"botId" uuid,PRIMARY KEY ("ownerId","workspaceId"));
      CREATE TABLE byos_connections (id uuid PRIMARY KEY,"ownerId" text,"workspaceId" text,epoch bigint DEFAULT 1,state text DEFAULT 'connected',paused boolean DEFAULT false,"removedAt" timestamptz);
      CREATE TABLE byos_bindings (id uuid PRIMARY KEY,"ownerId" text,"workspaceId" text,"consumerId" text,"connectionId" uuid,"connectionRevision" bigint DEFAULT 1,route text DEFAULT 'claude_cpa',"createdAt" timestamptz DEFAULT now());
      CREATE TABLE bot_model_choices ("ownerId" text,"workspaceId" uuid,"botKey" text,"bindingId" uuid,"apiKeyId" uuid,PRIMARY KEY ("ownerId","workspaceId","botKey"));
      CREATE TABLE bot_cloud_runtimes ("agentId" uuid,"botId" uuid,"ownerId" text,"workspaceId" uuid)`)
    const repository = new SubscriptionRepository(pool)
    const workspace = randomUUID(), elsewhere = randomUUID()
    const bot = randomUUID(), otherCoordinator = randomUUID(), bobBot = randomUUID(), archived = randomUUID()
    const oldConnection = randomUUID(), selectedConnection = randomUUID(), bobsConnection = randomUUID()
    const oldBinding = randomUUID(), currentBinding = randomUUID(), elsewhereBinding = randomUUID(), bobBinding = randomUUID(), foreignBinding = randomUUID(), archivedBinding = randomUUID()
    await pool.query(`INSERT INTO bots (id,"ownerId","workspaceId",name,"archivedAt") VALUES
      ($1,'alice',$5,'Coordinator',NULL),($2,'alice',$6,'Coordinator',NULL),($3,'bob',$5,'Private teammate bot',NULL),($4,'alice',$5,'Archived bot',now())`, [bot, otherCoordinator, bobBot, archived, workspace, elsewhere])
    // An account's subscription can have been connected in a different workspace.
    await pool.query(`INSERT INTO byos_connections (id,"ownerId","workspaceId") VALUES ($1,'alice',$4),($2,'alice',$5),($3,'bob',$4)`, [oldConnection, selectedConnection, bobsConnection, workspace, elsewhere])
    await pool.query(`INSERT INTO byos_bindings (id,"ownerId","workspaceId","consumerId","connectionId",route) VALUES
      ($1,'alice',$7,$9,$13,'claude_cpa'),($2,'alice',$7,$9,$14,'codex_cpa'),($3,'alice',$8,$10,$14,'claude_cpa'),
      ($4,'alice',$7,$11,$14,'claude_cpa'),($5,'bob',$7,$9,$15,'claude_cpa'),($6,'alice',$7,$12,$14,'claude_cpa')`,
    [oldBinding, currentBinding, elsewhereBinding, bobBinding, foreignBinding, archivedBinding, workspace, elsewhere, bot, otherCoordinator, bobBot, archived, oldConnection, selectedConnection, bobsConnection])
    assert.deepEqual(await repository.connectionBots('alice', workspace), [], 'past bot bindings are not saved chat choices')

    await pool.query(`INSERT INTO bot_model_choices ("ownerId","workspaceId","botKey","bindingId") VALUES
      ('alice',$1,$3,$5),('alice',$2,$4,$6),('bob',$1,$7,$8),('alice',$1,$9,$10)`,
    [workspace, elsewhere, bot, otherCoordinator, currentBinding, elsewhereBinding, bobBot, bobBinding, archived, archivedBinding])
    const selected = { connectionId: selectedConnection, id: bot, name: 'Coordinator', color: 'encre', shape: 'cercle', workspaceId: workspace }
    assert.deepEqual(await repository.connectionBots('alice', workspace), [selected], 'one current workspace Coordinator, without another member or archived bots')
    assert.deepEqual(await repository.connectionBots('alice', elsewhere), [{ ...selected, id: otherCoordinator, workspaceId: elsewhere }])

    // These are selections, not active runs: pausing or reconnecting does not erase a saved pick.
    await pool.query(`UPDATE byos_connections SET paused=true,epoch=2 WHERE id=$1`, [selectedConnection])
    assert.deepEqual(await repository.connectionBots('alice', workspace), [selected])

    await pool.query(`UPDATE bot_model_choices SET "bindingId"=NULL WHERE "ownerId"='alice' AND "workspaceId"=$1 AND "botKey"=$2`, [workspace, bot])
    assert.deepEqual(await repository.connectionBots('alice', workspace), [], 'choosing Mikka default clears the subscription selection')
    await pool.query(`UPDATE bot_model_choices SET "apiKeyId"=$3 WHERE "ownerId"='alice' AND "workspaceId"=$1 AND "botKey"=$2`, [workspace, bot, randomUUID()])
    assert.deepEqual(await repository.connectionBots('alice', workspace), [], 'choosing an API key does not revive old subscription bindings')
    await pool.query(`UPDATE bot_model_choices SET "bindingId"=$3,"apiKeyId"=NULL WHERE "ownerId"='alice' AND "workspaceId"=$1 AND "botKey"=$2`, [workspace, bot, foreignBinding])
    assert.deepEqual(await repository.connectionBots('alice', workspace), [], 'a saved foreign-owner binding never exposes another account')

    await pool.query(`DELETE FROM bot_model_choices WHERE "ownerId"='alice' AND "workspaceId"=$1 AND "botKey"=$2`, [workspace, bot])
    await pool.query(`INSERT INTO coordinator_bots VALUES ('alice',$1,$2)`, [workspace, bot])
    await pool.query(`INSERT INTO bot_model_choices ("ownerId","workspaceId","botKey","bindingId") VALUES ('alice',$1,'coordinator',$2)`, [workspace, currentBinding])
    assert.deepEqual(await repository.connectionBots('alice', workspace), [selected], 'legacy Coordinator choice resolves to the same scoped bot')
    await pool.query(`INSERT INTO bot_model_choices ("ownerId","workspaceId","botKey","bindingId") VALUES ('alice',$1,$2,NULL)`, [workspace, bot])
    assert.deepEqual(await repository.connectionBots('alice', workspace), [], 'the bot-id choice supersedes the legacy Coordinator sentinel')
  } finally {
    await pool.end()
    await admin.query(`DROP SCHEMA ${schema} CASCADE`)
    await admin.end()
  }
})

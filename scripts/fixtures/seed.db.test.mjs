// Every fixture scenario seeds into the suite's own throwaway *_e2e clone of the
// freshly migrated database. A migration that breaks a scenario fails here, so
// the scenarios people use to look at the product never drift from the schema.
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import test from 'node:test'
import pg from 'pg'
import { FAKE_MODELS, startFakeLiteLlm } from '../../tests/fakes/litellm.mjs'
import { setupLocalAccount, startLocalSetup } from '../dev-local/setup.mjs'
import { LOCAL_LITELLM_URL } from '../dev-local/services.mjs'
import { fixtureDatabase } from './guard.mjs'
import { GROUP_BOTS, seedFixture } from './seed.mjs'
import { FIXTURE_SCENARIOS, FIXTURE_TIME } from './scenarios.mjs'

const dbUrl = process.env.E2E_DATABASE_URL
if (!dbUrl && process.env.REQUIRE_DB === '1') throw new Error('Fixture scenario DB test cannot skip in required CI')

test('every fixture scenario seeds on the current schema, twice without change', { skip: !dbUrl }, async t => {
  const pool = new pg.Pool({ connectionString: fixtureDatabase().href, max: 1 })
  t.after(() => pool.end())
  const env = { ...process.env, BETTER_AUTH_SECRET: randomBytes(32).toString('base64url') }
  const other = randomUUID()
  await pool.query('INSERT INTO mikka_workspaces (id,"userId",name) VALUES ($1,$2,$3)', [other, randomUUID(), 'Unrelated'])
  for (const name of FIXTURE_SCENARIOS) {
    const seeded = await seedFixture(pool, name, env)
    const counts = async () => (await pool.query(`SELECT
        EXISTS (SELECT 1 FROM hosted_verifications WHERE "workspaceId"=$1) AS verified,
        (SELECT remaining::int FROM hosted_allowances WHERE "workspaceId"=$1) AS remaining,
        (SELECT count(*)::int FROM issues WHERE "workspaceId"=$1) AS tasks,
        (SELECT count(*)::int FROM workspace_issue_states WHERE workspace_id=$1) AS states,
        (SELECT count(*)::int FROM bots WHERE "workspaceId"=$1) AS bots,
        (SELECT count(*)::int FROM conversations WHERE "workspaceId"=$1 AND kind='group') AS groups,
        (SELECT count(*)::int FROM conversation_messages m JOIN conversations c ON c.id=m."conversationId" WHERE c."workspaceId"=$1) AS messages,
        (SELECT count(*)::int FROM agent_runs WHERE "workspaceId"=$1 AND status NOT IN ('succeeded','stopped','failed','cancelled')) AS unfinished`,
      [seeded.workspaceId])).rows[0]
    const first = await counts()
    await t.test(name, () => {
      assert.equal(first.verified, true)
      assert.equal(first.remaining, 1_000_000_000)
      assert.equal(first.tasks, name === 'empty' ? 0 : 8)
      assert.equal(first.states, 8)
      assert.equal(first.unfinished, 0, 'a fixture never leaves a run unfinished (#1517)')
      assert.equal(first.groups, name === 'group' ? 1 : 0)
      assert.equal(first.bots, (name === 'empty' ? 1 : 2) + (name === 'group' ? GROUP_BOTS.length : 0))
      if (name === 'group') assert.equal(first.messages, 5)
    })
    const tasks = (await pool.query('SELECT "createdAt" FROM issues WHERE "workspaceId"=$1', [seeded.workspaceId])).rows
    assert.ok(tasks.every(task => task.createdAt.toISOString() === FIXTURE_TIME))
    await seedFixture(pool, name, env)
    assert.deepEqual(await counts(), first, `re-seeding ${name} changes nothing`)
  }
  assert.equal((await pool.query('SELECT 1 FROM hosted_verifications WHERE "workspaceId"=$1 UNION ALL SELECT 1 FROM hosted_allowances WHERE "workspaceId"=$1', [other])).rowCount, 0)
})

test('dev:local only provisions a selected active owner, workspace and Bots', { skip: !dbUrl }, async t => {
  const database = fixtureDatabase().href
  const pool = new pg.Pool({ connectionString: database, max: 1 })
  t.after(() => pool.end())
  const query = async (sql, args) => (await pool.query(sql, args)).rows
  const owner = randomUUID(), peer = randomUUID(), workspace = randomUUID(), other = randomUUID()
  for (const id of [owner, peer]) {
    await query('INSERT INTO "user" (id,name,email,"emailVerified","createdAt","updatedAt") VALUES ($1,$1,$2,true,now(),now())', [id, `${id}@example.test`])
  }
  await query(`INSERT INTO mikka_workspaces (id,"userId",name) VALUES ($1,$3,'Selected'),($2,$3,'Other')`, [workspace, other, owner])
  await query(`INSERT INTO mikka_workspace_members ("workspaceId","userId",name,email,role,status) VALUES
    ($1,$3,'Owner','owner@example.test','admin','active'),($1,$4,'Peer','peer@example.test','member','active'),
    ($2,$3,'Owner','owner@example.test','admin','suspended')`, [workspace, other, owner, peer])
  const bot = async (user, scope) => {
    const id = randomUUID()
    await query('INSERT INTO bots (id,"ownerId","workspaceId",name) VALUES ($1,$2,$3,$4)', [id, user, scope, id])
    return id
  }
  const first = await bot(owner, workspace)
  await bot(peer, workspace)
  await bot(owner, other)
  const personal = randomUUID()
  await query(`INSERT INTO model_api_keys (id,"ownerId",provider,name,protocol,ciphertext,iv,"keyVersion",last4,models)
    VALUES ($1,$2,'deepseek','Personal','openai','unused','unused',1,'9999','["personal-model"]')`, [personal, owner])

  // Route only the fixed local models request to this test's ephemeral loopback port.
  const models = await startFakeLiteLlm()
  t.after(() => models.close())
  const redirect = `const send=fetch; globalThis.fetch=request=>{
    if(request.url!=='${LOCAL_LITELLM_URL}/v1/models') throw Error('Unexpected fixture request')
    return send(new Request('${models.url}/v1/models',request))
  }`
  const setup = await startLocalSetup({ ...process.env, NODE_ENV: 'development', NODE_OPTIONS: '--import=data:text/javascript,' + encodeURIComponent(redirect),
    MIKKA_LOCAL_TEST_ACCOUNTS: '1', MIKKA_DEV_SKIP_MODEL_SETUP: '0', E2E_DATABASE_URL: database, MIKKA_DATABASE_URL: database, DATABASE_URL: database,
    WORKSPACE_SECRETS_KEY: randomBytes(32).toString('hex'), BETTER_AUTH_SECRET: randomBytes(32).toString('base64url') })
  t.after(() => setup.close())
  const select = (userId, id) => setupLocalAccount({ setupSocket: setup.socketPath }, {
    userId, request: async () => Response.json({ currentAccountId: userId, workspace: { id } }),
  })
  const connections = () => query('SELECT "userId","githubAccountId","updatedAt" FROM github_connections WHERE "userId" IN ($1,$2)', [owner, peer])
  const keys = () => query('SELECT id,"ownerId" FROM model_api_keys WHERE "ownerId" IN ($1,$2) AND id<>$3', [owner, peer, personal])
  const choices = () => query('SELECT "ownerId","workspaceId","botKey","apiKeyId","apiKeyModel" FROM bot_model_choices WHERE "ownerId" IN ($1,$2)', [owner, peer])
  const balances = () => query('SELECT "workspaceId",remaining::int FROM hosted_allowances WHERE "workspaceId" IN ($1,$2)', [workspace, other])
  await assert.rejects(select(peer, workspace), /Local fixture setup failed/)
  await assert.rejects(select(owner, other), /Local fixture setup failed/)
  assert.deepEqual(await Promise.all([connections(), keys(), choices(), balances()]), [[], [], [], []])

  await Promise.all([select(owner, workspace), select(owner, workspace)])
  const saved = await connections()
  assert.deepEqual(saved.map(row => [row.userId, row.githubAccountId]), [[owner, '4242']])
  const stored = await keys()
  assert.equal(stored.length, 1)
  const key = stored[0].id
  const selected = botKey => ({ ownerId: owner, workspaceId: workspace, botKey, apiKeyId: key, apiKeyModel: FAKE_MODELS[0] })
  assert.deepEqual(new Set(await choices()), new Set([selected(first), selected('coordinator')]))
  assert.deepEqual(await balances(), [{ workspaceId: workspace, remaining: 1_000_000_000 }])
  assert.deepEqual(await query('SELECT 1 FROM account WHERE "userId" IN ($1,$2)', [owner, peer]), [])
  assert.deepEqual(await query('SELECT "workspaceId" FROM hosted_verifications WHERE "workspaceId" IN ($1,$2)', [workspace, other]), [{ workspaceId: workspace }])
  const dispatch = () => query('SELECT "sourceId",model FROM model_order_entries WHERE "ownerId"=$1 AND "workspaceId"=$2 ORDER BY position LIMIT 1', [owner, workspace])
  assert.deepEqual(await dispatch(), [{ sourceId: key, model: FAKE_MODELS[0] }])

  // A later Bot gets setup without replacing a person's selection or topping up credit.
  const later = await bot(owner, workspace)
  await query('UPDATE hosted_allowances SET remaining=42 WHERE "workspaceId"=$1', [workspace])
  await query(`UPDATE bot_model_choices SET "apiKeyId"=$1,"apiKeyModel"='personal-model' WHERE "ownerId"=$2 AND "workspaceId"=$3 AND "botKey"=$4`, [personal, owner, workspace, first])
  await query('UPDATE model_order_entries SET position=CASE WHEN "sourceId"=$3 THEN 0 ELSE 1 END WHERE "ownerId"=$1 AND "workspaceId"=$2', [owner, workspace, personal])
  await select(owner, workspace)
  assert.deepEqual(await dispatch(), [{ sourceId: personal, model: 'personal-model' }])
  assert.deepEqual(await connections(), saved)
  assert.deepEqual(await keys(), [{ id: key, ownerId: owner }])
  assert.deepEqual(await balances(), [{ workspaceId: workspace, remaining: 42 }])
  assert.deepEqual(new Set(await choices()), new Set([selected(later), selected('coordinator'), { ...selected(first), apiKeyId: personal, apiKeyModel: 'personal-model' }]))
})

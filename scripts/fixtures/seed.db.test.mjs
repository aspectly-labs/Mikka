// Every fixture scenario seeds into the suite's own throwaway *_e2e clone of the
// freshly migrated database. A migration that breaks a scenario fails here, so
// the scenarios people use to look at the product never drift from the schema.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'
import pg from 'pg'
import { fixtureDatabase } from './guard.mjs'
import { GROUP_BOTS, seedFixture } from './seed.mjs'
import { FIXTURE_SCENARIOS, FIXTURE_TIME } from './scenarios.mjs'

const dbUrl = process.env.E2E_DATABASE_URL
if (!dbUrl && process.env.REQUIRE_DB === '1') throw new Error('Fixture scenario DB test cannot skip in required CI')

test('every fixture scenario seeds on the current schema, twice without change', { skip: !dbUrl }, async t => {
  const pool = new pg.Pool({ connectionString: fixtureDatabase().href, max: 1 })
  t.after(() => pool.end())
  const env = { ...process.env, BETTER_AUTH_SECRET: randomBytes(32).toString('base64url') }
  for (const name of FIXTURE_SCENARIOS) {
    const seeded = await seedFixture(pool, name, env)
    const counts = async () => (await pool.query(`SELECT
        (SELECT count(*)::int FROM issues WHERE "workspaceId"=$1) AS tasks,
        (SELECT count(*)::int FROM workspace_issue_states WHERE workspace_id=$1) AS states,
        (SELECT count(*)::int FROM bots WHERE "workspaceId"=$1) AS bots,
        (SELECT count(*)::int FROM conversations WHERE "workspaceId"=$1 AND kind='group') AS groups,
        (SELECT count(*)::int FROM conversation_messages m JOIN conversations c ON c.id=m."conversationId" WHERE c."workspaceId"=$1) AS messages,
        (SELECT count(*)::int FROM agent_runs WHERE "workspaceId"=$1 AND status NOT IN ('succeeded','stopped','failed','cancelled')) AS unfinished`,
      [seeded.workspaceId])).rows[0]
    const first = await counts()
    await t.test(name, () => {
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
})

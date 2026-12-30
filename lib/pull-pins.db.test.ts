import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { withActivitySession } from '../tests/fixtures/activity-runtime.mjs'
import { isE2eTarget } from '../tests/helpers/e2e-target.mjs'
import { seedFixtureWorkspace } from '../tests/helpers/task-workspace'
import { listPullPins, MAX_PULL_PINS, setPullPins } from './pull-pins'
import { tokenWorkspace } from './tokens/principal'

// drizzle/20261120045013: a person's saved list views and PR pins, against the migrated
// isolated database. Each row belongs to one person in one workspace; nothing crosses.
const target = process.env.E2E_DATABASE_URL
const valid = isE2eTarget(target) && target === process.env.MIKKA_DATABASE_URL && target === process.env.DATABASE_URL
if (process.env.REQUIRE_DB === '1' && !valid) throw new Error('PR pin tests require a matching isolated loopback _e2e URL')

test('PR pins respect ownership, workspace and capacity', { skip: !valid }, async t => {
  const { pool } = await import('./db')
  const { workspacePool } = await import('./workspace-db')
  const { actAs } = await import('./acting-user')
  const actions = await import('../app/actions/list-views')
  t.after(() => Promise.all([pool.end(), workspacePool.end()]))
  const alex = `views-alex-${randomUUID()}`, dana = `views-dana-${randomUUID()}`
  try {
    await pool.query(`INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,'A',$2,true,now(),now()),($3,'D',$4,true,now(),now())`,
      [alex, `${alex}@example.invalid`, dana, `${dana}@example.invalid`])
    const here = await seedFixtureWorkspace(workspacePool, alex)
    const there = await seedFixtureWorkspace(workspacePool, alex, 'team')
    const foreign = await seedFixtureWorkspace(workspacePool, dana)

    await t.test('pin actions require access to the named workspace and reject malformed batches atomically', async () => {
      const url = 'https://github.com/acme/app/pull/42'
      await assert.rejects(actions.listPullPins(there), { code: 'authRequired' })
      await withActivitySession(alex, async () => {
        // @ts-expect-error A missing workspace must never select the cookie's workspace.
        await assert.rejects(actions.setPullPins(undefined, [url], true), { code: 'validationGeneric' })
        await assert.rejects(actions.listPullPins(''), { code: 'validationGeneric' })
        await assert.rejects(actions.setPullPins(foreign, [url], true), { code: 'workspaceAccessDenied' })
        assert.deepEqual(await listPullPins(pool, alex, foreign), [])
        assert.deepEqual(await actions.setPullPins(there, [url], true), { pins: [url] })
        await assert.rejects(actAs({ id: alex, [tokenWorkspace]: here }, () => actions.setPullPins(there, [url], false)), { code: 'workspaceAccessDenied' })
        assert.deepEqual(await actions.setPullPins(there, [url, url + '/files'], false), { error: 'validationGeneric' })
        assert.deepEqual(await actions.listPullPins(there), [url])
        assert.deepEqual(await listPullPins(pool, alex, here), [])
        assert.deepEqual(await actions.setPullPins(there, [url], false), { pins: [] })
      }, here)
    })

    await t.test('the database still rejects invalid saved views', async () => {
      await assert.rejects(pool.query(`INSERT INTO saved_views(id,"ownerId","workspaceId",scope,name,filters) VALUES($1,$2,$3,'bots','x','{}')`, [randomUUID(), alex, here]), /check/i)
      await assert.rejects(pool.query(`INSERT INTO saved_views(id,"ownerId","workspaceId",scope,name,filters) VALUES($1,$2,$3,'pulls','  ','{}')`, [randomUUID(), alex, here]), /check/i)
      await assert.rejects(pool.query(`INSERT INTO saved_views(id,"ownerId","workspaceId",scope,name,filters) VALUES($1,$2,$3,'pulls','x','[]')`, [randomUUID(), alex, here]), /check/i)
      await assert.rejects(pool.query(
        `INSERT INTO saved_views(id,"ownerId","workspaceId",scope,name,filters)
         VALUES($1,$2,$3,'pulls','big',jsonb_build_object('text',repeat('x',8192)))`,
        [randomUUID(), alex, here],
      ), /check/i)
    })

    await t.test('pins are stored by PR key, toggled per person and workspace, and stop at MAX_PULL_PINS', async () => {
      const url = 'https://github.com/Acme/App/pull/7'
      assert.deepEqual(await setPullPins(pool, alex, { workspaceId: here, urls: [url, url + '/'], pinned: true }), ['https://github.com/acme/app/pull/7'])
      assert.deepEqual(await setPullPins(pool, alex, { workspaceId: here, urls: [url], pinned: true }), ['https://github.com/acme/app/pull/7'], 'pinning twice changes nothing')
      assert.deepEqual(await listPullPins(pool, dana, here), [])
      assert.deepEqual(await listPullPins(pool, alex, there), [])
      assert.deepEqual(await setPullPins(pool, alex, { workspaceId: here, urls: [url], pinned: false }), [])
      assert.equal(await setPullPins(pool, alex, { workspaceId: here, urls: [url, 'https://example.com/a/b/pull/1'], pinned: true }), 'invalidInput')
      assert.deepEqual(await listPullPins(pool, alex, here), [])
      const many = Array.from({ length: MAX_PULL_PINS }, (_, index) => `https://github.com/acme/app/pull/${index + 1}`)
      for (let index = 0; index < many.length; index += 100)
        assert.ok(Array.isArray(await setPullPins(pool, alex, { workspaceId: there, urls: many.slice(index, index + 100), pinned: true })))
      const extra = ['https://github.com/acme/app/pull/999']
      assert.equal(await setPullPins(pool, alex, { workspaceId: there, urls: extra, pinned: true }), 'pinLimit')
      assert.deepEqual(await withActivitySession(alex, () => actions.setPullPins(there, extra, true)), { error: 'pullPinLimit' })
      assert.equal((await listPullPins(pool, alex, there)).length, MAX_PULL_PINS)
      assert.ok(Array.isArray(await setPullPins(pool, alex, { workspaceId: there, urls: [many[0]], pinned: true })), 'an existing pin is not over the limit')
    })

    await t.test('only one concurrent pin takes the last place', async () => {
      const space = randomUUID()
      const filled = Array.from({ length: MAX_PULL_PINS - 1 }, (_, index) => `https://github.com/acme/edge/pull/${index + 1}`)
      for (let index = 0; index < filled.length; index += 100)
        await setPullPins(pool, alex, { workspaceId: space, urls: filled.slice(index, index + 100), pinned: true })
      const racing = await Promise.all([1001, 1002, 1003].map(n =>
        setPullPins(pool, alex, { workspaceId: space, urls: [`https://github.com/acme/edge/pull/${n}`], pinned: true })))
      assert.equal(racing.filter(Array.isArray).length, 1)
      assert.equal(racing.filter(result => result === 'pinLimit').length, 2)
      assert.equal((await listPullPins(pool, alex, space)).length, MAX_PULL_PINS)
    })

    await t.test('deleting the person removes their stored views', async () => {
      await pool.query(`INSERT INTO saved_views(id,"ownerId","workspaceId",scope,name,filters) VALUES($1,$2,$3,'pulls','Mine','{}')`, [randomUUID(), dana, here])
      await pool.query('DELETE FROM "user" WHERE id=$1', [dana])
      assert.equal((await pool.query('SELECT 1 FROM saved_views WHERE "ownerId"=$1', [dana])).rowCount, 0)
    })
  } finally {
    await workspacePool.query('DELETE FROM mikka_workspace_members WHERE "userId"=ANY($1)', [[alex, dana]])
    await workspacePool.query('DELETE FROM mikka_workspaces WHERE "userId"=ANY($1)', [[alex, dana]])
    await pool.query('DELETE FROM "user" WHERE id = ANY($1)', [[alex, dana]])
  }
})

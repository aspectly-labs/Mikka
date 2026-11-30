import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { Pool } from 'pg'

const appUrl = process.env.MIKKA_DATABASE_URL
const workspaceUrl = process.env.DATABASE_URL
const isolated = appUrl && workspaceUrl && appUrl !== workspaceUrl
  && new URL(appUrl).hostname === '127.0.0.1' && new URL(workspaceUrl).hostname === '127.0.0.1'
  && new URL(appUrl).pathname.endsWith('_e2e') && new URL(workspaceUrl).pathname.endsWith('_e2e')
if (!isolated && process.env.REQUIRE_DB === '1') throw new Error('workspace deletion journal tests require separate local APP/WS *_e2e databases')

test('workspace deletion journal recovers across real APP/WS commit boundaries', { skip: !isolated }, async t => {
  const app = new Pool({ connectionString: appUrl, max: 4 })
  const ws = new Pool({ connectionString: workspaceUrl, max: 4 })
  t.after(async () => { await Promise.all([app.end(), ws.end()]) })
  const general = await import('../lib/workspace-admin/general')

  async function seed(label: string) {
    const admin = `${label}-admin-${randomUUID()}`
    const member = `${label}-member-${randomUUID()}`
    const workspaceId = randomUUID(), teamId = randomUUID(), projectId = randomUUID(), botId = randomUUID()
    const name = `Doomed ${label} ${workspaceId.slice(0, 8)}`
    await app.query('insert into "user" (id,name,email,"emailVerified","createdAt","updatedAt") values ($1,$2,$3,true,now(),now()),($4,$5,$6,true,now(),now())',
      [admin, admin, `${admin}@example.invalid`, member, member, `${member}@example.invalid`])
    await app.query('insert into bots (id,"ownerId","workspaceId",name) values ($1,$2,$3,$4)', [botId, admin, workspaceId, `Bot ${label}`])
    await ws.query('insert into mikka_workspaces (id,"userId",name,slug,kind) values ($1,$2,$3,$4,\x27team\x27)', [workspaceId, admin, name, `ws-${workspaceId.slice(0, 8)}`])
    for (const [userId, role] of [[admin, 'admin'], [member, 'member']] as const) {
      await ws.query('insert into mikka_workspace_members ("workspaceId","userId",name,email,role,status) values ($1,$2,$2,$3,$4,\x27active\x27)', [workspaceId, userId, `${userId}@example.invalid`, role])
    }
    await ws.query('insert into mikka_teams (id,"workspaceId","userId",name,identifier) values ($1,$2,$3,$4,$5)', [teamId, workspaceId, admin, `Team ${label}`, `T${randomUUID().replaceAll('-', '').slice(0, 5).toUpperCase()}`])
    await ws.query('insert into mikka_team_members ("teamId","userId",role) values ($1,$2,\x27owner\x27)', [teamId, admin])
    await ws.query(`insert into workspace_projects (id,"userId","workspaceId",name,summary,description,status,priority,lead,team,"startDate","targetDate","issueIds",revision)
      values ($1,$2,$3,'P','','','planned','none','','','','','[]',1)`, [projectId, admin, workspaceId])
    await ws.query('insert into mikka_team_projects ("projectId","teamId","workspaceId","userId") values ($1,$2,$3,$4)', [projectId, teamId, workspaceId, admin])
    return { admin, workspaceId, teamId, projectId, botId, name }
  }
  const count = async (pool: Pool, text: string, values: unknown[]) => Number((await pool.query<{ n: string }>(`select count(*)::text n from ${text}`, values)).rows[0].n)
  const job = async (id: string) => (await app.query('select * from workspace_deletion_jobs where "workspaceId"=$1', [id])).rows[0]

  await t.test('a clean delete completes with a retained journal receipt and removes the barrier', async () => {
    const fixture = await seed('clean')
    const result = await general.deleteWorkspaceData(fixture.admin, fixture.workspaceId, fixture.name)
    assert.deepEqual(result.deleted, { bots: 1, threads: 0, tasks: 0, projects: 1, teams: 1, invitations: 0, members: 2 })
    const row = await job(fixture.workspaceId)
    assert.equal(row.stage, 'completed')
    assert.deepEqual(row.deletedCounts, result.deleted)
    assert.equal(await count(app, 'bots where id=$1', [fixture.botId]), 0)
    assert.equal(await count(ws, 'mikka_workspaces where id=$1', [fixture.workspaceId]), 0)
    assert.equal(await count(ws, 'account_deletion_workspace_guards where "workspaceId"=$1', [fixture.workspaceId]), 0)
  })

  await t.test('APP commit followed by WS rollback leaves main_deleted and the durable write barrier', async () => {
    const fixture = await seed('ws-failure')
    const suffix = randomUUID().replaceAll('-', ''), fn = `workspace_delete_fail_${suffix}`
    await ws.query(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'simulated_workspace_failure'; END $$`)
    await ws.query(`CREATE TRIGGER ${fn} BEFORE DELETE ON mikka_workspaces FOR EACH ROW EXECUTE FUNCTION ${fn}()`)
    try {
      await assert.rejects(general.deleteWorkspaceData(fixture.admin, fixture.workspaceId, fixture.name), (error: unknown) => String((error as { cause?: unknown }).cause).includes('simulated_workspace_failure'))
      const row = await job(fixture.workspaceId)
      assert.equal(row.stage, 'main_deleted')
      assert.deepEqual(row.deletedCounts, { bots: 1, threads: 0, tasks: 0 })
      assert.equal(await count(app, 'bots where id=$1', [fixture.botId]), 0, 'APP deletion really committed')
      assert.equal(await count(ws, 'mikka_workspaces where id=$1', [fixture.workspaceId]), 1, 'WS deletion rolled back')
      await assert.rejects(ws.query('insert into mikka_teams (id,"workspaceId","userId",name,identifier) values ($1,$2,$3,\x27Late\x27,\x27LATE1\x27)', [randomUUID(), fixture.workspaceId, fixture.admin]), /account_deletion_pending/)
    } finally {
      await ws.query(`DROP TRIGGER IF EXISTS ${fn} ON mikka_workspaces`)
      await ws.query(`DROP FUNCTION IF EXISTS ${fn}()`)
    }
    const result = await general.resumeWorkspaceDeletion((await job(fixture.workspaceId)).id)
    assert.deepEqual(result.deleted, { bots: 1, threads: 0, tasks: 0, projects: 1, teams: 1, invitations: 0, members: 2 })
    assert.equal((await job(fixture.workspaceId)).stage, 'completed')
  })

  await t.test('WS commit followed by APP journal failure is repaired from the WS receipt, never zero recounts', async () => {
    const fixture = await seed('app-journal-failure')
    const suffix = randomUUID().replaceAll('-', ''), fn = `workspace_journal_fail_${suffix}`
    await app.query(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.stage='workspace_deleted' THEN RAISE EXCEPTION 'simulated_journal_failure'; END IF; RETURN NEW; END $$`)
    await app.query(`CREATE TRIGGER ${fn} BEFORE UPDATE ON workspace_deletion_jobs FOR EACH ROW EXECUTE FUNCTION ${fn}()`)
    try {
      await assert.rejects(general.deleteWorkspaceData(fixture.admin, fixture.workspaceId, fixture.name), /simulated_journal_failure/)
      const row = await job(fixture.workspaceId)
      assert.equal(row.stage, 'main_deleted', 'APP journal update rolled back after WS committed')
      assert.equal(await count(ws, 'mikka_workspaces where id=$1', [fixture.workspaceId]), 0, 'WS deletion really committed')
      const receipt = (await ws.query('select "deletedCounts","committedAt" from account_deletion_workspace_guards where "workspaceId"=$1', [fixture.workspaceId])).rows[0]
      assert.ok(receipt.committedAt, 'WS receipt committed with the deletion')
      assert.deepEqual(receipt.deletedCounts, { bots: 1, threads: 0, tasks: 0, projects: 1, teams: 1, invitations: 0, members: 2 })
    } finally {
      await app.query(`DROP TRIGGER IF EXISTS ${fn} ON workspace_deletion_jobs`)
      await app.query(`DROP FUNCTION IF EXISTS ${fn}()`)
    }
    const result = await general.resumeWorkspaceDeletion((await job(fixture.workspaceId)).id)
    assert.deepEqual(result.deleted, { bots: 1, threads: 0, tasks: 0, projects: 1, teams: 1, invitations: 0, members: 2 })
    assert.equal((await job(fixture.workspaceId)).stage, 'completed')
  })
})

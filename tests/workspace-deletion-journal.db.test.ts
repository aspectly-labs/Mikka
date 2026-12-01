import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { Pool } from 'pg'
import { SQL, is, sql } from 'drizzle-orm'
import { PgDialect, PgTable, getTableConfig } from 'drizzle-orm/pg-core'
import * as workspaceSchema from '../lib/db/workspace-schema'
import * as teamSchema from '../lib/db/team-schema'
import * as projectSchema from '../lib/db/project-schema'
import { createTestDatabase, dropTestDatabase } from './support/drop-test-database'

const mainURL = process.env.E2E_DATABASE_URL
const shared = process.env.WORKSPACE_DELETION_TEST_TOPOLOGY === 'shared'
function isolated(value: string) {
  const target = new URL(value)
  if (!['postgres:', 'postgresql:'].includes(target.protocol) || target.hostname !== '127.0.0.1' || !target.pathname.endsWith('_e2e') || target.search || target.hash) throw new Error('workspace deletion journal tests require isolated loopback *_e2e targets')
  return target
}
if (mainURL && (process.env.MIKKA_DATABASE_URL !== mainURL || process.env.DATABASE_URL !== mainURL)) throw new Error('workspace deletion journal tests start from the matching isolated E2E target')
if (mainURL) isolated(mainURL)
if (!mainURL && process.env.REQUIRE_DB === '1') throw new Error('required workspace deletion journal database cannot skip')

// Mirrors the audit-delivery split-store fixture: the APP store is the migrated
// E2E database, while this empty database receives the real Workspace DDL.
async function prepareWorkspace(database: Pool) {
  for (const name of [
    '0006_workspace_tables.sql', '0014_workspace_teams.sql', '20261029213938_workspace_admin_identity.sql',
    '20261101020200_personal_workspace_kind.sql', '20261120201500_workspace_task_prefix.sql',
    '20261126000109_workspace_two_factor_requirement.sql', '20261025005500_mikka_team_tables.sql', '20261111030000_project_v2.sql',
  ]) await database.query(await readFile(new URL(`../drizzle/${name}`, import.meta.url), 'utf8'))
  const dialect = new PgDialect(), ident = (name: string) => dialect.sqlToQuery(sql`${sql.identifier(name)}`).sql
  function defaultValue(value: unknown) {
    if (value instanceof SQL) return dialect.sqlToQuery(value).sql
    if (typeof value === 'boolean' || typeof value === 'number') return String(value)
    return `'${(typeof value === 'object' ? JSON.stringify(value) : String(value)).replaceAll("'", "''")}'`
  }
  for (const table of [...Object.values(workspaceSchema), ...Object.values(teamSchema), ...Object.values(projectSchema)]) {
    if (!is(table, PgTable) || table === workspaceSchema.workspaceAuditOutbox) continue
    const config = getTableConfig(table)
    const columns = config.columns.map(column => [ident(column.name), column.getSQLType(), column.notNull ? 'NOT NULL' : '', column.primary ? 'PRIMARY KEY' : '', column.isUnique ? 'UNIQUE' : '', column.default === undefined ? '' : `DEFAULT ${defaultValue(column.default)}`].filter(Boolean).join(' '))
    const keys = [...config.primaryKeys.map(key => `PRIMARY KEY (${key.columns.map(column => ident(column.name)).join(',')})`), ...config.uniqueConstraints.map(key => `UNIQUE (${key.columns.map(column => ident(column.name)).join(',')})`)]
    await database.query(`CREATE TABLE IF NOT EXISTS ${ident(config.name)} (${[...columns, ...keys].join(',')})`)
  }
  if (!(await database.query("SELECT to_regclass('workspace_audit_outbox') relation")).rows[0].relation) await database.query(await readFile(new URL('../drizzle/20261031060512_workspace_audit_outbox.sql', import.meta.url), 'utf8'))
  if (!(await database.query("SELECT to_regclass('workspace_audit_exports') relation")).rows[0].relation) await database.query(await readFile(new URL('../drizzle/20261031050730_audit_export_snapshots.sql', import.meta.url), 'utf8'))
  if (!(await database.query("SELECT to_regclass('mikka_workspace_entitlements') relation")).rows[0].relation) await database.query(await readFile(new URL('../drizzle/20261109035010_team_entitlements.sql', import.meta.url), 'utf8'))
  if (!(await database.query("SELECT to_regclass('mikka_organization_workspaces') relation")).rows[0].relation) await database.query(await readFile(new URL('../drizzle/20261109035020_organization_governance.sql', import.meta.url), 'utf8'))
  if (!(await database.query("SELECT to_regclass('mikka_organization_billing_accounts') relation")).rows[0].relation) await database.query(await readFile(new URL('../drizzle/20261110150009_billing_entitlements.sql', import.meta.url), 'utf8'))
  for (const name of [
    '20261031050732_workspace_deletion_guards.sql',
    '20261130132426_workspace_deletion_commit_receipts.sql',
    '20261130134140_workspace_deletion_journal_guard_exclusion.sql',
    '20261201114817_workspace_deletion_write_fence_workspace.sql',
    '20261201114819_workspace_deletion_consumer_workspace.sql',
  ]) await database.query(await readFile(new URL(`../drizzle/${name}`, import.meta.url), 'utf8'))
}

test(`workspace deletion journal: ${shared ? 'same database, separate pools' : 'split APP/WS databases'}`, { skip: !mainURL }, async t => {
  const admin = new Pool({ connectionString: mainURL, max: 2 })
  const previousWorkspace = process.env.DATABASE_URL
  const databaseName = `workspace_delete_${randomUUID().replaceAll('-', '')}_e2e`
  const target = new URL(mainURL!)
  if (!shared) {
    await createTestDatabase(admin, databaseName)
    target.pathname = `/${databaseName}`
  }
  const workspaceURL = target.href
  isolated(workspaceURL)
  assert.equal(workspaceURL === new URL(mainURL!).href, shared)
  process.env.MIKKA_DATABASE_URL = mainURL!
  process.env.DATABASE_URL = workspaceURL
  const app = new Pool({ connectionString: mainURL, max: 4 })
  const ws = new Pool({ connectionString: workspaceURL, max: 4 })
  if (!shared) await prepareWorkspace(ws)
  const identity = async (database: Pool) => (await database.query('SELECT current_database() AS name, oid FROM pg_database WHERE datname=current_database()')).rows[0]
  assert.equal((await identity(app)).oid === (await identity(ws)).oid, shared)
  console.log(JSON.stringify({ topology: shared ? 'same-database' : 'split', app: await identity(app), workspace: await identity(ws) }))
  process.env.NODE_ENV = 'test'
  process.env.MIKKA_FLAG_OVERRIDES = JSON.stringify({ 'mikka-workspace-deletion-journal': true })
  const [general, { pool: moduleAppPool }, { workspacePool: moduleWorkspacePool }] = await Promise.all([
    import('../lib/workspace-admin/general'), import('../lib/db'), import('../lib/workspace-db'),
  ])
  t.after(async () => {
    process.env.DATABASE_URL = previousWorkspace
    await app.end()
    if (shared) await Promise.all([ws.end(), moduleWorkspacePool.end()])
    else await dropTestDatabase(admin, databaseName, ws, moduleWorkspacePool)
    await moduleAppPool.end()
    await admin.end()
  })

  async function seed(label: string) {
    const adminId = `${label}-admin-${randomUUID()}`
    const member = `${label}-member-${randomUUID()}`
    const workspaceId = randomUUID(), teamId = randomUUID(), projectId = randomUUID(), botId = randomUUID()
    const name = `Doomed ${label} ${workspaceId.slice(0, 8)}`
    await app.query('insert into "user" (id,name,email,"emailVerified","createdAt","updatedAt") values ($1,$2,$3,true,now(),now()),($4,$5,$6,true,now(),now())',
      [adminId, adminId, `${adminId}@example.invalid`, member, member, `${member}@example.invalid`])
    await app.query('insert into bots (id,"ownerId","workspaceId",name) values ($1,$2,$3,$4)', [botId, adminId, workspaceId, `Bot ${label}`])
    await ws.query("insert into mikka_workspaces (id,\"userId\",name,slug,kind) values ($1,$2,$3,$4,'team')", [workspaceId, adminId, name, `ws-${workspaceId.slice(0, 8)}`])
    for (const [userId, role] of [[adminId, 'admin'], [member, 'member']] as const) {
      await ws.query("insert into mikka_workspace_members (\"workspaceId\",\"userId\",name,email,role,status) values ($1,$2,$2,$3,$4,'active')", [workspaceId, userId, `${userId}@example.invalid`, role])
    }
    await ws.query('insert into mikka_teams (id,"workspaceId","userId",name,identifier) values ($1,$2,$3,$4,$5)', [teamId, workspaceId, adminId, `Team ${label}`, `T${randomUUID().replaceAll('-', '').slice(0, 5).toUpperCase()}`])
    await ws.query("insert into mikka_team_members (\"teamId\",\"userId\",role) values ($1,$2,'owner')", [teamId, adminId])
    await ws.query(`insert into workspace_projects (id,"userId","workspaceId",name,summary,description,status,priority,lead,team,"startDate","targetDate","issueIds",revision)
      values ($1,$2,$3,'P','','','planned','none','','','','','[]',1)`, [projectId, adminId, workspaceId])
    await ws.query('insert into mikka_team_projects ("projectId","teamId","workspaceId","userId") values ($1,$2,$3,$4)', [projectId, teamId, workspaceId, adminId])
    return { admin: adminId, member, workspaceId, teamId, projectId, botId, name }
  }
  const count = async (pool: Pool, text: string, values: unknown[]) => Number((await pool.query<{ n: string }>(`select count(*)::text n from ${text}`, values)).rows[0].n)
  const job = async (id: string) => (await app.query('select * from workspace_deletion_jobs where "workspaceId"=$1', [id])).rows[0]

  await t.test('the producer stays off without its release flag and leaves no journal', async () => {
    const enabled = process.env.MIKKA_FLAG_OVERRIDES
    const witnessJob = randomUUID()
    delete process.env.MIKKA_FLAG_OVERRIDES
    try {
      const fixture = await seed('legacy-off')
      const witness = await seed('legacy-witness')
      await app.query(`INSERT INTO workspace_deletion_jobs(id,"workspaceId","requestedBy","authorizationVersion","authorizedAt","nextAttemptAt")
        VALUES($1,$2,$3,1,now(),now())`, [witnessJob, witness.workspaceId, witness.admin])
      const before = (await app.query('SELECT * FROM workspace_deletion_jobs WHERE id=$1', [witnessJob])).rows[0]
      const result = await general.deleteWorkspaceData(fixture.admin, fixture.workspaceId, fixture.name)
      assert.deepEqual(result.deleted, { bots: 1, threads: 0, tasks: 0, projects: 1, teams: 1, invitations: 0, members: 2 })
      assert.equal(await count(app, 'workspace_deletion_jobs where "workspaceId"=$1', [fixture.workspaceId]), 0, 'no journal is produced while the activation flag is off')
      assert.equal(await count(ws, 'mikka_workspaces where id=$1', [fixture.workspaceId]), 0)
      assert.deepEqual((await app.query('SELECT * FROM workspace_deletion_jobs WHERE id=$1', [witnessJob])).rows[0], before,
        'the legacy/older deletion path neither crashes on nor consumes an unknown journal for another workspace')
    } finally {
      process.env.MIKKA_FLAG_OVERRIDES = enabled
    }
    const leftover = (await app.query('SELECT id,"workspaceId" FROM workspace_deletion_jobs WHERE id=$1 AND stage=$2', [witnessJob, 'requested'])).rows[0]
    assert.ok(leftover, 'the witness journal remains requested until the consumer-aware build takes it over')
    const takeover = await general.resumeWorkspaceDeletion(leftover.id)
    assert.equal(takeover.deleted.projects, 1)
    assert.equal((await job(leftover.workspaceId)).stage, 'completed', 'after re-upgrade the resumer takes over the journal the older path left untouched')
    const { deliverWorkspaceAudits } = await import('../lib/audit/delivery')
    assert.deepEqual(await deliverWorkspaceAudits({ main: app, workspace: ws }, 10), { delivered: 1, failed: 0 }, 'the takeover receipt is delivered before later isolated audit assertions')
  })

  await t.test('a clean delete with Project ACL completes, retains evidence and removes the barrier', async () => {
    const fixture = await seed('clean')
    await app.query(`insert into resource_access_policies(kind,id,"workspaceId","ownerId",visibility,provenance)
      values('project',$1,$2,$3,'shared','created')`, [fixture.projectId, fixture.workspaceId, fixture.admin])
    await app.query(`update resource_access_policies set visibility='private' where kind='project' and id=$1`, [fixture.projectId])
    const { rows: [epoch] } = await app.query<{ epoch: string }>(
      'select epoch::text from resource_access_workspace_epochs where "workspaceId"=$1', [fixture.workspaceId])
    const priorEpoch = epoch?.epoch
    assert.equal(priorEpoch, '1', 'a restrictive ACL change advances the derived epoch')
    const result = await general.deleteWorkspaceData(fixture.admin, fixture.workspaceId, fixture.name)
    assert.deepEqual(result.deleted, { bots: 1, threads: 0, tasks: 0, projects: 1, teams: 1, invitations: 0, members: 2 })
    const row = await job(fixture.workspaceId)
    assert.equal(row.stage, 'completed')
    assert.deepEqual(row.deletedCounts, result.deleted)
    assert.equal(await count(app, 'bots where id=$1', [fixture.botId]), 0)
    assert.equal(await count(ws, 'mikka_workspaces where id=$1', [fixture.workspaceId]), 0)
    assert.equal(await count(ws, 'workspace_projects where id=$1', [fixture.projectId]), 0)
    assert.equal(await count(app, 'resource_access_policies where kind=$1 and id=$2', ['project', fixture.projectId]), 0)
    assert.equal(await count(app, 'resource_access_workspace_epochs where "workspaceId"=$1', [fixture.workspaceId]), 0)
    assert.equal(await count(app, `resource_access_events where "resourceKind"='project' and "resourceId"=$1
      and action='delete' and "workspaceEpoch">$2::bigint`, [fixture.projectId, priorEpoch]), 1,
    'the retained deletion audit records the ACL epoch tick before the derived counter is removed')
    assert.equal(await count(ws, 'account_deletion_workspace_guards where "workspaceId"=$1', [fixture.workspaceId]), 0)
    const pending = (await ws.query<{ id: string; action: string }>(`select id,payload->>'action' as action from workspace_audit_outbox where "workspaceId"=$1`, [fixture.workspaceId])).rows
    assert.deepEqual(pending.map(row => row.action), ['workspace.deleted'], 'the final deletion audit intent commits with the WS deletion')
    const { deliverWorkspaceAudits } = await import('../lib/audit/delivery')
    assert.deepEqual(await deliverWorkspaceAudits({ main: app, workspace: ws }, 10), { delivered: 1, failed: 0 })
    assert.equal(await count(app, 'workspace_audit_events where id=$1 and action=$2', [pending[0]!.id, 'workspace.deleted']), 1, 'delivery appends the committed audit evidence after deletion')
    assert.equal(await count(ws, 'workspace_audit_outbox where id=$1 and "deliveredAt" is not null and payload is null', [pending[0]!.id]), 1, 'the delivery acknowledgement is a legitimate internal write')
  })

  await t.test('APP commit followed by WS rollback leaves main_deleted and the durable write barrier', async () => {
    const fixture = await seed('ws-failure')
    const issueId = randomUUID()
    await app.query(`insert into issues(id,"userId","workspaceId","ownershipState",title,content,status,priority) values($1,$2,$3,'bound','Frozen task','{}'::jsonb,'todo','normal')`, [issueId, fixture.admin, fixture.workspaceId])
    await app.query(`insert into issue_documents("issueId","userId",state) values($1,$2,'doc')`, [issueId, fixture.admin])
    await app.query(`insert into issue_versions(id,"issueId","userId",revision,title,content,status,priority) values($1,$2,$3,1,'Frozen task','{}'::jsonb,'todo','normal')`, [randomUUID(), issueId, fixture.admin])
    await app.query('insert into issue_members("issueId","userId","memberId") values($1,$2,$3)', [issueId, fixture.admin, fixture.member])
    const suffix = randomUUID().replaceAll('-', ''), fn = `workspace_delete_fail_${suffix}`
    await ws.query(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'simulated_workspace_failure'; END $$`)
    await ws.query(`CREATE TRIGGER ${fn} BEFORE DELETE ON mikka_workspaces FOR EACH ROW EXECUTE FUNCTION ${fn}()`)
    try {
      await assert.rejects(general.deleteWorkspaceData(fixture.admin, fixture.workspaceId, fixture.name), (error: unknown) => String((error as { cause?: unknown }).cause).includes('simulated_workspace_failure'))
      const row = await job(fixture.workspaceId)
      assert.equal(row.stage, 'main_deleted')
      assert.deepEqual(row.deletedCounts, { bots: 1, threads: 0, tasks: 1 })
      assert.equal(await count(app, 'bots where id=$1', [fixture.botId]), 0, 'APP deletion really committed')
      assert.equal(await count(ws, 'mikka_workspaces where id=$1', [fixture.workspaceId]), 1, 'WS deletion rolled back')
      await assert.rejects(ws.query("insert into mikka_teams (id,\"workspaceId\",\"userId\",name,identifier) values ($1,$2,$3,'Late','LATE1')", [randomUUID(), fixture.workspaceId, fixture.admin]), /account_deletion_pending/)
      await assert.rejects(ws.query(`insert into workspace_projects (id,"userId","workspaceId",name,summary,description,status,priority,lead,team,"startDate","targetDate","issueIds",revision)
        values ($1,$2,$3,'Late project','','','planned','none','','','','','[]',1)`, [randomUUID(), fixture.admin, fixture.workspaceId]), /account_deletion_pending/,
        'the barrier covers workspace_projects even though its workspace key was added after the original guard migration')
      await assert.rejects(app.query('insert into bots (id,"ownerId","workspaceId",name) values ($1,$2,$3,$4)', [randomUUID(), fixture.admin, fixture.workspaceId, 'Late bot']), /account_deletion_pending/,
        'the split APP store rejects a new tenant row after the deletion barrier')
      await app.query('insert into bots (id,"ownerId","workspaceId",name) values ($1,$2,$3,$4)', [randomUUID(), fixture.admin, randomUUID(), 'Other workspace bot'])
      await assert.rejects(ws.query('UPDATE mikka_teams SET "workspaceId"=$1 WHERE id=$2', [randomUUID(), fixture.teamId]), /account_deletion_pending/,
        'a tenant UPDATE cannot move a frozen row out of the deletion scope')
      await assert.rejects(ws.query(`insert into mikka_team_members("teamId","userId",role) values($1,$2,'member')`, [fixture.teamId, fixture.member]), /account_deletion_pending/,
        'a keyless Team member cannot be appended below a frozen Team')
      await assert.rejects(ws.query('delete from mikka_team_members where "teamId"=$1 and "userId"=$2', [fixture.teamId, fixture.admin]), /account_deletion_pending/,
        'a keyless Team child cannot be deleted ahead of the journal consumer')
      await assert.rejects(ws.query('UPDATE workspace_projects SET "workspaceId"=NULL WHERE id=$1', [fixture.projectId]), /account_deletion_pending/,
        'a tenant UPDATE cannot move a frozen row into the NULL/quarantine escape hatch')
      await assert.rejects(ws.query('DELETE FROM mikka_teams WHERE id=$1', [fixture.teamId]), /account_deletion_pending/,
        'a rolled-back/direct writer cannot DELETE frozen rows without the journal consumer lock')
    } finally {
      await ws.query(`DROP TRIGGER IF EXISTS ${fn} ON mikka_workspaces`)
      await ws.query(`DROP FUNCTION IF EXISTS ${fn}()`)
    }
    const enabled = process.env.MIKKA_FLAG_OVERRIDES
    process.env.MIKKA_FLAG_OVERRIDES = JSON.stringify({ 'mikka-workspace-deletion-journal': false })
    try {
      const result = await general.resumeWorkspaceDeletion((await job(fixture.workspaceId)).id)
      assert.deepEqual(result.deleted, { bots: 1, threads: 0, tasks: 1, projects: 1, teams: 1, invitations: 0, members: 2 })
      assert.equal((await job(fixture.workspaceId)).stage, 'completed')
    } finally {
      process.env.MIKKA_FLAG_OVERRIDES = enabled
    }
  })

  await t.test('keyless child rows inherit the parent fence while the frozen scope is prepared', async () => {
    const fixture = await seed('keyless-fence')
    const issueId = randomUUID()
    await app.query(`insert into issues(id,"userId","workspaceId","ownershipState",title,content,status,priority) values($1,$2,$3,'bound','Frozen task','{}'::jsonb,'todo','normal')`, [issueId, fixture.admin, fixture.workspaceId])
    await app.query(`insert into issue_documents("issueId","userId",state) values($1,$2,'doc')`, [issueId, fixture.admin])
    await app.query(`insert into issue_versions(id,"issueId","userId",revision,title,content,status,priority) values($1,$2,$3,1,'Frozen task','{}'::jsonb,'todo','normal')`, [randomUUID(), issueId, fixture.admin])
    await app.query('insert into issue_members("issueId","userId","memberId") values($1,$2,$3)', [issueId, fixture.admin, fixture.member])
    const suffix = randomUUID().replaceAll('-', ''), fn = `workspace_delete_app_fail_${suffix}`
    await app.query(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'simulated_app_failure'; END $$`)
    await app.query(`CREATE TRIGGER ${fn} BEFORE DELETE ON bots FOR EACH ROW EXECUTE FUNCTION ${fn}()`)
    try {
      await assert.rejects(general.deleteWorkspaceData(fixture.admin, fixture.workspaceId, fixture.name), (error: unknown) => String((error as { cause?: unknown }).cause).includes('simulated_app_failure'))
      assert.equal((await job(fixture.workspaceId)).stage, 'prepared')
      await assert.rejects(app.query(`insert into issue_documents("issueId","userId",state) values($1,$2,'late')`, [issueId, fixture.admin]), /account_deletion_pending/,
        'a keyless task document cannot be appended below a frozen tenant task')
      await assert.rejects(app.query(`insert into issue_versions(id,"issueId","userId",revision,title,content,status,priority) values($1,$2,$3,2,'Late','{}'::jsonb,'todo','normal')`, [randomUUID(), issueId, fixture.admin]), /account_deletion_pending/,
        'a keyless task version cannot be appended below a frozen tenant task')
      await assert.rejects(app.query('insert into issue_members("issueId","userId","memberId") values($1,$2,$3)', [issueId, fixture.admin, fixture.admin]), /account_deletion_pending/,
        'a keyless task member cannot be appended below a frozen tenant task')
      await assert.rejects(app.query('delete from issue_members where "issueId"=$1', [issueId]), /account_deletion_pending/,
        'a keyless task child cannot be deleted ahead of the journal consumer')
    } finally {
      await app.query(`DROP TRIGGER IF EXISTS ${fn} ON bots`)
      await app.query(`DROP FUNCTION IF EXISTS ${fn}()`)
    }
    const result = await general.resumeWorkspaceDeletion((await job(fixture.workspaceId)).id)
    assert.equal(result.deleted.tasks, 1, 'the consumer can still delete keyless children through its internal lock exception')
    assert.equal((await job(fixture.workspaceId)).stage, 'completed')
    assert.equal(await count(app, 'issue_members where "issueId"=$1', [issueId]), 0)
  })


  await t.test('account deletion with the producer flag off retains its scoped cleanup authority', async () => {
    const previous = process.env.MIKKA_FLAG_OVERRIDES
    process.env.MIKKA_FLAG_OVERRIDES = JSON.stringify({ 'mikka-workspace-deletion-journal': false })
    try {
      const fixture = await seed('account-compatibility')
      await ws.query('DELETE FROM mikka_workspace_members WHERE "workspaceId"=$1 AND "userId"=$2', [fixture.workspaceId, fixture.member])
      const { changeResourceAccess } = await import('../lib/resource-access/store')
      const { rows: [policy] } = await app.query<{ revision: number }>(
        "SELECT revision::int FROM resource_access_policies WHERE kind='bot' AND id=$1", [fixture.botId])
      await changeResourceAccess({ id: fixture.admin }, { kind: 'bot', id: fixture.botId, workspaceId: fixture.workspaceId }, {
        visibility: 'private',
        expectedRevision: policy.revision,
        grants: [{ subjectId: fixture.admin, capabilities: ['canReadContent'] }],
        confirmExpansion: true,
      })
      assert.equal(await count(app, "resource_access_grants where \"resourceKind\"='bot' and \"resourceId\"=$1 and \"subjectId\"=$2",
        [fixture.botId, fixture.admin]), 1)

      const { requestAccountDeletion, resumeAccountDeletion } = await import('../lib/account/deletion-jobs')
      const options = { mainPool: app, workspacePool: ws, externalCleanup: async () => [] }
      const requested = await requestAccountDeletion(fixture.admin, `${fixture.admin}@example.invalid`, randomUUID(), options)
      assert.ok('id' in requested)
      if (shared) {
        await assert.rejects(app.query(
          "UPDATE resource_access_policies SET revision=revision WHERE kind='bot' AND id=$1", [fixture.botId]), /account_deletion_pending/)
      }
      const fail = `account_delete_fail_${randomUUID().replaceAll('-', '')}`
      await ws.query(`CREATE FUNCTION ${fail}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'simulated_account_workspace_failure'; END $$`)
      await ws.query(`CREATE TRIGGER ${fail} BEFORE DELETE ON mikka_workspaces FOR EACH ROW EXECUTE FUNCTION ${fail}()`)
      try {
        await assert.rejects(resumeAccountDeletion(requested.id, options), (error: unknown) => String((error as { cause?: unknown }).cause).includes('simulated_account_workspace_failure'))
        assert.equal((await app.query('SELECT stage FROM account_deletion_jobs WHERE id=$1', [requested.id])).rows[0].stage, 'main_deleted')
        assert.equal(await count(app, 'bots where id=$1', [fixture.botId]), 0, 'account APP deletion committed')
        assert.equal(await count(app, "resource_access_policies where kind='bot' and id=$1", [fixture.botId]), 0)
        assert.equal(await count(app, "resource_access_grants where \"resourceKind\"='bot' and \"resourceId\"=$1", [fixture.botId]), 0)
        assert.equal(await count(app, "resource_access_events where \"resourceKind\"='bot' and \"resourceId\"=$1 and action='grant_delete'", [fixture.botId]), 1)
        assert.equal(await count(ws, 'mikka_workspaces where id=$1', [fixture.workspaceId]), 1, 'account WS deletion rolled back')
        await assert.rejects(ws.query('DELETE FROM mikka_team_members WHERE "teamId"=$1', [fixture.teamId]), /account_deletion_pending/)
        const impostor = await ws.connect()
        try {
          await impostor.query('BEGIN')
          await impostor.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,0))', [`mikka-deletion-scope:${randomUUID()}`])
          await assert.rejects(impostor.query('DELETE FROM mikka_teams WHERE id=$1', [fixture.teamId]), /account_deletion_pending/, 'a different cleanup job grants no authority')
        } finally { await impostor.query('ROLLBACK'); impostor.release() }
      } finally {
        await ws.query(`DROP TRIGGER IF EXISTS ${fail} ON mikka_workspaces`)
        await ws.query(`DROP FUNCTION IF EXISTS ${fail}()`)
      }
      const result = await resumeAccountDeletion(requested.id, options)
      assert.equal(result.stage, 'completed')
      assert.equal(await count(app, 'bots where id=$1', [fixture.botId]), 0)
      assert.equal(await count(ws, 'mikka_workspaces where id=$1', [fixture.workspaceId]), 0)
      assert.equal(await count(ws, 'mikka_team_members where "teamId"=$1', [fixture.teamId]), 0)
      assert.equal(await count(app, '"user" where id=$1', [fixture.member]), 1, 'another account remains')
      assert.equal(await count(app, 'workspace_deletion_jobs where "workspaceId"=$1', [fixture.workspaceId]), 0)
    } finally { process.env.MIKKA_FLAG_OVERRIDES = previous }
  })

  await t.test('prepare drains an APP INSERT transaction before publishing its durable fence', async () => {
    const fixture = await seed('app-inflight')
    const writer = await app.connect()
    const botId = randomUUID()
    let deletion: Promise<Awaited<ReturnType<typeof general.deleteWorkspaceData>>> | undefined
    try {
      await writer.query('BEGIN')
      const pid = (await writer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
      await writer.query('INSERT INTO bots(id,"ownerId","workspaceId",name) VALUES($1,$2,$3,$4)', [botId, fixture.admin, fixture.workspaceId, 'In-flight bot'])
      let settled = false
      deletion = general.deleteWorkspaceData(fixture.admin, fixture.workspaceId, fixture.name)
      void deletion.then(() => { settled = true }, () => { settled = true })
      const deadline = Date.now() + 5_000
      for (;;) {
        const blockers = await app.query('SELECT 1 FROM pg_stat_activity WHERE $1=any(pg_blocking_pids(pid))', [pid])
        if (blockers.rows.length) break
        assert.equal(settled, false, 'deletion must wait for the already-inserted APP transaction')
        if (Date.now() > deadline) throw new Error('APP deletion never drained the in-flight writer')
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      await writer.query('COMMIT')
      const result = await deletion
      assert.equal(result.deleted.bots, 2, 'the committed in-flight row is included in the receipt')
      assert.equal(await count(app, 'bots where "workspaceId"=$1', [fixture.workspaceId]), 0)
      assert.equal(await count(ws, 'mikka_workspaces where id=$1', [fixture.workspaceId]), 0)
      assert.equal((await job(fixture.workspaceId)).stage, 'completed')
    } finally {
      await writer.query('ROLLBACK')
      writer.release()
      await deletion?.catch(() => undefined)
    }
  })
  await t.test('mixed legacy and journal producers serialize into one safe winner without an empty receipt', async () => {
    const fixture = await seed('mixed-producer')
    const enabled = process.env.MIKKA_FLAG_OVERRIDES
    process.env.MIKKA_FLAG_OVERRIDES = JSON.stringify({ 'mikka-workspace-deletion-journal': false })
    const blocker = await ws.connect()
    let journalId = ''
    try {
      // SHARE allows the legacy read path but makes its first destructive write
      // queue. The journal's stronger freeze lock queues behind it, so the test
      // exercises the real mixed-producer lock interleaving rather than a mock.
      await blocker.query('BEGIN')
      await blocker.query('LOCK TABLE workspace_projects IN SHARE MODE')
      const blockerPid = (await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
      const legacy = general.deleteWorkspaceData(fixture.admin, fixture.workspaceId, fixture.name).then(
        value => ({ value, error: null as unknown }),
        error => ({ value: null, error }),
      )
      const deadline = Date.now() + 5_000
      for (;;) {
        const waiting = await ws.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1 = any(pg_blocking_pids(pid))`, [blockerPid])
        if (waiting.rows[0].n >= 1) break
        if (Date.now() > deadline) throw new Error('legacy deletion did not reach the destructive workspace lock')
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      journalId = randomUUID()
      await app.query(`INSERT INTO workspace_deletion_jobs(id,"workspaceId","requestedBy","authorizationVersion","authorizedAt","nextAttemptAt")
        VALUES($1,$2,$3,1,now(),now())`, [journalId, fixture.workspaceId, fixture.admin])
      const journaled = general.resumeWorkspaceDeletion(journalId).then(
        value => ({ value, error: null as unknown }),
        error => ({ value: null, error }),
      )
      await new Promise(resolve => setTimeout(resolve, 50))
      await blocker.query('COMMIT')
      const [legacyOutcome, journaledOutcome] = await Promise.all([legacy, journaled])
      const row = (await app.query('SELECT stage,"deletedCounts" FROM workspace_deletion_jobs WHERE id=$1', [journalId])).rows[0]
      assert.equal(await count(ws, 'mikka_workspaces where id=$1', [fixture.workspaceId]), 0, 'exactly one producer may delete the workspace')
      if (legacyOutcome.value) {
        assert.equal(row.stage, 'cancelled', 'if legacy wins, the stale journal cancels instead of completing an empty scope')
      } else {
        assert.match(String((legacyOutcome.error as { cause?: unknown })?.cause ?? legacyOutcome.error), /account_deletion_pending|workspaceAccessDenied/)
        assert.equal(row.stage, 'completed', 'if the journal wins, the fence rejects the legacy writer and the journal completes')
        assert.equal(journaledOutcome.value?.deleted.projects, 1)
      }
    } finally {
      try { await blocker.query('ROLLBACK') } catch {}
      blocker.release()
      process.env.MIKKA_FLAG_OVERRIDES = enabled
    }
  })

  await t.test('a committed Team racing the freeze is included in the frozen scope instead of surviving as an orphan', async () => {
    const fixture = await seed('freeze-race')
    const writer = await ws.connect()
    const racingTeamId = randomUUID()
    await writer.query('BEGIN')
    await writer.query('insert into mikka_teams (id,"workspaceId","userId",name,identifier) values ($1,$2,$3,$4,$5)',
      [racingTeamId, fixture.workspaceId, fixture.admin, 'Racing team', `R${randomUUID().replaceAll('-', '').slice(0, 5).toUpperCase()}`])
    const deletion = general.deleteWorkspaceData(fixture.admin, fixture.workspaceId, fixture.name)
    const deadline = Date.now() + 5_000
    for (;;) {
      const waiting = await ws.query(`SELECT 1 FROM pg_locks l JOIN pg_class c ON c.oid=l.relation
        WHERE c.relname='mikka_teams' AND l.mode='ShareRowExclusiveLock' AND NOT l.granted LIMIT 1`)
      if (waiting.rows.length) break
      if (Date.now() > deadline) throw new Error('deletion did not wait for the racing Team writer')
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    await writer.query('COMMIT')
    writer.release()
    const result = await deletion
    assert.equal(result.deleted.teams, 2, 'the freeze retook the committed scope after waiting for the writer')
    assert.equal(await count(ws, 'mikka_teams where "workspaceId"=$1', [fixture.workspaceId]), 0)
    const row = await job(fixture.workspaceId)
    assert.deepEqual((row.teamIds as string[]).sort(), [fixture.teamId, racingTeamId].sort())
  })

  await t.test('the real deletion action keeps authorization and activates the journaled service path', async () => {
    const fixture = await seed('action-entry')
    const [{ createRequestScope, runRequestScope }, { actAs }, actions] = await Promise.all([
      import('../apps/api/src/context'), import('../lib/acting-user'), import('../app/actions/workspace-settings'),
    ])
    const perform = (userId: string) => runRequestScope(createRequestScope(new Request('http://127.0.0.1/mikka/zh-CN/settings/workspace')),
      () => actAs(userId, () => actions.deleteWorkspace(fixture.workspaceId, fixture.name)))
    const refused = await perform(fixture.member)
    assert.equal(refused.error, 'workspaceAccessDenied')
    assert.equal(await count(app, 'workspace_deletion_jobs where "workspaceId"=$1', [fixture.workspaceId]), 0, 'a refused action creates no deletion authority')
    const result = await perform(fixture.admin)
    assert.equal(result.error, undefined)
    assert.deepEqual(result.deleted, { bots: 1, threads: 0, tasks: 0, projects: 1, teams: 1, invitations: 0, members: 2 })
    assert.equal((await job(fixture.workspaceId)).stage, 'completed')
  })

  await t.test('the real account-deletion and reconcile cron handlers recover due journals', async () => {
    process.env.CRON_SECRET = 'workspace-deletion-route-test-secret'
    const stuck = async (label: string) => {
      const fixture = await seed(label)
      const suffix = randomUUID().replaceAll('-', ''), fn = `workspace_delete_route_fail_${suffix}`
      await ws.query(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'simulated_workspace_failure'; END $$`)
      await ws.query(`CREATE TRIGGER ${fn} BEFORE DELETE ON mikka_workspaces FOR EACH ROW EXECUTE FUNCTION ${fn}()`)
      try {
        await assert.rejects(general.deleteWorkspaceData(fixture.admin, fixture.workspaceId, fixture.name), (error: unknown) => String((error as { cause?: unknown }).cause).includes('simulated_workspace_failure'))
      } finally {
        await ws.query(`DROP TRIGGER IF EXISTS ${fn} ON mikka_workspaces`)
        await ws.query(`DROP FUNCTION IF EXISTS ${fn}()`)
      }
      assert.equal((await job(fixture.workspaceId)).stage, 'main_deleted')
      return fixture
    }
    const cronRequest = (path: string, authorized = true) => new Request(`http://127.0.0.1${path}`, authorized ? { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } } : {})
    const accountRoute = await import('../app/api/cron/account-deletions/route')
    const accountFixture = await stuck('account-cron')
    assert.equal((await accountRoute.GET(cronRequest('/mikka/api/cron/account-deletions', false))).status, 401)
    const accountResponse = await accountRoute.GET(cronRequest('/mikka/api/cron/account-deletions'))
    assert.equal(accountResponse.status, 200)
    const accountBody = await accountResponse.json()
    assert.ok(accountBody.workspace.completed >= 1, 'the existing account-deletion cron entry completed due workspace journal work')
    assert.equal((await job(accountFixture.workspaceId)).stage, 'completed')

    const reconcileRoute = await import('../app/api/cron/reconcile/route')
    const reconcileFixture = await stuck('reconcile-cron')
    assert.equal((await reconcileRoute.GET(cronRequest('/mikka/api/cron/reconcile', false))).status, 401)
    const reconcileResponse = await reconcileRoute.GET(cronRequest('/mikka/api/cron/reconcile'))
    assert.equal(reconcileResponse.status, 200)
    const reconcileBody = await reconcileResponse.json()
    assert.equal(reconcileBody.deletions, true, 'the reconcile probe saw the due journal')
    assert.ok(reconcileBody.deletionCounts.workspace.completed >= 1, 'the reconcile route completed due workspace journal work')
    assert.equal((await job(reconcileFixture.workspaceId)).stage, 'completed')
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

  await t.test('ACL backfill skips a frozen Project and still registers an active Workspace', async () => {
    const frozen = await seed('backfill-frozen')
    const active = await seed('backfill-active')
    const fn = `workspace_backfill_fail_${randomUUID().replaceAll('-', '')}`
    await ws.query(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'simulated_workspace_failure'; END $$`)
    await ws.query(`CREATE TRIGGER ${fn} BEFORE DELETE ON mikka_workspaces FOR EACH ROW EXECUTE FUNCTION ${fn}()`)
    try {
      await assert.rejects(general.deleteWorkspaceData(frozen.admin, frozen.workspaceId, frozen.name),
        (error: unknown) => String((error as { cause?: unknown }).cause).includes('simulated_workspace_failure'))
    } finally {
      await ws.query(`DROP TRIGGER IF EXISTS ${fn} ON mikka_workspaces`)
      await ws.query(`DROP FUNCTION IF EXISTS ${fn}()`)
    }
    const before = await job(frozen.workspaceId)
    assert.equal(before.stage, 'main_deleted')
    const barrier = (await ws.query('SELECT * FROM account_deletion_workspace_guards WHERE "workspaceId"=$1', [frozen.workspaceId])).rows[0]
    const project = (await ws.query('SELECT * FROM workspace_projects WHERE id=$1', [frozen.projectId])).rows[0]
    const { backfillProjectResourceAccess } = await import('../scripts/resource-acl-backfill.mjs')
    await backfillProjectResourceAccess(app, ws)
    assert.equal(await count(app, 'resource_access_policies where kind=$1 and id=$2', ['project', frozen.projectId]), 0)
    assert.equal(await count(app, 'resource_access_policies where kind=$1 and id=$2 and "workspaceId"=$3', ['project', active.projectId, active.workspaceId]), 1)
    assert.deepEqual(await job(frozen.workspaceId), before, 'backfill must not consume the journal')
    assert.deepEqual((await ws.query('SELECT * FROM account_deletion_workspace_guards WHERE "workspaceId"=$1', [frozen.workspaceId])).rows[0], barrier)
    assert.deepEqual((await ws.query('SELECT * FROM workspace_projects WHERE id=$1', [frozen.projectId])).rows[0], project)
    await assert.rejects(ws.query('UPDATE workspace_projects SET "workspaceId"=NULL WHERE id=$1', [frozen.projectId]), /account_deletion_pending/)
    const resumed = await general.resumeWorkspaceDeletion(before.id)
    assert.equal(resumed.deleted.projects, 1)
    assert.equal((await job(frozen.workspaceId)).stage, 'completed')
  })
})

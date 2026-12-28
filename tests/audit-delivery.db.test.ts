import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import test, { mock } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { context, propagation, SpanStatusCode, trace } from '@opentelemetry/api'
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace-base'
import { InMemoryLogRecordExporter } from '@opentelemetry/sdk-logs'
import { Pool } from 'pg'
import { SQL, is, sql } from 'drizzle-orm'
import { PgDialect, PgTable, getTableConfig } from 'drizzle-orm/pg-core'
import * as workspaceSchema from '../lib/db/workspace-schema'
import * as teamSchema from '../lib/db/team-schema'
import * as projectSchema from '../lib/db/project-schema'
import { createTestDatabase, dropTestDatabase, endPoolsAndWait } from './support/drop-test-database'
import { createTracerProvider, SafeExporter } from '../lib/tracing/node'
import { createLogProvider } from '../lib/tracing/logs'

const mainURL = process.env.E2E_DATABASE_URL
function isolated(value: string) {
  const target = new URL(value)
  if (!['postgres:', 'postgresql:'].includes(target.protocol) || target.hostname !== '127.0.0.1' || !target.pathname.endsWith('_e2e') || target.search || target.hash) throw new Error('Audit delivery requires isolated loopback *_e2e targets')
  return target
}
if (mainURL && (process.env.MIKKA_DATABASE_URL !== mainURL || process.env.DATABASE_URL !== mainURL)) throw new Error('Audit delivery starts from the matching isolated E2E target')
if (mainURL) isolated(mainURL)
if (!mainURL && process.env.REQUIRE_DB === '1') throw new Error('Required audit delivery database cannot skip')
const exec = promisify(execFile)

async function blockedClient(database: Pool, blocker: number) {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    const row = (await database.query<{ pid: number }>('SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)) AND datname=current_database()', [blocker])).rows[0]
    if (row) return row.pid
    await delay(10)
  }
  throw new Error('Expected PostgreSQL lock wait did not occur')
}

// Mirrors the existing E2E setup's real Drizzle table definitions; no customer data or external services.
async function prepareWorkspace(database: Pool) {
  for (const name of [
    '0006_workspace_tables.sql', '0014_workspace_teams.sql', '20261029213938_workspace_admin_identity.sql',
    '20261101020200_personal_workspace_kind.sql', '20261120201500_workspace_task_prefix.sql',
    '20261126000109_workspace_two_factor_requirement.sql',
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
  // Member writes use the actual Team grant/seat guard in this separate WS DB.
  if (!(await database.query("SELECT to_regclass('mikka_workspace_entitlements') relation")).rows[0].relation) await database.query(await readFile(new URL('../drizzle/20261109035010_team_entitlements.sql', import.meta.url), 'utf8'))
  // Canonical access reads the real Organization link table even for unattached Workspaces.
  if (!(await database.query("SELECT to_regclass('mikka_organization_workspaces') relation")).rows[0].relation) await database.query(await readFile(new URL('../drizzle/20261109035020_organization_governance.sql', import.meta.url), 'utf8'))
  if (!(await database.query("SELECT 1 FROM information_schema.columns WHERE table_name='mikka_governance_member_outbox' AND column_name='seatSyncedAt'")).rows.length) await database.query(await readFile(new URL('../drizzle/20261206210000_member_outbox_seat_sync_recovery.sql', import.meta.url), 'utf8'))
  if (!(await database.query("SELECT to_regclass('mikka_organization_billing_accounts') relation")).rows[0].relation) await database.query(await readFile(new URL('../drizzle/20261110150009_billing_entitlements.sql', import.meta.url), 'utf8'))
}

test('workspace mutations retain and idempotently deliver audit intent across two logical PostgreSQL stores', { skip: !mainURL }, async t => {
  const main = new Pool({ connectionString: mainURL, max: 4 })
  const previousWorkspace = process.env.DATABASE_URL
  const allocated = !process.env.AUDIT_WORKSPACE_DATABASE_URL
  const target = new URL(mainURL!), databaseName = `audit_delivery_${randomUUID().replaceAll('-', '')}_e2e`
  if (allocated) { await createTestDatabase(main, databaseName); target.pathname = `/${databaseName}` }
  const workspaceURL = process.env.AUDIT_WORKSPACE_DATABASE_URL ?? target.href
  isolated(workspaceURL)
  assert.notEqual(new URL(workspaceURL).pathname, new URL(mainURL!).pathname)
  process.env.DATABASE_URL = workspaceURL
  const workspace = new Pool({ connectionString: workspaceURL, max: 4 }), targets = { main, workspace }
  const spans = new InMemorySpanExporter(), records = new InMemoryLogRecordExporter()
  const logs = createLogProvider({ endpoint: 'https://unused.test/i/v1/traces', token: 'unused', environment: 'dev', exporter: records })
  const provider = createTracerProvider({ exporter: new SafeExporter(spans), sampleRate: 1, environment: 'dev', logger: logs.getLogger('audit-test'), serverless: false })
  provider.register()
  const actor = { id: `audit-owner-${randomUUID()}`, name: 'Audit Owner', email: 'owner@example.invalid' }
  let user = actor
  const translate = Object.assign((key: string) => key, { has: () => true })
  mock.module('@/lib/issue-access', { namedExports: { requireUser: async () => user } })
  mock.module('@/lib/server-runtime/headers', { namedExports: { headers: async () => new Headers(), cookies: async () => ({ set() {}, delete() {} }) } })
  mock.module('@/lib/intl/i18n-server', { namedExports: { getTranslations: async () => translate, getLocale: async () => 'en' } })
  await prepareWorkspace(workspace)
  const [{ deliverWorkspaceAudits, enqueueWorkspaceAudit }, actions, general, { workspaceDb, workspacePool }, { pool }] = await Promise.all([
    import('../lib/audit/delivery'), import('../app/actions/workspace'), import('../lib/workspace-admin/general'), import('../lib/workspace-db'), import('../lib/db'),
  ])
  t.after(async () => {
    await provider.shutdown(); await logs.shutdown()
    trace.disable(); context.disable(); propagation.disable()
    process.env.DATABASE_URL = previousWorkspace
    await endPoolsAndWait(workspace, workspacePool, pool)
    if (allocated) await dropTestDatabase(main, databaseName)
    await main.end()
  })
  const seed = async () => {
    const id = randomUUID(), peer = `audit-peer-${randomUUID()}`, slug = `audit-${id.slice(0, 8)}`
    await workspace.query('INSERT INTO mikka_workspaces(id,"userId",name,slug) VALUES($1,$2,\'Audit Workspace\',$3)', [id, actor.id, slug])
    await workspace.query('INSERT INTO mikka_workspace_members("workspaceId","userId",name,email,role) VALUES($1,$2,\'Audit Owner\',\'owner@example.invalid\',\'admin\'),($1,$3,\'Audit Peer\',\'peer@example.invalid\',\'member\')', [id, actor.id, peer])
    return { id, peer, slug }
  }
  const pending = (id: string) => workspace.query('SELECT * FROM workspace_audit_outbox WHERE "workspaceId"=$1 AND "deliveredAt" IS NULL ORDER BY "createdAt",id', [id]).then(result => result.rows)
  const restart = async () => {
    const child = await exec(process.execPath, ['--import', './tests/support/server-only.mjs', '--import', 'tsx', 'tests/fixtures/audit-delivery-process.mts'], { cwd: process.cwd(), env: { ...process.env, MIKKA_DATABASE_URL: mainURL!, DATABASE_URL: workspaceURL }, timeout: 30_000 })
    // Database diagnostics can share this stdout. Only the fixture's own line is its result.
    const results = child.stdout.split('\n').flatMap(line => {
      try {
        const value: unknown = JSON.parse(line)
        return value && typeof value === 'object' && 'delivered' in value && 'failed' in value ? [value as { delivered: number; failed: number }] : []
      } catch { return [] }
    })
    assert.equal(results.length, 1, child.stdout)
    return results[0]
  }
  await t.test('main failure cannot lose a committed role change; a real new process delivers its original ID once', async () => {
    const ws = await seed(), constraint = `audit_delivery_fail_${randomUUID().replaceAll('-', '')}`
    assert.notEqual((await main.query('SELECT current_database() name')).rows[0].name, (await workspace.query('SELECT current_database() name')).rows[0].name)
    await main.query(`ALTER TABLE workspace_audit_events ADD CONSTRAINT ${constraint} CHECK("workspaceId"<>'${ws.id}'::uuid) NOT VALID`)
    let receiptId: string
    try {
      assert.equal((await actions.updateWorkspaceMember({ workspaceId: ws.id, userId: ws.peer, role: 'admin', status: 'active' })).ok, true)
      assert.equal((await workspace.query('SELECT role FROM mikka_workspace_members WHERE "workspaceId"=$1 AND "userId"=$2', [ws.id, ws.peer])).rows[0].role, 'admin')
      const receipts = await pending(ws.id); assert.equal(receipts.length, 1); receiptId = receipts[0].id
      assert.deepEqual(receipts[0].payload.metadata, { oldRole: 'member', newRole: 'admin' })
      const result = await provider.getTracer('audit-test').startActiveSpan('cron:reconcile', async span => {
        try { return await deliverWorkspaceAudits(targets) } finally { span.end() }
      })
      assert.deepEqual(result, { delivered: 0, failed: 1 })
      await provider.forceFlush(); await logs.forceFlush()
      // The committed role change also schedules an `after:live-notify` background job with its
      // own root span, which can finish before or after this one. Judge the delivery job's span.
      const jobs = spans.getFinishedSpans().filter(span => span.name === 'cron:reconcile')
      assert.equal(jobs.length, 1); const [failure] = jobs
      const [record] = records.getFinishedLogRecords().filter(log => log.spanContext?.spanId === failure.spanContext().spanId)
      assert.ok(record, 'the failed job emits its correlated stage log')
      assert.equal(failure.status.code, SpanStatusCode.ERROR, 'a retained receipt failure must remain visible on its job')
      for (const attributes of [failure.attributes, record.attributes]) {
        assert.equal(attributes['error.type'], 'DrizzleQueryError')
        assert.equal(attributes['mikka.audit.delivery_failed'], true)
        assert.equal(attributes['mikka.audit.error_code'], '23514', 'the real PostgreSQL CHECK violation survives the Drizzle cause')
        assert.equal(attributes['mikka.audit.constraint'], constraint)
      }
      assert.equal(record.body, 'mikka.stage.failed')
      assert.equal(record.spanContext?.traceId, failure.spanContext().traceId)
      assert.equal(record.spanContext?.spanId, failure.spanContext().spanId)
      const exported = JSON.stringify({ span: failure.attributes, events: failure.events, log: record.attributes })
      for (const privateValue of [ws.id, actor.id, ws.peer, receiptId, 'owner@example.invalid', 'oldRole', 'member.role_changed', 'insert into']) {
        assert.equal(exported.includes(privateValue), false, 'audit payload, SQL and tenant identity must not enter failure diagnostics')
      }
      assert.equal((await main.query('SELECT count(*)::int n FROM workspace_audit_events WHERE id=$1', [receiptId])).rows[0].n, 0)
      assert.equal((await pending(ws.id)).length, 1)
    } finally { await main.query(`ALTER TABLE workspace_audit_events DROP CONSTRAINT ${constraint}`) }
    assert.equal((await restart()).failed, 0)
    const delivered = (await main.query('SELECT * FROM workspace_audit_events WHERE id=$1', [receiptId!])).rows
    assert.equal(delivered.length, 1); assert.equal(delivered[0].actorId, actor.id); assert.equal(delivered[0].targetId, ws.peer)
    const receipt = (await workspace.query('SELECT payload,"deliveredAt" FROM workspace_audit_outbox WHERE id=$1', [receiptId!])).rows[0]
    assert.equal(receipt.payload, null); assert.ok(receipt.deliveredAt)
    await restart()
    assert.equal((await main.query('SELECT count(*)::int n FROM workspace_audit_events WHERE id=$1', [receiptId!])).rows[0].n, 1)
  })
  await t.test('failure to persist audit intent rolls workspace changes back; invalid metadata never enters the queue', async () => {
    const ws = await seed(), name = `audit_enqueue_fail_${randomUUID().replaceAll('-', '')}`
    await workspace.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."workspaceId"='${ws.id}'::uuid THEN RAISE EXCEPTION 'fixture_audit_enqueue_failed'; END IF; RETURN NEW; END $$`)
    await workspace.query(`CREATE TRIGGER ${name} BEFORE INSERT ON workspace_audit_outbox FOR EACH ROW EXECUTE FUNCTION ${name}()`)
    try {
      assert.equal((await actions.updateWorkspaceMember({ workspaceId: ws.id, userId: ws.peer, role: 'admin', status: 'active' })).ok, false)
      assert.equal((await workspace.query('SELECT role FROM mikka_workspace_members WHERE "workspaceId"=$1 AND "userId"=$2', [ws.id, ws.peer])).rows[0].role, 'member')
      assert.equal((await actions.createWorkspaceInvitation({ workspaceId: ws.id, emails: ['new@example.invalid', 'second@example.invalid'], role: 'member' })).ok, false)
      assert.equal((await workspace.query('SELECT count(*)::int n FROM mikka_workspace_invitations WHERE "workspaceId"=$1', [ws.id])).rows[0].n, 0)
    } finally { await workspace.query(`DROP TRIGGER ${name} ON workspace_audit_outbox`); await workspace.query(`DROP FUNCTION ${name}()`) }
    await assert.rejects(workspaceDb.transaction(tx => enqueueWorkspaceAudit(tx, { workspaceId: ws.id, actor: { type: 'system' }, action: 'secret.created', metadata: { value: 'must-not-persist' } })))
    assert.equal((await pending(ws.id)).length, 0)
  })
  await t.test('a committed main insert followed by lost source acknowledgment replays without duplicate or overwritten events', async () => {
    const ws = await seed(), request = { ip: '2001:0db8:0:0:0:0:0:1', geoCity: 'Fixture', geoCountry: 'ZZ', geoRegion: 'Fixture' }
    await general.updateWorkspaceGeneral(actor.id, ws.id, { slug: `changed-${ws.id.slice(0, 8)}` }, request)
    const [receipt] = await pending(ws.id), name = `audit_ack_fail_${randomUUID().replaceAll('-', '')}`
    await workspace.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id='${receipt.id}'::uuid AND NEW."deliveredAt" IS NOT NULL THEN RAISE EXCEPTION 'fixture_ack_failed'; END IF; RETURN NEW; END $$`)
    await workspace.query(`CREATE TRIGGER ${name} BEFORE UPDATE ON workspace_audit_outbox FOR EACH ROW EXECUTE FUNCTION ${name}()`)
    try {
      await assert.rejects(deliverWorkspaceAudits(targets), /fixture_ack_failed/)
      assert.equal((await main.query('SELECT count(*)::int n FROM workspace_audit_events WHERE id=$1', [receipt.id])).rows[0].n, 1)
      assert.equal((await pending(ws.id)).length, 1)
    } finally { await workspace.query(`DROP TRIGGER ${name} ON workspace_audit_outbox`); await workspace.query(`DROP FUNCTION ${name}()`) }
    assert.equal((await restart()).failed, 0)
    assert.equal((await main.query('SELECT count(*)::int n FROM workspace_audit_events WHERE id=$1', [receipt.id])).rows[0].n, 1)
    assert.equal((await main.query('SELECT host(ip) ip FROM workspace_audit_events WHERE id=$1', [receipt.id])).rows[0].ip, '2001:db8::1')
  })
  await t.test('readback mismatch is not acknowledged or overwritten, and authorization still fences other tenants', async () => {
    const ws = await seed()
    await general.updateWorkspaceGeneral(actor.id, ws.id, { slug: `mismatch-${ws.id.slice(0, 8)}` })
    const [receipt] = await pending(ws.id)
    await main.query('INSERT INTO workspace_audit_events(id,"workspaceId","actorType","actorName",action,category,metadata,"createdAt") VALUES($1,$2,\'system\',\'Mikka\',\'token.revoked\',\'security\',\'{}\',$3)', [receipt.id, ws.id, receipt.createdAt])
    assert.equal((await deliverWorkspaceAudits(targets)).failed, 1)
    assert.equal((await pending(ws.id)).length, 1)
    assert.equal((await main.query('SELECT action FROM workspace_audit_events WHERE id=$1', [receipt.id])).rows[0].action, 'token.revoked')
    await main.query('DELETE FROM workspace_audit_events WHERE id=$1', [receipt.id]); await restart()
    user = { ...actor, id: ws.peer }
    try { assert.equal((await actions.updateWorkspaceMember({ workspaceId: ws.id, userId: actor.id, role: 'member', status: 'active' })).ok, false) }
    finally { user = actor }
    assert.equal((await pending(ws.id)).length, 0)
  })
  await t.test('invitation batches skip suspended members and renew each link in place with its own audit receipt', async () => {
    const ws = await seed(), emails = ['a@example.invalid', 'b@example.invalid']
    const invite = (emails: string[], role: string) => actions.createWorkspaceInvitation({ workspaceId: ws.id, emails, role })
    const stored = async () => (await workspace.query('SELECT * FROM mikka_workspace_invitations WHERE "workspaceId"=$1 ORDER BY email', [ws.id])).rows
    await workspace.query(`UPDATE mikka_workspace_members SET email='IRIS@Example.Invalid',status='suspended' WHERE "workspaceId"=$1 AND "userId"=$2`, [ws.id, ws.peer])
    const skipped = await invite([' iRis@Example.Invalid ', actor.email], 'member')
    assert.deepEqual(skipped, { ok: true, data: [], outcomes: ['iris@example.invalid', actor.email].map(email => ({ email, created: false, reason: 'alreadyMember' })) })
    assert.deepEqual(await pending(ws.id), [])
    assert.ok((await invite(emails, 'member')).ok)
    const before = await stored()
    await workspace.query(`UPDATE mikka_workspace_invitations SET "userId"=$2,status='revoked',"createdAt"='2000-01-01',"expiresAt"='2000-01-08' WHERE id=$1`, [before[0].id, ws.peer])
    const started = Date.now()
    const renewed = await invite([' A@Example.Invalid ', emails[1], emails[0]], 'admin')
    assert.ok(renewed.ok)
    assert.deepEqual(renewed.data.map(link => link.email), emails)
    const after = await stored(), receipts = await pending(ws.id)
    assert.equal(receipts.length, 4)
    for (const [index, { email, path }] of renewed.data.entries()) {
      const token = path.split('/').at(-1)!
      assert.partialDeepStrictEqual(after[index], { id: before[index].id, email, userId: actor.id, role: 'admin', status: 'pending', tokenHash: createHash('sha256').update(token).digest('hex') })
      assert.notEqual(after[index].tokenHash, before[index].tokenHash)
      assert.ok(after[index].createdAt.getTime() >= started)
      assert.equal(after[index].expiresAt - after[index].createdAt, 7 * 86_400_000)
      assert.equal(JSON.stringify(receipts).includes(token), false)
      assert.ok(receipts.some(({ payload }) => payload.targetLabel === email && payload.metadata.role === 'admin' && payload.actorId === actor.id))
    }
  })
  await t.test('accepted and revoked invitations commit exact lifecycle events without bearer tokens or duplicate membership events', async () => {
    const ws = await seed(), joiner = { id: `audit-joiner-${randomUUID()}`, name: 'New Member', email: 'joiner@example.invalid' }
    const created = await actions.createWorkspaceInvitation({ workspaceId: ws.id, emails: [joiner.email], role: 'member' })
    assert.equal(created.ok, true)
    if (!created.ok) throw new Error('Invitation unexpectedly failed')
    const token = created.data[0].path.split('/').at(-1)!
    user = joiner
    try {
      assert.equal((await actions.acceptWorkspaceInvitation(token)).ok, true)
      assert.equal((await actions.acceptWorkspaceInvitation(token)).ok, false, 'a consumed invitation cannot create another event')
    } finally { user = actor }
    assert.equal((await workspace.query('SELECT status FROM mikka_workspace_members WHERE "workspaceId"=$1 AND "userId"=$2', [ws.id, joiner.id])).rows[0].status, 'active')
    let receipts = await pending(ws.id)
    assert.deepEqual(receipts.map(row => row.payload.action).sort(), ['member.invited', 'member.joined'])
    const joined = receipts.find(row => row.payload.action === 'member.joined')!
    assert.equal(joined.payload.actorId, joiner.id); assert.equal(joined.payload.targetId, joiner.id)
    assert.equal(JSON.stringify(receipts).includes(token), false)

    await actions.createWorkspaceInvitation({ workspaceId: ws.id, emails: ['revoke@example.invalid'], role: 'member' })
    const invitationId = (await workspace.query('SELECT id FROM mikka_workspace_invitations WHERE "workspaceId"=$1 AND email=$2', [ws.id, 'revoke@example.invalid'])).rows[0].id
    user = { ...actor, id: ws.peer }
    try { assert.equal((await actions.revokeWorkspaceInvitation(ws.id, invitationId)).ok, false) }
    finally { user = actor }
    await actions.revokeWorkspaceInvitation(ws.id, invitationId); await actions.revokeWorkspaceInvitation(ws.id, invitationId)
    receipts = await pending(ws.id)
    const revoked = receipts.filter(row => row.payload.action === 'member.invitation_revoked')
    assert.equal(revoked.length, 1); assert.equal(revoked[0].payload.actorId, actor.id); assert.equal(revoked[0].payload.targetId, invitationId)
    assert.equal((await restart()).failed, 0)
    const sink = (await main.query('SELECT action,"actorId","targetId" FROM workspace_audit_events WHERE "workspaceId"=$1 ORDER BY action', [ws.id])).rows
    assert.equal(sink.length, 4)
    assert.equal(sink.find(row => row.action === 'member.joined')?.actorId, joiner.id)
    assert.equal(sink.find(row => row.action === 'member.invitation_revoked')?.targetId, invitationId)
  })
  await t.test('an unavailable invitation audit outbox rolls back both revoke and newly accepted membership', async () => {
    const ws = await seed(), joiner = { id: `audit-blocked-joiner-${randomUUID()}`, name: 'New Member', email: 'blocked-joiner@example.invalid' }
    const created = await actions.createWorkspaceInvitation({ workspaceId: ws.id, emails: [joiner.email], role: 'member' })
    assert.equal(created.ok, true)
    if (!created.ok) throw new Error('Invitation unexpectedly failed')
    const token = created.data[0].path.split('/').at(-1)!
    const invitationId = (await workspace.query('SELECT id FROM mikka_workspace_invitations WHERE "workspaceId"=$1', [ws.id])).rows[0].id
    const name = `audit_invitation_fail_${randomUUID().replaceAll('-', '')}`
    await workspace.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."workspaceId"='${ws.id}'::uuid THEN RAISE EXCEPTION 'fixture_audit_enqueue_failed'; END IF; RETURN NEW; END $$`)
    await workspace.query(`CREATE TRIGGER ${name} BEFORE INSERT ON workspace_audit_outbox FOR EACH ROW EXECUTE FUNCTION ${name}()`)
    try {
      assert.equal((await actions.revokeWorkspaceInvitation(ws.id, invitationId)).ok, false)
      user = joiner
      try { assert.equal((await actions.acceptWorkspaceInvitation(token)).ok, false) }
      finally { user = actor }
      assert.equal((await workspace.query('SELECT status FROM mikka_workspace_invitations WHERE id=$1', [invitationId])).rows[0].status, 'pending')
      assert.equal((await workspace.query('SELECT count(*)::int n FROM mikka_workspace_members WHERE "workspaceId"=$1 AND "userId"=$2', [ws.id, joiner.id])).rows[0].n, 0)
      assert.deepEqual((await pending(ws.id)).map(row => row.payload.action), ['member.invited'])
    } finally { await workspace.query(`DROP TRIGGER ${name} ON workspace_audit_outbox`); await workspace.query(`DROP FUNCTION ${name}()`) }
  })
  await t.test('invitation, promotion, ownership and suspension snapshots are atomic and exclude invitation bearer material', async () => {
    const ws = await seed()
    const invitation = await actions.createWorkspaceInvitation({ workspaceId: ws.id, emails: ['invited@example.invalid'], role: 'member' })
    assert.equal(invitation.ok, true)
    if (!invitation.ok) throw new Error('Invitation unexpectedly failed')
    const token = invitation.data[0].path.split('/').at(-1)!
    assert.equal(JSON.stringify((await pending(ws.id)).map(row => row.payload)).includes(token), false)
    await general.transferWorkspaceOwnership(actor.id, ws.id, ws.peer)
    const result = await actions.updateWorkspaceMember({ workspaceId: ws.id, userId: ws.peer, role: 'admin', status: 'suspended' })
    assert.equal(result.ok, true)
    const snapshots = (await pending(ws.id)).map(row => row.payload)
    assert.deepEqual(snapshots.map(event => event.action).sort(), ['member.invited', 'member.suspended', 'member.role_changed', 'workspace.ownership_transferred'].sort())
    assert.partialDeepStrictEqual(snapshots.find(event => event.action === 'member.suspended'), { actorId: actor.id, targetId: ws.peer, targetLabel: 'Audit Peer' })
    await workspace.query('DELETE FROM mikka_workspace_members WHERE "workspaceId"=$1', [ws.id]); await workspace.query('DELETE FROM mikka_workspaces WHERE id=$1', [ws.id])
    assert.equal((await restart()).failed, 0)
    assert.equal((await main.query('SELECT count(*)::int n FROM workspace_audit_events WHERE "workspaceId"=$1', [ws.id])).rows[0].n, 4, 'subject removal cannot cascade away undelivered audit intent')
  })
  await t.test('a committed main deletion cannot expire policy while the workspace transaction rolled back and can create more audit', async () => {
    const { applyAuditRetention } = await import('../lib/audit/retention')
    const ws = await seed(), day = 86_400_000, deletedAt = new Date(Date.now() - 100 * day)
    await main.query('INSERT INTO workspace_audit_retention("workspaceId","retentionDays","legalHold","configuredBy") VALUES($1,200,false,\'fixture-admin\')', [ws.id])
    await main.query('INSERT INTO workspace_deletions(id,"deletedAt") VALUES($1,$2)', [ws.id, deletedAt])
    // The actual deletion order commits APP first. A failed WS transaction can
    // leave its workspace and membership present after that independent commit.
    const client = await workspace.connect()
    try {
      await client.query('BEGIN')
      await client.query('DELETE FROM mikka_workspace_members WHERE "workspaceId"=$1', [ws.id])
      await client.query('DELETE FROM mikka_workspaces WHERE id=$1', [ws.id])
      await client.query('ROLLBACK')
    } finally { client.release() }
    assert.equal((await pending(ws.id)).length, 0)
    const at = (days: number) => new Date(deletedAt.getTime() + days * day)
    assert.deepEqual(await applyAuditRetention(ws.id, at(100), targets), { deleted: 0, skipped: 'workspace_present' })
    assert.equal((await main.query('SELECT count(*)::int n FROM workspace_audit_retention WHERE "workspaceId"=$1', [ws.id])).rows[0].n, 1)
    assert.equal((await main.query('SELECT count(*)::int n FROM workspace_deletions WHERE id=$1', [ws.id])).rows[0].n, 1)
    const id = await workspaceDb.transaction(tx => enqueueWorkspaceAudit(tx, { workspaceId: ws.id, actor: { type: 'system' }, action: 'auth.sign_in_failed', metadata: { method: 'password', reason: 'invalid' } }))
    await workspace.query('DELETE FROM mikka_workspace_members WHERE "workspaceId"=$1', [ws.id])
    await workspace.query('DELETE FROM mikka_workspaces WHERE id=$1', [ws.id])
    assert.deepEqual(await applyAuditRetention(ws.id, at(100), targets), { deleted: 0, skipped: 'pending_delivery' })
    assert.equal((await restart()).failed, 0)
    assert.equal((await main.query('SELECT count(*)::int n FROM workspace_audit_events WHERE id=$1', [id])).rows[0].n, 1)
    assert.deepEqual(await applyAuditRetention(ws.id, at(301), targets), { deleted: 1, skipped: null })
  })
  await t.test('pending cross-store audit intent retains the deleted workspace policy until delivery and normal expiry', async () => {
    const { applyAuditRetention } = await import('../lib/audit/retention')
    const ws = await seed(), day = 86_400_000, deletedAt = new Date(Date.now() - 100 * day)
    const id = await workspaceDb.transaction(tx => enqueueWorkspaceAudit(tx, { workspaceId: ws.id, actor: { type: 'system' }, action: 'auth.sign_in_failed', target: { type: 'user', id: actor.id }, metadata: { method: 'password', reason: 'invalid' } }))
    await workspace.query('UPDATE workspace_audit_outbox SET "createdAt"=$2 WHERE id=$1', [id, new Date(deletedAt.getTime() - 10 * day)])
    await main.query('INSERT INTO workspace_audit_retention("workspaceId","retentionDays","legalHold","configuredBy") VALUES($1,200,false,\'fixture-admin\')', [ws.id])
    await main.query('INSERT INTO workspace_deletions(id,"deletedAt") VALUES($1,$2)', [ws.id, deletedAt])
    // The workspace itself is gone; its committed outbox has no cascading FK.
    await workspace.query('DELETE FROM mikka_workspace_members WHERE "workspaceId"=$1', [ws.id])
    await workspace.query('DELETE FROM mikka_workspaces WHERE id=$1', [ws.id])
    const at = (days: number) => new Date(deletedAt.getTime() + days * day)
    assert.deepEqual(await applyAuditRetention(ws.id, at(100), targets), { deleted: 0, skipped: 'pending_delivery' })
    assert.equal((await main.query('SELECT count(*)::int n FROM workspace_audit_retention WHERE "workspaceId"=$1', [ws.id])).rows[0].n, 1)
    assert.equal((await main.query('SELECT count(*)::int n FROM workspace_deletions WHERE id=$1', [ws.id])).rows[0].n, 1)
    assert.equal((await restart()).failed, 0)
    assert.equal((await pending(ws.id)).length, 0)
    assert.deepEqual(await applyAuditRetention(ws.id, at(100), targets), { deleted: 0, skipped: null }, 'the longer explicit retention still applies after delayed delivery')
    assert.equal((await main.query('SELECT count(*)::int n FROM workspace_audit_events WHERE id=$1', [id])).rows[0].n, 1)
    assert.deepEqual(await applyAuditRetention(ws.id, at(201), targets), { deleted: 1, skipped: null })
    assert.equal((await main.query('SELECT count(*)::int n FROM workspace_deletions WHERE id=$1', [ws.id])).rows[0].n, 0)
    assert.equal((await main.query('SELECT count(*)::int n FROM workspace_audit_retention WHERE "workspaceId"=$1', [ws.id])).rows[0].n, 0)
  })
  await t.test('retention waits through the real main commit and workspace acknowledgment boundary', async () => {
    const { applyAuditRetention } = await import('../lib/audit/retention')
    const ws = await seed(), deletedAt = new Date(Date.now() - 100 * 86_400_000)
    const id = await workspaceDb.transaction(tx => enqueueWorkspaceAudit(tx, { workspaceId: ws.id, actor: { type: 'system' }, action: 'auth.sign_in_failed', metadata: { method: 'password', reason: 'invalid' } }))
    await main.query('INSERT INTO workspace_deletions(id,"deletedAt") VALUES($1,$2)', [ws.id, deletedAt])
    await workspace.query('DELETE FROM mikka_workspace_members WHERE "workspaceId"=$1', [ws.id])
    await workspace.query('DELETE FROM mikka_workspaces WHERE id=$1', [ws.id])
    const name = `audit_ack_gate_${randomUUID().replaceAll('-', '')}`, holder = await workspace.connect()
    const holderPid = (await holder.query<{ pid: number }>('SELECT pg_backend_pid() pid')).rows[0].pid
    await holder.query('BEGIN')
    await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [name])
    await workspace.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id='${id}'::uuid AND NEW."deliveredAt" IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('${name}',0)); END IF; RETURN NEW; END $$`)
    await workspace.query(`CREATE TRIGGER ${name} BEFORE UPDATE ON workspace_audit_outbox FOR EACH ROW EXECUTE FUNCTION ${name}()`)
    let delivery: ReturnType<typeof deliverWorkspaceAudits> | undefined, retention: ReturnType<typeof applyAuditRetention> | undefined
    try {
      delivery = deliverWorkspaceAudits(targets, 1)
      const deliveryPid = await blockedClient(workspace, holderPid)
      assert.equal((await main.query('SELECT count(*)::int n FROM workspace_audit_events WHERE id=$1', [id])).rows[0].n, 1, 'the target commit is visible before source acknowledgment')
      retention = applyAuditRetention(ws.id, new Date(), targets)
      await blockedClient(workspace, deliveryPid)
      assert.equal((await pending(ws.id)).length, 1)
      await holder.query('ROLLBACK')
      assert.deepEqual(await delivery, { delivered: 1, failed: 0 })
      assert.deepEqual(await retention, { deleted: 1, skipped: null })
      assert.equal((await pending(ws.id)).length, 0)
      assert.equal((await main.query('SELECT count(*)::int n FROM workspace_deletions WHERE id=$1', [ws.id])).rows[0].n, 0)
    } finally {
      await holder.query('ROLLBACK'); holder.release()
      await Promise.allSettled([delivery, retention])
      await workspace.query(`DROP TRIGGER ${name} ON workspace_audit_outbox`)
      await workspace.query(`DROP FUNCTION ${name}()`)
    }
  })

})

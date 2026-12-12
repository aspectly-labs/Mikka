import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { Pool } from 'pg'
import { isE2eTarget } from '../tests/helpers/e2e-target.mjs'
import { reconcileDue } from './reconcile-due'
import { runRecoveryDueSweeps } from './run-recovery-due'
import { nextScheduleDue } from './schedules/store'
import { cleanupWorkspaceEphemera } from './coding-workspace/retention'
import { COORDINATOR_WAKE_SCOPES_SQL, MAX_WAKE_ATTEMPTS } from './coordinator/wake-recovery'

// #1371: the one safety-net check. It is true for a job only when that job has
// work already due that its own wake or timer did not pick up, and false on an
// idle database. Tables are copied into a private schema so the answer is this test's.
const target = process.env.E2E_DATABASE_URL
const valid = isE2eTarget(target) && target === process.env.MIKKA_DATABASE_URL && target === process.env.DATABASE_URL
if (process.env.REQUIRE_DB === '1' && !valid) throw new Error('Reconcile tests require matching isolated loopback _e2e URLs')

const TABLES = ['coordinator_events', 'coordinator_sessions', 'user_schedules', 'schedule_occurrences', 'inbox_snoozes', 'inbox_conversation_snoozes', 'agent_runs', 'devices', 'cloud_machines', 'e2b_compute_leases', 'hosted_usage',
  'thread_machines', 'coding_review_sessions', 'issues', 'sandbox_kill_retries', 'group_turns', 'group_task_bindings', 'factory_tasks', 'factory_attempts', 'factory_events',
  'factory_deliverable_acceptances', 'factory_candidates', 'factory_merges', 'account_deletion_jobs', 'account_deletion_guards', 'account_storage_retirements', 'chat_attachments', 'chat_attachment_retirements', 'task_attachments', 'workspace_storage_uploads',
  'workspace_audit_retention', 'workspace_audit_events', 'workspace_deletions', 'workspace_audit_outbox', 'mobile_push_receipts', 'coding_workspace_requests', 'coding_workspace_mentions', 'pending_actions', 'agent_kit_executions', 'thread_queued_messages',
  'billing_entitlement_outbox', 'thread_pull_merge_intents', 'computer_run_bindings']

test('the safety-net check names exactly the jobs with work already due', { skip: !valid }, async t => {
  const schema = `reconcile_due_${randomUUID().replaceAll('-', '')}`
  const admin = new Pool({ connectionString: target, max: 1 })
  await admin.query(`CREATE SCHEMA ${schema}`)
  for (const table of TABLES) await admin.query(`CREATE TABLE ${schema}.${table} (LIKE public.${table} INCLUDING DEFAULTS)`)
  // LIKE copies the origin column's NOT NULL, but not its generating trigger.
  // Reuse the installed production function instead of hard-coding a seed key.
  const originTrigger = (await admin.query<{ definition: string }>(`SELECT pg_get_triggerdef(oid) AS definition
    FROM pg_trigger WHERE tgrelid='public.user_schedules'::regclass AND tgname='schedule_request_origin'`)).rows[0]
  if (originTrigger) await admin.query(originTrigger.definition.replace('ON public.user_schedules ', `ON ${schema}.user_schedules `))
  for (const signature of ['mikka_storage_attachment_backfill(integer)', 'mikka_storage_next_due()']) {
    const { rows: [functionRow] } = await admin.query<{ definition: string }>(
      'SELECT pg_get_functiondef($1::regprocedure) AS definition', [signature],
    )
    await admin.query(functionRow.definition.replace('FUNCTION public.', `FUNCTION ${schema}.`))
  }
  const pool = new Pool({ connectionString: target, options: `-c search_path=${schema}`, max: 2 })
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end() })
  const due = (factoryLifecycle = true) => reconcileDue(pool, { factoryLifecycle, workspace: pool })
  const none = { wakes: false, schedules: false, recovery: false, deletions: false, artifactRetirements: false, audit: false, pushReceipts: false, workspaceEphemera: false, writeReceipts: false, billingEntitlements: false, pullMerges: false }
  const clear = async () => { for (const table of TABLES) await pool.query(`DELETE FROM ${table}`) }
  const event = (values: string) => pool.query(`INSERT INTO coordinator_events (id,"userId","botId",kind,"dedupeKey",payload,"nextWakeAt","wakeLeaseUntil",tier,"deliveredAt") VALUES ($1,'owner',$2,'user_message',$3,'{}',${values})`, [randomUUID(), randomUUID(), randomUUID()])

  await t.test('idle: nothing is due, so the sweep does nothing else', async () => {
    assert.deepEqual(await due(), none)
  })

  await t.test('only an overdue armed merge wakes reconciliation', async () => {
    await pool.query(`INSERT INTO thread_pull_merge_intents (id,"ownerId","workspaceId","runId",repo,number,"headSha")
      VALUES ($1,'owner',$2,$3,'example/app',7,$4)`, [randomUUID(), randomUUID(), randomUUID(), 'a'.repeat(40)])
    assert.deepEqual(await due(), none)
    await pool.query(`UPDATE thread_pull_merge_intents SET "updatedAt"=now()-interval '16 minutes'`)
    assert.deepEqual(await due(), { ...none, pullMerges: true })
    await pool.query(`UPDATE thread_pull_merge_intents SET state='cancelled'`)
    assert.deepEqual(await due(), none)
    await clear()
  })

  await t.test('a lost standalone reply wake alone makes recovery due after park', async () => {
    const id = randomUUID()
    const workspaceId = randomUUID()
    await pool.query(`INSERT INTO agent_runs (id,"userId","agentId","workspaceId",thread_id,kind,status,outcome)
      VALUES ($1,'owner',$2,$3,$4,'implement','succeeded','resolved')`, [id, randomUUID(), workspaceId, randomUUID()])
    await pool.query(`INSERT INTO thread_machines ("runId","ownerId","workspaceId",state,"sandboxId","snapshotId","operationId",lifecycle,"lifecycleAt")
      VALUES ($1,'owner',$2,'paused','retained','snapshot',$3,
        '{"observedStatus":"succeeded","observedStop":false,"observedClosed":false}',now()+interval '7 days')`, [id, workspaceId, randomUUID()])
    assert.deepEqual(await due(), none)
    await pool.query(`INSERT INTO thread_queued_messages (id,"requestId","requestedRunId","userId","workspaceId","rootRunId","runId",text)
      VALUES ($1,$2,$3,'owner',$4,$3,$3,'Follow up')`, [randomUUID(), randomUUID(), id, workspaceId])
    assert.deepEqual(await due(), { ...none, recovery: true })
    assert.deepEqual((await runRecoveryDueSweeps(pool, { factoryLifecycle: false })).due, new Set(['standaloneReplies']))
    await pool.query(`UPDATE thread_queued_messages SET status='sent' WHERE "rootRunId"=$1`, [id])
    assert.deepEqual(await due(), none)
    await clear()
  })

  await t.test('expired upload receipts wake account cleanup if its timer was lost', async () => {
    await pool.query(`INSERT INTO workspace_storage_uploads (id,"workspaceId","sizeBytes","createdAt")
      VALUES(1,$1,16,now()-interval '25 hours')`, [randomUUID()])
    assert.deepEqual(await due(), { ...none, deletions: true })
    await clear()
  })

  await t.test('a billing entitlement is due until the APP receipt is acknowledged', async t => {
    const eventId = randomUUID()
    await pool.query(`INSERT INTO billing_entitlement_outbox ("eventId","workspaceId","subscriptionId",plan,revision,"billingModel")
      VALUES ($1,$2,'sub_fixture','pro',1,'resource_v1')`, [eventId, randomUUID()])
    t.after(async () => { await pool.query('DELETE FROM billing_entitlement_outbox WHERE "eventId"=$1', [eventId]) })
    assert.deepEqual(await due(), { ...none, billingEntitlements: true })
    await pool.query('UPDATE billing_entitlement_outbox SET "deliveredAt"=now() WHERE "eventId"=$1', [eventId])
    assert.deepEqual(await due(), none)
  })
  await t.test('artifact retirement only selects a due typed key for a writable account', async () => {
    await pool.query(`INSERT INTO account_storage_retirements ("userId","storageKey","artifactRetryAt") VALUES
      ('owner','legacy',NULL),('owner','future',now()+interval '1 hour'),('guarded','current',now()-interval '1 minute')`)
    await pool.query(`INSERT INTO account_deletion_guards ("subjectId","jobId","requestedAt") VALUES ('guarded',$1,now())`, [randomUUID()])
    assert.deepEqual(await due(), none)
    await pool.query(`INSERT INTO account_storage_retirements ("userId","storageKey","artifactRetryAt")
      VALUES ('owner','due',now()-interval '1 minute')`)
    assert.deepEqual(await due(), { ...none, artifactRetirements: true })
    await clear()
  })

  await t.test('a pending wake whose start was lost is due; one leased, delivered, background or in the future is not', async () => {
    await event(`now()+interval '1 minute',NULL,NULL,NULL`)
    await event(`now()-interval '1 minute',now()+interval '1 minute',NULL,NULL`)
    await event(`now()-interval '1 minute',NULL,NULL,now()`)
    await event(`now()-interval '1 minute',NULL,'background',NULL`)
    assert.deepEqual(await due(), none)
    await event(`now()-interval '1 minute',now()-interval '1 second',NULL,NULL`)
    assert.deepEqual(await due(), { ...none, wakes: true })
    await clear()
  })

  await t.test('the wake sweep visits only chats with a due wake, never an inbox whose wakes ran out', async () => {
    // An exhausted runtime event stays undelivered and untriaged for good. Before, the sweep re-checked
    // every such chat on each run once any other wake was due (32 chats, 500+ statements in production).
    const scopes = async () => (await pool.query<{ botId: string }>(COORDINATOR_WAKE_SCOPES_SQL)).rows.map(row => row.botId).sort()
    const [exhausted, dueBot] = [randomUUID(), randomUUID()]
    const runtimeEvent = (botId: string, attempts: number) => pool.query(`INSERT INTO coordinator_events (id,"userId","botId",kind,"dedupeKey",payload,"nextWakeAt","wakeAttempts")
      VALUES ($1,'owner',$2,'run_question',$3,'{}',now()-interval '1 day',$4)`, [randomUUID(), botId, randomUUID(), attempts])
    await runtimeEvent(exhausted, MAX_WAKE_ATTEMPTS)
    assert.deepEqual(await due(), none)
    assert.deepEqual(await scopes(), [])
    await runtimeEvent(dueBot, 0)
    assert.deepEqual(await due(), { ...none, wakes: true })
    assert.deepEqual(await scopes(), [dueBot])
    await clear()
  })

  await t.test('a turn holding a chat lease is checked for an interrupted run', async () => {
    await pool.query(`INSERT INTO coordinator_sessions ("userId","botId","leaseHolder","leaseUntil") VALUES ('owner',$1,'wrun_fixture',now()+interval '5 minutes')`, [randomUUID()])
    assert.deepEqual(await due(), { ...none, wakes: true })
    await clear()
  })

  await t.test('schedule work is due at or after its time, not before', async () => {
    const insert = (at: string) => pool.query(`INSERT INTO user_schedules (id,owner_id,source_event_id,request_id,definition,request_definition,status,next_at) VALUES ($1,'owner',$2,$3,'{}','{}','active',${at})`, [randomUUID(), randomUUID(), randomUUID()])
    await insert(`now()+interval '10 minutes'`)
    assert.deepEqual(await due(), none)
    await insert(`now()-interval '1 second'`)
    assert.deepEqual(await due(), { ...none, schedules: true })
    await clear()
  })

  await t.test('a conversation snooze alone sets the timer deadline and becomes due for recovery', async () => {
    const id = randomUUID()
    const inserted = await pool.query<{ until: Date }>(`INSERT INTO inbox_conversation_snoozes ("workspaceId","userId","itemType","itemId","snoozedUntil")
      VALUES ($1,'owner','conversation',$2,date_trunc('milliseconds',now()) + interval '10 minutes') RETURNING "snoozedUntil" AS until`, [randomUUID(), id])
    const future = await nextScheduleDue(pool)
    const before = await due()
    await pool.query(`UPDATE inbox_conversation_snoozes SET "snoozedUntil" = now() - interval '1 second' WHERE "itemId"=$1`, [id])
    const expired = await due()
    await clear()
    assert.deepEqual([future, before.schedules, expired.schedules], [inserted.rows[0].until.getTime(), false, true])
  })

  await t.test('an Inbox snooze alone wakes schedules reconciliation only once it is due', async () => {
    const itemId = randomUUID()
    await pool.query(`INSERT INTO inbox_snoozes ("workspaceId", "userId", "itemType", "itemId", "snoozedUntil")
      VALUES ($1, 'owner', 'task', $2, now() + interval '10 minutes')`, [randomUUID(), itemId])
    assert.deepEqual(await due(), none)
    await pool.query(`UPDATE inbox_snoozes SET "snoozedUntil" = now() - interval '1 second' WHERE "itemId" = $1`, [itemId])
    assert.deepEqual(await due(), { ...none, schedules: true })
    await pool.query('DELETE FROM inbox_snoozes WHERE "itemId" = $1', [itemId])
    assert.deepEqual(await due(), none)
  })

  await t.test('a lost review close wakes only recovery even with Factory disabled', async () => {
    const id = randomUUID()
    const withoutFactory = () => reconcileDue(pool, { factoryLifecycle: false, workspace: pool })
    await pool.query(`INSERT INTO coding_review_sessions
      (id,kind,"taskId","runId","ownerId","workspaceId","deviceId","repoId","deviceTokenId","bindingId","sandboxId",
       "machineEpoch","machineOperationId","credentialKind","credentialId","expiresAt")
      VALUES ($1,'terminal',$1,$1,'owner',$1,$1,$1,$1,$2,'fixture',0,$1,'session','credential',now()+interval '4 minutes')`,
    [id, 'a'.repeat(64)])
    assert.deepEqual(await withoutFactory(), none)
    await pool.query(`UPDATE coding_review_sessions SET "revokedAt"=now(),reason='run_control',"retryAt"=now() WHERE id=$1`, [id])
    assert.deepEqual(await withoutFactory(), { ...none, recovery: true })
    await clear()
    assert.deepEqual(await withoutFactory(), none)
  })

  await t.test('run recovery is due for an expired lease, not for a live one', async () => {
    const run = (lease: string) => pool.query(`INSERT INTO agent_runs (id,"userId","agentId",kind,status,"leaseExpiresAt") VALUES ($1,'owner',$2,'local','running',${lease})`, [randomUUID(), randomUUID()])
    await run(`now()+interval '5 minutes'`)
    assert.deepEqual(await due(), none)
    await run(`now()-interval '1 second'`)
    assert.deepEqual(await due(), { ...none, recovery: true })
    await clear()
  })
  await t.test('a revoked review lease with a near close retry needs recovery even with Factory off', async () => {
    const id = randomUUID()
    await pool.query(`INSERT INTO coding_review_sessions
      (id,kind,"taskId","runId","ownerId","workspaceId","deviceId","repoId","deviceTokenId","bindingId","sandboxId",
       "machineEpoch","machineOperationId","credentialKind","credentialId","expiresAt")
      VALUES ($1,'terminal',$1,$1,'owner',$1,$1,$1,$1,$2,'fixture',0,$1,'session','credential',now()+interval '5 minutes')`,
    [id, 'a'.repeat(64)])
    assert.deepEqual(await due(false), none)
    await pool.query(`UPDATE coding_review_sessions SET "revokedAt"=now(),reason='run_control',"retryAt"=now()+interval '30 seconds' WHERE id=$1`, [id])
    assert.deepEqual(await due(false), { ...none, recovery: true })
    await pool.query('DELETE FROM coding_review_sessions WHERE id=$1', [id])
    assert.deepEqual(await due(false), none)
  })
  await t.test('an account deletion is due once requested; a retired object at its notBefore', async () => {
    await pool.query(`INSERT INTO chat_attachment_retirements ("storageKey","userId","notBefore") VALUES ('key','owner',now()+interval '5 minutes')`)
    assert.deepEqual(await due(), none)
    await pool.query(`INSERT INTO account_deletion_jobs (id,"subjectUserId","subjectEmailHash",stage) VALUES ($1,'subject',$2,'requested')`, [randomUUID(), 'a'.repeat(64)])
    assert.deepEqual(await due(), { ...none, deletions: true })
    await clear()
  })
  await t.test('audit work is due for an expired event or an undelivered receipt (checked on the workspace database)', async () => {
    const ws = randomUUID()
    await pool.query(`INSERT INTO workspace_audit_retention ("workspaceId","retentionDays","legalHold","configuredBy") VALUES ($1,30,false,'admin')`, [ws])
    await pool.query(`INSERT INTO workspace_audit_events (id,"workspaceId","actorType","actorName",action,category,"createdAt") VALUES ($1,$2,'system','System','audit.test','audit',now()-interval '10 days')`, [randomUUID(), ws])
    assert.deepEqual(await due(), none)
    await pool.query(`UPDATE workspace_audit_events SET "createdAt"=now()-interval '40 days'`)
    assert.deepEqual(await due(), { ...none, audit: true })
    await clear()
    await pool.query(`INSERT INTO workspace_audit_outbox (id,"workspaceId") VALUES ($1,$2)`, [randomUUID(), randomUUID()])
    assert.deepEqual(await due(), { ...none, audit: true })
    assert.deepEqual(await reconcileDue(pool, { factoryLifecycle: true }), none, 'without the workspace database the outbox is not read')
    await clear()
  })
  await t.test('a push receipt is due after its lost wake, excluding a live lease or future check', async () => {
    await pool.query("INSERT INTO mobile_push_receipts(id,user_id,provider,secret,next_check_at) VALUES($1,'owner','cloud','{}',now()+interval '15 minutes')", [randomUUID()])
    assert.deepEqual(await due(), none)
    await pool.query("UPDATE mobile_push_receipts SET next_check_at=now()-interval '1 second',lease_until=now()+interval '2 minutes'")
    assert.deepEqual(await due(), none)
    await pool.query("UPDATE mobile_push_receipts SET lease_until=now()-interval '1 second'")
    assert.deepEqual(await due(), { ...none, pushReceipts: true })
    await clear()
  })
  await t.test('workspace crash residues expire through the existing sweep without deleting live references', async () => {
    const expired = randomUUID(), live = randomUUID()
    for (const [id, ttl] of [[expired, '-1 second'], [live, '5 minutes']]) {
      await pool.query(`INSERT INTO coding_workspace_mentions(id,"ownerId","workspaceId","runId","repoId","bindingId",files,"expiresAt")
        VALUES($1,'owner',$2,$3,$4,'binding','[{}]',now()+$5::interval)`, [id, randomUUID(), randomUUID(), randomUUID(), ttl])
      await pool.query(`INSERT INTO coding_workspace_requests(id,"ownerId","workspaceId","runId","repoId","deviceId","tokenId",identity,request,"expiresAt")
        VALUES($1,'owner',$2,$3,$4,$5,$6,'{}','{}',now()+$7::interval)`, [id, randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), ttl])
    }
    assert.deepEqual(await due(), { ...none, workspaceEphemera: true })
    assert.deepEqual(await cleanupWorkspaceEphemera(pool), { requests: 1, mentions: 1 })
    for (const table of ['coding_workspace_requests', 'coding_workspace_mentions'])
      assert.deepEqual((await pool.query(`SELECT id FROM ${table}`)).rows, [{ id: live }])
    assert.deepEqual(await due(), none)
    await clear()
  })
  await t.test('write receipts: a pending proposal, or a run-bound receipt still running after its run ended, is due', async () => {
    const receipt = (status: string, binding: unknown = null, age = '0 seconds') => pool.query(`INSERT INTO pending_actions (id,"userId",action,input,status,"operationBinding","createdAt") VALUES ($1,'owner','append_notion_paragraph','{}',$2,$3,now()-$4::interval)`, [randomUUID(), status, binding, age])
    const execution = async (status: string) => {
      const id = randomUUID()
      await pool.query(`INSERT INTO agent_kit_executions (id,owner_id,bot_key,execution_key,version_id,snapshot,status) VALUES ($1,'owner','coordinator',$2,$3,'{}',$4)`, [id, randomUUID(), randomUUID(), status])
      return id
    }
    // Settled receipts, an unbound running write (no run to wait for) and a receipt of a running run are not due.
    await receipt('done'); await receipt('declined'); await receipt('running')
    await receipt('running', { run: { runId: await execution('running') } })
    assert.deepEqual(await due(), none)
    // Older than the 7-day readback window: left as it stands.
    await receipt('running', { run: { runId: await execution('failed') } }, '8 days')
    assert.deepEqual(await due(), none)
    await receipt('running', { run: { runId: await execution('completed') } })
    assert.deepEqual(await due(), { ...none, writeReceipts: true })
    await clear()
    await receipt('pending')
    assert.deepEqual(await due(), { ...none, writeReceipts: true })
    await clear()
    assert.deepEqual(await due(), none)
  })
})

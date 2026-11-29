import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { Pool } from 'pg'
import { dbUrl, seedAgent, seedRun, seedUser, seedWorkspace } from '../../tests/support/workspace-admin-db'
import { cancelAccountDeletion, exportAccountDeletionManifest, readAccountDeletion, requestAccountDeletion, resumeAccountDeletion } from './deletion-jobs'
import { dueTimerTransport } from '../due-timer'
import { wakeTransport } from '../workflow-wake'
import { driveStorageKey } from '../drive/blobs'

// Only disposable, matching loopback targets pass the shared fixture's guard.
test('durable deletion stages preserve data until authorization/cleanup and resume after real DB/object failures', { skip: !dbUrl }, async t => {
  const main = new Pool({ connectionString: dbUrl, max: 5 }), workspace = new Pool({ connectionString: dbUrl, max: 5 })
  const options = { mainPool: main, workspacePool: workspace, externalCleanup: async () => [] as string[] }
  t.after(async () => { await Promise.all([main.end(), workspace.end()]) })
  const tracked = new Set<string>()
  const fact = (userId: string) => main.query(`INSERT INTO user_facts(id,"userId",kind,subject,"subjectKey",confidence,"firstSeenAt","lastSeenAt") VALUES($1,$2,'interest','test',$3,0.5,now(),now())`, [randomUUID(), userId, randomUUID()])
  const request = async (userId: string) => {
    const requested = await requestAccountDeletion(userId, `${userId}@example.invalid`, randomUUID(), options)
    assert.equal(requested.ok, true)
    if (!requested.ok) throw new Error('unexpected refusal')
    tracked.add(requested.id)
    return requested.id
  }
  await t.test('blocker identifiers persist privately and clear when external cleanup recovers', async () => {
    const subject = await seedUser(main, 'delete-diagnostics'), id = await request(subject)
    const failed = await resumeAccountDeletion(id, { ...options, externalCleanup: async () => { throw Object.assign(new Error('private token and provider body'), { code: '55000' }) } })
    assert.deepEqual(failed.blockerErrors, { external_cleanup_failed: 'Error:55000' })
    assert.ok(!('blockerErrors' in await readAccountDeletion(subject, id, options)))
    const sanitized = await resumeAccountDeletion(id, { ...options, externalCleanup: async () => { throw Object.assign(new Error('private body'), { name: 'private name', code: 'private/code' }) } })
    assert.deepEqual(sanitized.blockerErrors, { external_cleanup_failed: 'Error' })
    const completed = await resumeAccountDeletion(id, options)
    assert.equal(completed.stage, 'completed')
    assert.deepEqual(completed.blockerErrors, {})
  })
  await t.test('a requested deletion starts on the account-deletions due timer, not at the next sweep (#1371)', async () => {
    const started: string[] = []
    wakeTransport.resume = async () => { throw new Error('no timer holds the token') }
    dueTimerTransport.start = async kind => { started.push(kind) }
    try {
      const subject = await seedUser(main, 'delete-armed')
      const id = await request(subject)
      await new Promise(resolve => setTimeout(resolve, 50))
      assert.deepEqual(started, ['account-deletions'])
      assert.equal(await cancelAccountDeletion(subject, id, options), true)
    } finally { delete wakeTransport.resume; delete dueTimerTransport.start }
  })

  await t.test('sole admin refusal changes no account data; a requested deletion can be cancelled only by its owner', async () => {
    const owner = await seedUser(main, 'delete-admin'), peer = await seedUser(main, 'delete-peer')
    const ws = await seedWorkspace(workspace, owner, [{ userId: owner, role: 'admin' }, { userId: peer, role: 'member' }])
    assert.deepEqual(await requestAccountDeletion(owner, `${owner}@example.invalid`, randomUUID(), options), { ok: false, soleAdminOf: [ws.name] })
    await fact(owner)
    assert.equal((await main.query('SELECT count(*)::int n FROM account_deletion_guards WHERE "subjectId"=$1', [owner])).rows[0].n, 0)
    await workspace.query('UPDATE mikka_workspace_members SET role=\'admin\' WHERE "workspaceId"=$1 AND "userId"=$2', [ws.id, peer])
    const id = await request(owner)
    await assert.rejects(readAccountDeletion(peer, id, options), /accountDeletionUnavailable/)
    await assert.rejects(cancelAccountDeletion(peer, id, options), /accountDeletionUnavailable/)
    await assert.rejects(fact(owner), /account_deletion_pending/)
    assert.equal(await cancelAccountDeletion(owner, id, options), true)
    await fact(owner)
  })
  await t.test('owner-filtered external cleanup must acknowledge success before local secrets/mappings disappear', async () => {
    const user = await seedUser(main, 'delete-external'), id = await request(user)
    await assert.rejects(fact(user), /account_deletion_pending/)
    const blocked = await resumeAccountDeletion(id, { ...options, externalCleanup: async () => ({ blockedReasons: ['subscription_custody_cleanup_required'], warnings: ['composio_upstream_revocation_may_complete_asynchronously'] }) })
    assert.equal(blocked.stage, 'external_pending')
    assert.equal((await main.query('SELECT count(*)::int n FROM "user" WHERE id=$1', [user])).rows[0].n, 1)
    assert.equal(await cancelAccountDeletion(user, id, options), false)
    const completed = await resumeAccountDeletion(id, options)
    assert.equal(completed.stage, 'completed')
    assert.deepEqual(completed.warnings, ['composio_upstream_revocation_may_complete_asynchronously'], 'a later retry cannot lose a prior non-blocking external disclosure')
    assert.equal((await resumeAccountDeletion(id, options)).stage, 'completed')
    assert.equal((await main.query('SELECT count(*)::int n FROM account_deletion_guards WHERE "subjectId"=$1', [user])).rows[0].n, 1, 'restore suppression outlives the user row')
    await assert.rejects(fact(user), /account_deletion_pending/)
  })
  await t.test('deletion keeps unresolved seat requests for surviving billing accounts without their personal grouping key', async () => {
    const owner = await seedUser(main, 'delete-billing-owner'), subject = await seedUser(main, 'delete-billing-subject')
    const account = await seedWorkspace(workspace, owner, [{ userId: owner, role: 'admin' }, { userId: subject, role: 'member' }])
    const departed = await seedWorkspace(workspace, owner, [{ userId: owner, role: 'admin' }])
    const solo = await seedWorkspace(workspace, subject, [{ userId: subject, role: 'admin' }])
    // A frozen write keeps its original account even after its source's Org
    // designation or membership has changed. The source can itself be deleted.
    const pendingIds: string[] = []
    for (const source of [account, departed, solo]) {
      const id = randomUUID()
      pendingIds.push(id)
      const frozen = { id: randomUUID(), accountWorkspaceId: account.id, subscriptionId: 'sub_delete_pending',
        itemId: 'si_delete_pending', priceId: 'price_delete_pending', billingRevision: 2,
        previousSeats: 2, seats: 3, prorationBehavior: 'always_invoice', startedAt: Date.now() }
      await workspace.query(`INSERT INTO mikka_governance_member_outbox
        (id,"workspaceId","userId",operation,"billingAccountWorkspaceId","seatRequest","billingLastAttemptAt")
        VALUES($1,$2,$3,'restore',$4,$5,now())`, [id, source.id, subject, account.id, frozen])
    }
    const legacyId = randomUUID(), completedId = randomUUID(), canceledId = randomUUID()
    await workspace.query(`INSERT INTO mikka_governance_member_outbox(id,"workspaceId","userId",operation)
      VALUES($1,$2,$3,'suspend')`, [legacyId, departed.id, subject])
    await workspace.query(`INSERT INTO mikka_governance_member_outbox
      (id,"workspaceId","userId",operation,"billingAccountWorkspaceId","deliveredAt","billingDeliveredAt")
      VALUES($1,$2,$3,'suspend',$2,now(),now()),($4,$5,$3,'suspend',$5,NULL,NULL)`,
    [completedId, account.id, subject, canceledId, solo.id])
    const before = (await workspace.query(`SELECT id,"workspaceId","seatRequest","billingAccountWorkspaceId","createdAt","billingLastAttemptAt"
      FROM mikka_governance_member_outbox WHERE id=ANY($1::uuid[]) ORDER BY id`, [pendingIds])).rows
    assert.equal((await resumeAccountDeletion(await request(subject), options)).stage, 'completed')
    assert.equal((await main.query('SELECT 1 FROM "user" WHERE id=$1', [subject])).rowCount, 0)
    assert.equal((await workspace.query('SELECT 1 FROM mikka_workspaces WHERE id=$1', [solo.id])).rowCount, 0)
    assert.equal((await workspace.query('SELECT 1 FROM mikka_governance_member_outbox WHERE "userId"=$1', [subject])).rowCount, 0)
    const preserved = (await workspace.query(`SELECT id,"workspaceId","seatRequest","billingAccountWorkspaceId","createdAt","billingLastAttemptAt"
      FROM mikka_governance_member_outbox WHERE id=ANY($1::uuid[]) ORDER BY id`, [pendingIds])).rows
    assert.deepEqual(preserved, before, 'unresolved provider key, payload, ordering and account survive the owner sweep byte-for-byte')
    const anonymous = (await workspace.query(`SELECT "userId",operation,"deliveredAt","billingDeliveredAt","billingAccountWorkspaceId"
      FROM mikka_governance_member_outbox WHERE id=ANY($1::uuid[])`, [[...pendingIds, legacyId]])).rows
    assert.equal(anonymous.length, 4)
    for (const row of anonymous) {
      assert.match(row.userId, /^[a-f0-9-]{36}$/)
      assert.equal((await main.query('SELECT 1 FROM "user" WHERE id=$1', [row.userId])).rowCount, 0)
      assert.equal(row.operation, 'seat_sync')
      assert.ok(row.deliveredAt)
      assert.equal(row.billingDeliveredAt, null)
      assert.ok(row.billingAccountWorkspaceId)
    }
    assert.equal((await workspace.query('SELECT "billingAccountWorkspaceId" FROM mikka_governance_member_outbox WHERE id=$1', [legacyId])).rows[0].billingAccountWorkspaceId, departed.id)
    assert.equal((await workspace.query('SELECT 1 FROM mikka_governance_member_outbox WHERE id=ANY($1::uuid[])', [[completedId, canceledId]])).rowCount, 0)
  })
  await t.test('a failed object DELETE stays pending and is retried from the committed object list', async () => {
    const user = await seedUser(main, 'delete-object'), key = `${user}/orphaned-old-avatar.png`
    await main.query('INSERT INTO account_storage_retirements("userId","storageKey") VALUES($1,$2)', [user, key])
    const id = await request(user), seen: string[] = []
    const failed = await resumeAccountDeletion(id, { ...options, deleteObject: async name => { seen.push(name); throw new Error('unavailable') } })
    assert.equal(failed.stage, 'storage_pending'); assert.deepEqual(failed.pendingObjects, [key])
    assert.equal((await main.query('SELECT count(*)::int n FROM "user" WHERE id=$1', [user])).rows[0].n, 0)
    const complete = await resumeAccountDeletion(id, { ...options, deleteObject: async name => { seen.push(name) } })
    assert.equal(complete.stage, 'completed'); assert.deepEqual(complete.pendingObjects, [])
    assert.deepEqual(seen, [key, key])
  })
  await t.test('Drive retirement and retries are limited to the subject’s own objects', async () => {
    const subject = await seedUser(main, 'drive-retirement')
    const other = await seedUser(main, 'drive-retained')
    const digest = 'b'.repeat(64)
    const subjectKey = driveStorageKey(subject, digest)
    const otherKey = driveStorageKey(other, digest)
    await main.query('INSERT INTO drive_blobs("ownerId",sha256,"sizeBytes","storageKey") VALUES ($1,$3,1,$4),($2,$3,1,$5)',
      [subject, other, digest, subjectKey, otherKey])
    try {
      const id = await request(subject)
      const pending = await resumeAccountDeletion(id, { ...options, deleteObject: async () => { throw new Error('offline') } })
      assert.equal(pending.stage, 'storage_pending')
      assert.deepEqual(pending.pendingObjects, [subjectKey])
      // Simulate an existing durable job from an earlier deployment.
      await main.query('UPDATE account_deletion_jobs SET "pendingObjects"=$2 WHERE id=$1',
        [id, JSON.stringify([otherKey, subjectKey])])
      const removed: string[] = []
      const complete = await resumeAccountDeletion(id, { ...options, deleteObject: async key => { removed.push(key) } })
      assert.equal(complete.stage, 'completed')
      assert.deepEqual(complete.pendingObjects, [])
      assert.deepEqual(removed, [subjectKey])
      const remaining = await main.query('SELECT "ownerId" FROM drive_blobs WHERE sha256=$1 AND "ownerId" IN ($2,$3)',
        [digest, subject, other])
      assert.deepEqual(remaining.rows, [{ ownerId: other }])
    } finally {
      await main.query('DELETE FROM drive_blobs WHERE "ownerId" IN ($1,$2)', [subject, other])
    }
  })
  await t.test('outstanding capture upload grants delay final object deletion and staging keys are retained', async () => {
    const user = await seedUser(main, 'delete-upload'), agent = await seedAgent(main, user), run = await seedRun(main, { userId: user, agentId: agent })
    const capture = randomUUID(), expires = new Date(Date.now() + 60_000), verified = `${user}/verified.png`
    await main.query(`INSERT INTO run_captures(id,"userId","runId",kind,"contentType",source,status,title,"storageKey",size,sha256,"expiresAt") VALUES($1,$2,$3,'image','image/png','local','ready','Capture',$4,1,'abc',$5)`, [capture, user, run, verified, expires])
    const id = await request(user), removed: string[] = []
    const waiting = await resumeAccountDeletion(id, { ...options, deleteObject: async key => { removed.push(key) } })
    assert.equal(waiting.stage, 'storage_pending'); assert.deepEqual(waiting.blockedReasons, ['upload_grants_not_expired'])
    assert.equal(removed.length, 0)
    const staging = `capture-uploads/${user}/runs/${run}/captures/${capture}.png`
    assert.deepEqual([...waiting.pendingObjects].sort(), [verified, staging].sort())
    assert.equal((await resumeAccountDeletion(id, { ...options, now: () => new Date(expires.getTime() + 1), deleteObject: async key => { removed.push(key) } })).stage, 'completed')
    assert.deepEqual(removed.sort(), [verified, staging].sort())
  })
  await t.test('private video covers retire with their original capture during account deletion', async () => {
    const user = await seedUser(main, 'delete-poster'), agent = await seedAgent(main,user), run = await seedRun(main,{userId:user,agentId:agent})
    const capture = randomUUID(), sourceKey = `${user}/video.mp4`, posterKey = `${user}/poster.jpg`, sha = 'a'.repeat(64)
    await main.query(`INSERT INTO run_captures(id,"userId","runId",kind,"contentType",source,status,title,"storageKey",size,sha256)
      VALUES($1,$2,$3,'video','video/mp4','local','ready','Video',$4,1,$5)`,[capture,user,run,sourceKey,sha])
    await main.query('INSERT INTO run_capture_posters("captureId","captureSha256","storageKey",size,sha256) VALUES($1,$2,$3,1,$2)',[capture,sha,posterKey])
    const id = await request(user), removed:string[] = []
    const result = await resumeAccountDeletion(id,{...options,deleteObject:async key=>{removed.push(key)}})
    assert.equal(result.stage,'completed')
    assert.deepEqual(removed.sort(),[sourceKey,posterKey].sort())
    assert.equal((await main.query('SELECT count(*)::int n FROM run_capture_posters WHERE "captureId"=$1',[capture])).rows[0].n,0)
  })
  await t.test('a failed workspace commit keeps the main-deleted phase and survives a new pool/process', async () => {
    const user = await seedUser(main, 'delete-workspace'), ws = await seedWorkspace(workspace, user, [{ userId: user, role: 'admin' }])
    const outsider = await seedUser(main, 'delete-outsider'), id = await request(user)
    await assert.rejects(workspace.query('INSERT INTO mikka_workspace_members("workspaceId","userId",name,email,role,status) VALUES($1,$2,$2,$3,\'member\',\'active\')', [ws.id, outsider, `${outsider}@example.invalid`]), /account_deletion_pending/)
    const suffix = randomUUID().replaceAll('-', ''), fn = `deletion_fail_${suffix}`
    await workspace.query(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF OLD.id='${ws.id}'::uuid THEN RAISE EXCEPTION 'simulated_workspace_failure'; END IF; RETURN OLD; END $$`)
    await workspace.query(`CREATE TRIGGER ${fn} BEFORE DELETE ON mikka_workspaces FOR EACH ROW EXECUTE FUNCTION ${fn}()`)
    try {
      await assert.rejects(resumeAccountDeletion(id, options), (error: unknown) => String((error as { cause?: unknown }).cause).includes('simulated_workspace_failure'))
      assert.equal((await readAccountDeletion(user, id, options)).stage, 'main_deleted')
      assert.equal((await main.query('SELECT count(*)::int n FROM "user" WHERE id=$1', [user])).rows[0].n, 0)
      assert.equal((await workspace.query('SELECT count(*)::int n FROM mikka_workspaces WHERE id=$1', [ws.id])).rows[0].n, 1)
    } finally {
      await workspace.query(`DROP TRIGGER ${fn} ON mikka_workspaces`); await workspace.query(`DROP FUNCTION ${fn}()`)
    }
    const restarted = new Pool({ connectionString: dbUrl, max: 4 })
    try { assert.equal((await resumeAccountDeletion(id, { ...options, mainPool: restarted })).stage, 'completed') }
    finally { await restarted.end() }
    assert.equal((await workspace.query('SELECT count(*)::int n FROM mikka_workspaces WHERE id=$1', [ws.id])).rows[0].n, 0)
  })
  await t.test('request waits for an in-flight owner write, then rejects later INSERTs even on owner tables without FKs', async () => {
    const user = await seedUser(main, 'delete-race'), writer = await main.connect()
    await writer.query('BEGIN')
    await writer.query('SELECT mikka_account_assert_writable($1)', [user])
    await writer.query(`INSERT INTO user_facts(id,"userId",kind,subject,"subjectKey",confidence,"firstSeenAt","lastSeenAt") VALUES($1,$2,'interest','racing','racing',0.5,now(),now())`, [randomUUID(), user])
    let settled = false
    const pending = request(user).finally(() => { settled = true })
    await new Promise(resolve => setTimeout(resolve, 75))
    assert.equal(settled, false, 'deletion barrier waits for the open writer transaction')
    await writer.query('COMMIT'); writer.release()
    const id = await pending
    await assert.rejects(fact(user), /account_deletion_pending/)
    assert.equal((await resumeAccountDeletion(id, options)).stage, 'completed')
    assert.equal((await main.query('SELECT count(*)::int n FROM user_facts WHERE "userId"=$1', [user])).rows[0].n, 0)
  })
  await t.test('journal export survives JSON serialization and carries no credentials/email/content', async () => {
    const manifest = await exportAccountDeletionManifest(options)
    assert.equal(JSON.parse(JSON.stringify(manifest)).digest, manifest.digest)
    assert.equal(manifest.jobs.filter(job => tracked.has(job.id)).every(job => job.stage === 'completed'), true)
    assert.equal(JSON.stringify(manifest).includes('@example.invalid'), false)
    assert.equal(manifest.jobs.every(job => job.retentionUntil === null), true, 'no arbitrary retention policy')
  })
})

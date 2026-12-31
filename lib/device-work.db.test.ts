import { measured } from '../tests/helpers/read-metrics'
import { seedFixtureWorkspace } from '../tests/helpers/task-workspace'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { isE2eTarget } from '../tests/helpers/e2e-target.mjs'

// Database regressions execute only in CI against ephemeral Postgres 17.
// Local pure runs skip them; REQUIRE_DB=1 makes a missing database fail.
let databaseUrl: string | undefined
try {
  const target = new URL(process.env.E2E_DATABASE_URL ?? '')
  if (isE2eTarget(target.href) && process.env.MIKKA_DATABASE_URL === target.href
    && process.env.DATABASE_URL === target.href) databaseUrl = target.href
} catch { /* no eligible disposable CI database */ }
if (!databaseUrl && process.env.REQUIRE_DB === '1') throw new Error('REQUIRE_DB=1 requires the matching Actions loopback mikka_e2e database')
const dbTest = databaseUrl ? test : test.skip

dbTest('one read of a device\'s runs finds its stops, messages and queued runs', async t => {
  const [{ createRequestDatabaseScope, pool }, { deviceWork }, { claimLocalRun }, { deviceSessionHeld }] =
    await Promise.all([import('./db'), import('./device-link'), import('./computer/claim'), import('./device-session')])
  const scope = createRequestDatabaseScope(databaseUrl!)
  const owner = `test-device-work-${randomUUID()}`
  const device = randomUUID(), other = randomUUID(), agent = randomUUID()
  const ids = { queued: randomUUID(), skippedQueued: randomUUID(), stopping: randomUUID(), running: randomUUID(), finished: randomUUID(), elsewhere: randomUUID() }
  const message = randomUUID()
  t.after(async () => {
    await scope.run(async () => {
      await pool.query('delete from run_messages where "userId"=$1', [owner])
      await pool.query('delete from agent_runs where "userId"=$1', [owner])
      await pool.query('delete from agents where "userId"=$1', [owner])
      await pool.query('delete from devices where "ownerId"=$1', [owner])
      await pool.query('delete from "user" where id=$1', [owner])
    })
    await scope.close()
  })
  await scope.run(async () => {
    await pool.query(`insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") values ($1, 'Device work fixture', $1 || '@example.invalid', false, now(), now())`, [owner])
    await pool.query(`insert into devices (id, name, "ownerId") values ($1, 'mine', $3), ($2, 'other', $3)`, [device, other, owner])
    await pool.query(`insert into agents (id, "userId", harness, name) values ($1, $2, 'codex', 'a')`, [agent, owner])
    const workspaceId = await seedFixtureWorkspace(pool, owner)
    const run = (id: string, deviceId: string, status: string, stop = false) => pool.query(
      `insert into agent_runs (id, "agentId", "userId", "deviceId", "workspaceId", status, "stopRequestedAt") values ($1, $2, $3, $4, $6, $5, ${stop ? 'now()' : 'null'})`, [id, agent, owner, deviceId, status, workspaceId])
    // The two competing claims need independent, current Blueprint attempts.
    const { seedBoundBot, seedIssue, seedWorkRun } = await import('../tests/support/workspace-admin-db')
    const { bindCloudWorkerFixture } = await import('../tests/support/cloud-worker-admission')
    const botId = await seedBoundBot(pool, workspaceId, owner)
    for (const id of [ids.queued, ids.skippedQueued]) {
      const issueId = await seedIssue(pool, owner, workspaceId, { registered: true })
      await seedWorkRun(pool, { id, userId: owner, workspaceId, issueId, botId, agentId: agent, deviceId: device, status: 'queued' })
      await bindCloudWorkerFixture(pool, { userId: owner, issueId, botId, runId: id, needsSpec: false })
    }
    await run(ids.stopping, device, 'running', true)
    await run(ids.running, device, 'running')
    await run(ids.finished, device, 'succeeded', true)
    await run(ids.elsewhere, other, 'queued')
    const url = 'https://github.com/acme/mikka/pull/2837'
    const text = `  /compact\n\nSee ${url}  `
    await pool.query(`insert into run_messages (id, "runId", "userId", text) values ($1, $2, $3, $4)`, [message, ids.running, owner, text])

    const work = await deviceWork(device, [ids.skippedQueued], { queued: true })
    assert.deepEqual(work.queuedRuns, [ids.queued], 'queued runs of this device, without skipped ones')
    assert.equal(work.commands.length, 2)
    assert.deepEqual(work.commands[0], { kind: 'stop', runId: ids.stopping })
    const input = work.commands[1]
    assert.ok(input.kind === 'input')
    const { inputContext, ...command } = input
    assert.deepEqual(command, { kind: 'input', runId: ids.running, messageId: message, text })
    assert.deepEqual(inputContext?.map(block => block.kind), ['evidence', 'evidence'])
    assert.deepEqual(JSON.parse(inputContext![0].text).source, { type: 'run_message', id: message, runId: ids.running })
    assert.deepEqual(JSON.parse(inputContext![1].text).references,
      [{ type: 'pr', id: url, offset: text.indexOf(url), length: url.length }])
    assert.deepEqual((await deviceWork(device, [], { queued: false })).queuedRuns, [], 'a device with scheduling off is offered no runs')
    await pool.query('UPDATE agent_runs SET "deletedAt"=now() WHERE id=$1', [ids.queued])
    assert.deepEqual((await deviceWork(device, [], { queued: true })).queuedRuns, [ids.skippedQueued], 'a deleted queued offer never consumes a device slot')
    await pool.query('UPDATE agent_runs SET "deletedAt"=NULL WHERE id=$1', [ids.queued])
    // The saved concurrency limit: two runs are already working on this device.
    await pool.query('update devices set "maxConcurrentRuns"=2 where id=$1', [device])
    assert.deepEqual((await deviceWork(device, [ids.skippedQueued], { queued: true })).queuedRuns, [], 'a device at its limit is offered nothing')
    await pool.query('update devices set "maxConcurrentRuns"=4 where id=$1', [device])
    assert.deepEqual((await deviceWork(device, [], { queued: true })).queuedRuns.sort(), [ids.queued, ids.skippedQueued].sort(), 'raising the limit offers the waiting runs again')
    await pool.query('update devices set "maxConcurrentRuns"=3 where id=$1', [device])
    await pool.query(`update agent_runs set status='paused',"pauseReason"='quota_exhausted',"leaseExpiresAt"=NULL where id=$1`, [ids.running])
    assert.deepEqual((await deviceWork(device, [], { queued: true })).queuedRuns.sort(), [ids.queued, ids.skippedQueued].sort(),
      'a quota pause with no lease leaves a slot available to a different run')
    await pool.query('update devices set "sessionOpenedAt"=now() where id=$1', [device])
    const racing = await Promise.all([ids.queued, ids.skippedQueued].map(id =>
      claimLocalRun(pool, id, device, new Date(Date.now() + 60_000), undefined, tx => deviceSessionHeld(tx, device))))
    assert.deepEqual(racing, ['claimed', 'claimed'], 'two offers that fit both claim successfully')
    await pool.query('UPDATE devices SET "maxConcurrentRuns"=2 WHERE id=$1', [device])
    await pool.query("UPDATE agent_runs SET status='queued', \"leaseExpiresAt\"=NULL WHERE id=ANY($1::uuid[])", [[ids.queued, ids.skippedQueued]])
    const competing = await Promise.all([ids.queued, ids.skippedQueued].map((id, index) =>
      claimLocalRun(pool, id, index ? '{' + device.toUpperCase() + '}' : device, new Date(Date.now() + 60_000), undefined, tx => deviceSessionHeld(tx, device))))
    assert.deepEqual(competing.sort(), ['claimed', 'unavailable'])
    const statuses = await pool.query('SELECT status FROM agent_runs WHERE id=ANY($1::uuid[]) ORDER BY status', [[ids.queued, ids.skippedQueued]])
    assert.deepEqual(statuses.rows.map(row => row.status), ['preparing', 'queued'])
    assert.deepEqual(await deviceWork(other, [ids.elsewhere], { queued: true }), { commands: [], queuedRuns: [] })

    // Taken back by the server (decision 2026-11-17-2215): a session close ended the lease,
    // or recovery reclaimed the run as lost. A daemon that reconnects learns it here.
    const ended = randomUUID(), reclaimed = randomUUID(), longAgo = randomUUID()
    await run(ended, other, 'running'); await run(reclaimed, other, 'failed'); await run(longAgo, other, 'failed')
    await pool.query(`update agent_runs set "leaseExpiresAt"=now()-interval '1 second' where id=$1`, [ended])
    await pool.query(`update agent_runs set "leaseExpiresAt"=now()-interval '2 seconds',"stopReason"='device_lost' where id=$1`, [reclaimed])
    await pool.query(`update agent_runs set "leaseExpiresAt"=now()-interval '1 hour',"stopReason"='device_lost' where id=$1`, [longAgo])
    const { value: back, statements } = await measured(() => deviceWork(other, [ids.elsewhere], { queued: true }))
    assert.equal(statements, 1, 'taken-back runs without an offer need only the run lookup')
    assert.deepEqual(new Set(back.commands), new Set([{ kind: 'stop', runId: ended }, { kind: 'stop', runId: reclaimed }]))
    assert.deepEqual(back.commands.map(command => command.runId).sort(), [ended, reclaimed].sort(), 'only recent lease ends; nothing else for the taken-back runs')

    // A stop that ends the lease at once (a policy change, a revocation) is
    // still delivered once, although the run is both stopped and taken back.
    const policyStopped = randomUUID()
    await run(policyStopped, other, 'running', true)
    await pool.query(`update agent_runs set "leaseExpiresAt"=now() where id=$1`, [policyStopped])
    const stopped = await deviceWork(other, [ids.elsewhere, ended, reclaimed], { queued: true })
    assert.deepEqual(stopped.commands, [{ kind: 'stop', runId: policyStopped }])
  })
})

dbTest('the idle check answers in one statement, finds the same work and pending device commands, and refuses a revoked credential', async t => {
  const [{ createRequestDatabaseScope, pool }, { deviceMayHaveWork }, { withDeviceDatabaseAuthority, DeviceAuthorityRevoked }] = await Promise.all([import('./db'), import('./device-link'), import('./db/device-scope')])
  const scope = createRequestDatabaseScope(databaseUrl!)
  const owner = `test-device-idle-${randomUUID()}`
  const device = randomUUID(), agent = randomUUID(), tokenId = randomUUID(), run = randomUUID()
  t.after(async () => {
    await scope.run(async () => {
      await pool.query('delete from run_messages where "userId"=$1', [owner])
      await pool.query('delete from agent_runs where "userId"=$1', [owner])
      await pool.query('delete from agents where "userId"=$1', [owner])
      await pool.query('delete from device_tokens where "userId"=$1', [owner])
      await pool.query('delete from device_management_commands where "deviceId"=$1', [device])
      await pool.query('delete from devices where "ownerId"=$1', [owner])
      await pool.query('delete from "user" where id=$1', [owner])
    })
    await scope.close()
  })
  await scope.run(async () => {
    await pool.query(`insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") values ($1, 'Idle check fixture', $1 || '@example.invalid', false, now(), now())`, [owner])
    await pool.query(`insert into devices (id, name, "ownerId") values ($1, 'mine', $2)`, [device, owner])
    await pool.query(`insert into device_tokens (id, "userId", "tokenHash") values ($1, $2, $3)`, [tokenId, owner, randomUUID()])
    await pool.query(`insert into agents (id, "userId", harness, name) values ($1, $2, 'codex', 'a')`, [agent, owner])
    const workspaceId = await seedFixtureWorkspace(pool, owner)
    const idle = (options: { queued?: boolean; mailboxNotices?: boolean; skipDeviceCommands?: string[] } = {}, skip: string[] = []) =>
      withDeviceDatabaseAuthority({ tokenId, userId: owner }, () => deviceMayHaveWork(device, skip, options))
    const check = async (options: { queued?: boolean; mailboxNotices?: boolean } = {}, skip: string[] = []) => (await idle(options, skip)).work

    assert.equal(await check({ queued: true }), false, 'no runs: nothing to read')
    await pool.query(`insert into agent_runs (id, "agentId", "userId", "deviceId", "workspaceId", status) values ($1, $2, $3, $4, $5, 'queued')`, [run, agent, owner, device, workspaceId])
    assert.equal(await check({ queued: true }), true, 'a queued run')
    await pool.query(`insert into run_messages (id, "runId", "userId", text) values ($1, $2, $3, 'queued note')`, [randomUUID(), run, owner])
    await pool.query('UPDATE agent_runs SET "deletedAt"=now() WHERE id=$1', [run])
    assert.equal(await check({ queued: true }), false, 'a deleted queued run and its undelivered input are not new work')
    await pool.query('UPDATE run_messages SET "deliveredAt"=now() WHERE "runId"=$1', [run])
    await pool.query('UPDATE agent_runs SET "deletedAt"=NULL WHERE id=$1', [run])
    assert.equal(await check({ queued: true }), true, 'restoring the fixture queued run')
    assert.equal(await check({ queued: false }), false, 'scheduling off: a queued run is not work')
    assert.equal(await check({ queued: true }, [run, 'not-a-uuid']), false, 'a skipped run is not work')
    await pool.query(`update agent_runs set status='running' where id=$1`, [run])
    assert.equal(await check(), false, 'a running run with nothing for it')
    assert.equal(await check({ mailboxNotices: true }), true, 'with mailbox notices a live run defers to the full read')
    await pool.query(`insert into run_messages (id, "runId", "userId", text) values ($1, $2, $3, 'more')`, [randomUUID(), run, owner])
    assert.equal(await check(), true, 'an undelivered message')
    await pool.query(`update run_messages set "deliveredAt"=now() where "runId"=$1`, [run])
    await pool.query(`update agent_runs set "stopRequestedAt"=now() where id=$1`, [run])
    assert.equal(await check(), true, 'a stop to deliver')
    await pool.query(`update agent_runs set "stopRequestedAt"=NULL,status='failed',"stopReason"='device_lost',"leaseExpiresAt"=now()-interval '1 second' where id=$1`, [run])
    assert.equal(await check(), true, 'a run taken back from the device is a stop to deliver')
    await pool.query(`update agent_runs set "leaseExpiresAt"=now()-interval '1 hour' where id=$1`, [run])
    assert.equal(await check(), false, 'an old lease end is not repeated forever')
    await pool.query(`update agent_runs set status='running',"stopRequestedAt"=now(),"stopReason"=NULL,"leaseExpiresAt"=now()+interval '1 minute' where id=$1`, [run])

    const update = randomUUID(), restart = randomUUID()
    assert.equal((await idle({ skipDeviceCommands: [] })).deviceCommand, null, 'no device command pending')
    await pool.query(`insert into device_management_commands (id, "deviceId", kind, "createdAt") values ($1, $3, 'update', now() - interval '1 minute'), ($2, $3, 'restart', now())`, [update, restart, device])
    assert.equal((await idle()).deviceCommand, null, 'a daemon that does not read device commands from the poll is not told')
    assert.deepEqual((await idle({ skipDeviceCommands: [] })).deviceCommand, { id: update, kind: 'update' }, 'the oldest pending command')
    assert.deepEqual((await idle({ skipDeviceCommands: [update, 'not-a-uuid'] })).deviceCommand, { id: restart, kind: 'restart' }, 'commands the daemon holds are left out')
    await pool.query(`update device_management_commands set "completedAt"=now() where "deviceId"=$1`, [device])
    assert.equal((await idle({ skipDeviceCommands: [] })).deviceCommand, null, 'completed commands are not news')

    await pool.query(`update device_tokens set "revokedAt"=now() where id=$1`, [tokenId])
    await assert.rejects(check(), DeviceAuthorityRevoked, 'a revoked credential ends the poll')
  })
})

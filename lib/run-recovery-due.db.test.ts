import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { Pool } from 'pg'
import { isE2eTarget } from '../tests/helpers/e2e-target.mjs'
import { nextRunRecoveryDue, runRecoveryDueSweeps } from './run-recovery-due'
import { sweepFactoryWatchdog, type WatchdogDependencies } from './factory/watchdog'

// #1212 D: run recovery no longer gets a minute sweep. The run-recovery due
// timer (workflows/due-timer, loop.test.ts) sleeps until nextRunRecoveryDue and
// then runs every recovery job. Each case writes one kind of work and checks the
// due time is the exact moment its sweep would select it. The tables are copied
// into a private schema, so the minimum is this test's alone.
const target = process.env.E2E_DATABASE_URL
const valid = isE2eTarget(target) && target === process.env.MIKKA_DATABASE_URL && target === process.env.DATABASE_URL
if (process.env.REQUIRE_DB === '1' && !valid) throw new Error('Run recovery tests require matching isolated loopback _e2e URLs')

const TABLES = ['"user"', 'factory_questions', 'agent_runs', 'devices', 'cloud_machines', 'e2b_compute_leases', 'hosted_usage', 'thread_machines', 'coding_review_sessions', 'issues', 'sandbox_kill_retries', 'group_turns',
  'group_task_bindings', 'factory_tasks', 'factory_attempts', 'factory_events', 'factory_deliverable_acceptances', 'factory_candidates', 'factory_merges', 'thread_queued_messages', 'computer_run_bindings', 'thread_pull_merge_intents']

test('run-recovery due times match what each sweep selects', { skip: !valid }, async t => {
  const schema = `run_recovery_due_${randomUUID().replaceAll('-', '')}`
  const admin = new Pool({ connectionString: target, max: 1 })
  await admin.query(`CREATE SCHEMA ${schema}`)
  for (const table of TABLES) await admin.query(`CREATE TABLE ${schema}.${table} (LIKE public.${table} INCLUDING DEFAULTS)`)
  const pool = new Pool({ connectionString: target, options: `-c search_path=${schema}`, max: 2 })
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end() })
  const due = (factoryLifecycle = true) => nextRunRecoveryDue(pool, { factoryLifecycle })
  const dbNow = async () => (await pool.query<{ now: Date }>('SELECT now() AS now')).rows[0].now.getTime()
  const clear = async () => { for (const table of TABLES) await pool.query(`DELETE FROM ${table}`) }
  const near = (actual: number | null, expected: number, slack = 2_000) => {
    assert.ok(actual !== null, 'something is due')
    assert.ok(Math.abs(actual - expected) <= slack, `${new Date(actual).toISOString()} ≈ ${new Date(expected).toISOString()}`)
  }
  const run = async (values: Record<string, unknown>) => {
    const columns = { id: randomUUID(), userId: 'owner', agentId: randomUUID(), kind: 'local', ...values }
    await pool.query(`INSERT INTO agent_runs (${Object.keys(columns).map(key => `"${key}"`).join(',')}) VALUES (${Object.keys(columns).map((_, i) => `$${i + 1}`).join(',')})`, Object.values(columns))
    return columns.id
  }

  await t.test('an idle database has nothing due, so no timer runs', async () => {
    assert.equal(await due(), null)
  })

  await t.test('GitHub thread events become due after their Run ends and only while enabled', async () => {
    const previous = process.env.MIKKA_EVE_EVENT_SUBSCRIPTIONS
    try {
      const workspaceId = randomUUID()
      const id = await run({ status: 'running', outcome: 'success', workspaceId })
      const overdue = new Date(await dbNow() - 61_000)
      await pool.query(`INSERT INTO thread_queued_messages
        (id,"requestId","requestedRunId","userId","workspaceId","rootRunId","runId",text,"systemEvent","createdAt")
        VALUES ($1,$1,$2,'owner',$4,$2,$2,'GitHub system event','{"kind":"github_event"}',$3)`, [randomUUID(), id, overdue, workspaceId])
      process.env.MIKKA_EVE_EVENT_SUBSCRIPTIONS = '1'
      assert.equal(await due(), null)
      await pool.query(`UPDATE agent_runs SET status='succeeded',"finishedAt"=$2 WHERE id=$1`, [id, overdue])
      assert.deepEqual((await runRecoveryDueSweeps(pool, { factoryLifecycle: false })).due, new Set(['threadEvents']))
      await pool.query('UPDATE agent_runs SET "codexPlanEnabled"=true WHERE id=$1', [id])
      assert.equal(await due(), null)
      await pool.query("UPDATE thread_queued_messages SET status='delivering' WHERE \"rootRunId\"=$1", [id])
      assert.deepEqual((await runRecoveryDueSweeps(pool, { factoryLifecycle: false })).due, new Set(['threadEvents']))
      await pool.query(`UPDATE thread_queued_messages SET "nextSystemAttemptAt"='infinity' WHERE "rootRunId"=$1`, [id])
      assert.equal(await due(), null)
      await pool.query('UPDATE agent_runs SET "codexPlanEnabled"=false WHERE id=$1', [id])
      assert.deepEqual((await runRecoveryDueSweeps(pool, { factoryLifecycle: false })).due, new Set(['threadEvents']))
      process.env.MIKKA_EVE_EVENT_SUBSCRIPTIONS = '0'
      assert.equal(await due(), null)
    } finally {
      if (previous === undefined) delete process.env.MIKKA_EVE_EVENT_SUBSCRIPTIONS
      else process.env.MIKKA_EVE_EVENT_SUBSCRIPTIONS = previous
      await clear()
    }
  })

  await t.test('a review lease wakes at expiry and a revoked lease at its close retry with Factory disabled', async () => {
    const id = randomUUID()
    const expires = new Date(await dbNow() + 60_000)
    await pool.query(`INSERT INTO coding_review_sessions
      (id,kind,"taskId","runId","ownerId","workspaceId","deviceId","repoId","deviceTokenId","bindingId","sandboxId",
       "machineEpoch","machineOperationId","credentialKind","credentialId","expiresAt")
      VALUES ($1,'terminal',$1,$1,'owner',$1,$1,$1,$1,$2,'fixture',0,$1,'session','credential',$3)`, [id, 'a'.repeat(64), expires])
    assert.deepEqual(await runRecoveryDueSweeps(pool, { factoryLifecycle: false }), { next: expires.getTime(), due: new Set() })
    const retry = new Date(await dbNow() - 1_000)
    await pool.query(`UPDATE coding_review_sessions SET "revokedAt"=$2,reason='run_control',"retryAt"=$2 WHERE id=$1`, [id, retry])
    assert.deepEqual(await runRecoveryDueSweeps(pool, { factoryLifecycle: false }), { next: retry.getTime(), due: new Set(['reviewSessions']) })
    await clear()
  })

  await t.test('a leased run is due one millisecond after its lease (the sweep selects leaseExpiresAt < now)', async () => {
    const lease = new Date(Date.now() + 90_000)
    await run({ status: 'running', leaseExpiresAt: lease })
    assert.equal(await due(), lease.getTime() + 1)
    await run({ status: 'running', leaseExpiresAt: new Date(lease.getTime() - 30_000) })
    assert.equal(await due(), lease.getTime() - 30_000 + 1, 'the earliest lease wins')
    await run({ status: 'succeeded', outcome: 'resolved', leaseExpiresAt: null, finishedAt: new Date() })
    assert.equal(await due(), lease.getTime() - 30_000 + 1, 'a judged, finished run adds nothing')
    await clear()
  })

  await t.test('a soft-deleted leased run does not arm the lease sweep', async () => {
    await run({ status: 'running', leaseExpiresAt: new Date(Date.now() + 90_000), deletedAt: new Date() })
    assert.equal(await due(), null)
    await clear()
  })

  await t.test('an ended, unjudged run is due now; an unanswered try after as long as it waited, at least an hour', async () => {
    await run({ status: 'failed', finishedAt: new Date() })
    near(await due(), await dbNow())
    await clear()
    const tried = new Date(Date.now() - 10 * 60_000)
    await run({ status: 'failed', finishedAt: new Date(Date.now() - 20 * 60_000), outcomeAt: tried })
    assert.equal(await due(), tried.getTime() + 60 * 60_000 + 1)
    await run({ status: 'failed', finishedAt: new Date(Date.now() - 8 * 24 * 60 * 60_000) })
    assert.equal(await due(), tried.getTime() + 60 * 60_000 + 1, 'runs past the 7-day window are left alone')
    await clear()
    // #1371: a run the judge never answers backs off instead of being asked every hour for a week.
    const finished = new Date(Date.now() - 3 * 24 * 60 * 60_000), lastTry = new Date(Date.now() - 2 * 60 * 60_000)
    await run({ status: 'succeeded', finishedAt: finished, outcomeAt: lastTry })
    assert.equal(await due(), lastTry.getTime() + (lastTry.getTime() - finished.getTime()) + 1)
    await clear()
  })

  for (const retryOf of [null, randomUUID()]) await t.test(`a queued local ${retryOf ? 'retry' : 'task'} waits offline until stopped`, async () => {
    const device = randomUUID()
    await pool.query(`INSERT INTO devices (id,"ownerId",name,"sessionOpenedAt") VALUES ($1,'owner','Device',now())`, [device])
    const id = await run({ status: 'queued', retryOf, deviceId: device })
    assert.equal(await due(), null)
    await pool.query(`UPDATE devices SET "sessionClosedAt"=clock_timestamp()`)
    assert.deepEqual(await runRecoveryDueSweeps(pool, { factoryLifecycle: true }), { next: null, due: new Set() })
    await pool.query(`UPDATE agent_runs SET "stopRequestedAt"=now() WHERE id=$1`, [id])
    assert.deepEqual((await runRecoveryDueSweeps(pool, { factoryLifecycle: false })).due, new Set(['leases']))
    await pool.query(`UPDATE agent_runs SET "deletedAt"=now() WHERE id=$1`, [id])
    assert.equal(await due(), null)
    await clear()
  })

  await t.test('a queued cloud stop belongs to the machine lifecycle', async () => {
    const device = randomUUID()
    await pool.query(`INSERT INTO devices (id,"ownerId",name,kind) VALUES ($1,'owner','Cloud','cloud')`, [device])
    await run({ status: 'queued', retryOf: randomUUID(), deviceId: device, stopRequestedAt: new Date() })
    assert.equal(await due(), null)
    await clear()
  })

  await t.test('the watchdog ignores queued local work until the selected device reconnects', async () => {
    const task = randomUUID(), attempt = randomUUID(), device = randomUUID(), issue = randomUUID()
    await pool.query(`INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt")
      VALUES('owner','Fixture','owner@example.invalid',true,now(),now())`)
    await pool.query(`INSERT INTO devices (id,"ownerId",name) VALUES ($1,'owner','Device')`, [device])
    const runId = await run({ status: 'queued', retryOf: randomUUID(), deviceId: device, issueId: issue })
    await pool.query(`INSERT INTO factory_attempts (id,"taskId","runId",stage,ordinal,position,status,reason)
      VALUES ($1,$2,$3,'execute',1,1,'running','fixture')`, [attempt, task, runId])
    await pool.query(`INSERT INTO factory_tasks (id,"userId","issueId","sourceEventId",route,"attemptId",status,stage,reason,"updatedAt")
      VALUES ($1,'owner',$2,$3,'{}',$4,'running','execute','fixture',now()-interval '2 hours')`, [task, issue, randomUUID(), attempt])
    assert.equal(await due(), null)
    await pool.query(`INSERT INTO devices (id,"ownerId",name,"sessionOpenedAt") VALUES ($1,'owner','Other',now())`, [randomUUID()])
    assert.equal(await due(), null)
    await pool.query(`UPDATE devices SET "sessionOpenedAt"=now() WHERE id=$1`, [device])
    assert.deepEqual((await runRecoveryDueSweeps(pool, { factoryLifecycle: true })).due, new Set(['tasks']))
    await clear()
  })

  await t.test('a failed sandbox kill is retried a minute after its last attempt', async () => {
    const attempted = new Date(Date.now() - 15_000)
    await pool.query(`INSERT INTO sandbox_kill_retries ("sandboxId","ownerId","lastAttemptAt") VALUES ('sbx','owner',$1)`, [attempted])
    assert.equal(await due(), attempted.getTime() + 60_000)
    const later = new Date(Date.now() + 8 * 60_000)
    await pool.query(`UPDATE sandbox_kill_retries SET "nextAttemptAt"=$1`, [later])
    assert.equal(await due(), later.getTime(), 'a kill that keeps failing waits longer')
    await clear()
  })

  await t.test('a pending group judgment is due at nextDecisionAt; a queued turn within the minute', async () => {
    const at = new Date(Date.now() + 240_000)
    await pool.query(`INSERT INTO group_turns ("messageId","conversationId","userId",status,error,"nextDecisionAt") VALUES ($1,$2,'owner','failed','group_judgment_pending',$3)`, [randomUUID(), randomUUID(), at])
    assert.equal(await due(), at.getTime())
    await pool.query(`INSERT INTO group_turns ("messageId","conversationId","userId") VALUES ($1,$2,'owner')`, [randomUUID(), randomUUID()])
    near(await due(), await dbNow() + 60_000)
    await clear()
  })

  await t.test('a running machine is checked with E2B once idle for an hour, then every 10 minutes', async () => {
    const active = new Date(Date.now() - 10 * 60_000)
    await pool.query(`INSERT INTO cloud_machines ("workspaceId","ownerId","operationId",state,"sandboxId","lastActiveAt") VALUES ($1,'owner',$2,'running','sbx',$3)`, [randomUUID(), randomUUID(), active])
    assert.equal(await due(), active.getTime() + 60 * 60_000 + 1)
    await pool.query(`UPDATE cloud_machines SET "lastActiveAt"=now()-interval '2 hours'`)
    near(await due(), await dbNow() + 10 * 60_000)
    await pool.query(`UPDATE cloud_machines SET state='sleeping'`)
    assert.equal(await due(), null, 'a sleeping machine needs no check')
    await clear()
  })

  await t.test('a retained task machine has a deadline and task close wakes running or paused machines', async () => {
    const issue = randomUUID()
    const runId = await run({ status: 'succeeded', outcome: 'resolved' })
    const retention = new Date(Date.now()+7*24*60*60_000)
    await pool.query(`INSERT INTO issues (id,"userId",title,content,status,priority) VALUES ($1,'owner','Task','{}','todo','none')`, [issue])
    await pool.query(`INSERT INTO thread_machines ("runId","ownerId","workspaceId","issueId",state,"sandboxId","snapshotId","operationId",lifecycle,"lifecycleAt")
      VALUES ($1,'owner',$2,$3,'paused','retained','snapshot',$4,'{"observedStatus":"succeeded","observedStop":false,"observedClosed":false}',$5)`, [runId, randomUUID(), issue, randomUUID(), retention])
    assert.equal(await due(), retention.getTime(), 'paused retention remains owned after the per-run monitor exits')
    await pool.query(`UPDATE issues SET status='done'`)
    near(await due(), await dbNow())
    await pool.query(`UPDATE thread_machines SET state='running'`)
    near(await due(), await dbNow(), 2000)
    await clear()
  })

  await t.test('semantic run changes wake machine recovery; heartbeats preserve the exact deadline', async () => {
    const runId = await run({ status: 'queued' }), at = new Date(Date.now()+90_000)
    await pool.query(`INSERT INTO thread_machines ("runId","ownerId","workspaceId",state,"sandboxId","snapshotId","operationId",lifecycle,"lifecycleAt")
      VALUES ($1,'owner',$2,'running','live','snapshot',$3,'{"observedStatus":"queued","observedStop":false,"observedClosed":false}',$4)`, [runId, randomUUID(), randomUUID(), at])
    assert.equal(await due(), at.getTime())
    await pool.query(`UPDATE agent_runs SET "updatedAt"=now()`)
    assert.equal(await due(), at.getTime(), 'activity timestamps do not trigger a new maintenance loop')
    await pool.query(`UPDATE agent_runs SET "stopRequestedAt"=now()`)
    near(await due(), await dbNow())
    await pool.query(`UPDATE agent_runs SET status='stopped',outcome='resolved'; UPDATE thread_machines SET state='ended',
      lifecycle='{"observedStatus":"stopped","observedStop":true,"observedClosed":false,"phase":"retire_failed"}'`)
    assert.equal(await due(), at.getTime(), 'an ended row still owns its unacknowledged provider kill')
    await pool.query(`UPDATE thread_machines SET "sandboxId"=NULL,"lifecycleAt"=NULL`)
    assert.equal(await due(), null, 'a confirmed retirement releases the timer')
    await pool.query(`UPDATE thread_machines SET "workerLeaseId"=$1,"lifecycleAt"=$2`, [randomUUID(), at])
    assert.equal(await due(), at.getTime(), 'a legacy creation token without an expiry still requires reconciliation')
    await clear()
  })

  await t.test('Factory timer and scheduled selection share owner, strict age and cooldown; completion names the exact Run', async () => {
    const admitted: string[] = []
    // Exercise the real SQL selectors independently of dispatch/provider work.
    // Existing real PG watchdog suites cover the locked recovery behavior.
    const host = {
      runtime: () => ({} as ReturnType<WatchdogDependencies['runtime']>),
      dispatch: async () => assert.fail('selection fixture must not dispatch'),
      wake: async () => assert.fail('selection fixture must not wake'),
      withWorkspace: async (_user, id) => { admitted.push(id); return undefined as never },
    } satisfies WatchdogDependencies
    const seedTask = async (options: { owner: string; updated: Date; runId?: string; output?: Record<string, unknown>; status?: string }) => {
      const task = randomUUID(), attempt = randomUUID()
      await pool.query(`INSERT INTO factory_attempts (id,"taskId",stage,ordinal,position,status,reason,"runId",output)
        VALUES ($1,$2,'execute',1,1,'running','fixture',$3,$4)`, [attempt, task, options.runId ?? null, options.output ?? {}])
      await pool.query(`INSERT INTO factory_tasks (id,"userId","issueId","sourceEventId",route,"attemptId",status,stage,reason,"updatedAt")
        VALUES ($1,$2,$3,$4,'{}',$5,$6,'execute','fixture',$7)`,
      [task, options.owner, randomUUID(), randomUUID(), attempt, options.status ?? 'running', options.updated])
      return { task, attempt }
    }
    const scan = async (time: number, completed?: { userId: string; runId: string }) => {
      admitted.length = 0
      assert.equal((await sweepFactoryWatchdog(pool, host, new Date(time), Date.now() + 5_000, completed)).scanned, admitted.length)
      return [...admitted]
    }
    const now = await dbNow()
    await seedTask({ owner: 'absent-owner', updated: new Date(now - 120_000) })
    assert.equal(await due(), null, 'the timer cannot spin on a task the watchdog will never select')
    assert.deepEqual(await scan(now), [])
    await pool.query(`INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt")
      VALUES('owner','Fixture','owner@example.invalid',true,now(),now())`)
    const updated = new Date(now - 10_000), runId = await run({ status: 'succeeded', outcome: 'resolved' })
    const { task, attempt } = await seedTask({ owner: 'owner', updated, runId })
    const ready = updated.getTime() + 60_001
    assert.equal(await due(), ready)
    assert.equal(await due(false), null)
    assert.deepEqual(await scan(ready - 1), [])
    assert.deepEqual(await scan(ready), [task])
    const nextAt = ready + 5 * 60_000
    const cooldown = (attemptId: string, time: number) => pool.query(`INSERT INTO factory_events ("taskId","eventId",request,result) VALUES ($1,$2,$3,$4)`,
      [task, randomUUID(), { kind: 'task_watchdog', attemptId }, { nextAt: new Date(time).toISOString() }])
    await cooldown(randomUUID(), nextAt + 60_000)
    await cooldown(attempt, nextAt)
    assert.equal(await due(), nextAt, 'only this attempt determines its cooldown')
    assert.deepEqual(await scan(nextAt - 1), [])
    assert.deepEqual(await scan(nextAt), [task])
    assert.deepEqual(await scan(now, { userId: 'owner', runId }), [task], 'exact completion does not wait for the scheduled age or cooldown')
    assert.deepEqual(await scan(now, { userId: 'owner', runId: randomUUID() }), [])
    await pool.query(`UPDATE agent_runs SET report='{"awaitingCi":"fixture"}' WHERE id=$1`, [runId])
    assert.equal(await due(), null)
    assert.deepEqual(await scan(nextAt), [])
    await pool.query(`UPDATE agent_runs SET report=NULL,status='paused' WHERE id=$1`, [runId])
    assert.equal(await due(), null)
    assert.deepEqual(await scan(nextAt), [])
    await pool.query(`UPDATE agent_runs SET status='waiting_input' WHERE id=$1`, [runId])
    assert.equal(await due(), null)
    assert.deepEqual(await scan(nextAt), [])
    await seedTask({ owner: 'owner', updated: new Date(now - 120_000), status: 'blocked', output: { watchdog: { reasonCode: 'unrelated' } } })
    assert.deepEqual(await scan(now), [])
    const page = []
    for (let i = 0; i < 41; i++) page.push((await seedTask({
      owner: 'owner', updated: new Date(now - 120_000 + i), status: 'blocked', output: { watchdog: { reasonCode: 'task_stalled' } },
    })).task)
    assert.deepEqual(await scan(now), page.slice(0, 40), 'the same 40-row ordered limit excludes the future and ineligible rows')
    await clear()
  })

  await t.test('a pass runs only the sweeps due now (#1371)', async () => {
    assert.deepEqual(await runRecoveryDueSweeps(pool, { factoryLifecycle: true }), { next: null, due: new Set() })
    const lease = new Date(Date.now() + 90_000)
    await run({ status: 'running', leaseExpiresAt: lease })
    assert.deepEqual(await runRecoveryDueSweeps(pool, { factoryLifecycle: true }), { next: lease.getTime() + 1, due: new Set() }, 'future work runs nothing yet')
    await run({ status: 'failed', finishedAt: new Date() })
    await pool.query(`INSERT INTO sandbox_kill_retries ("sandboxId","ownerId","lastAttemptAt") VALUES ('sbx','owner',now()-interval '2 minutes')`)
    const { next, due: sweeps } = await runRecoveryDueSweeps(pool, { factoryLifecycle: true })
    assert.deepEqual([...sweeps].sort(), ['outcomes', 'sandboxKills'])
    assert.ok(next !== null && next <= await dbNow())
    await clear()
  })
})

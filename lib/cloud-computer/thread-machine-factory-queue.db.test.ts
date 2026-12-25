import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import test from 'node:test'
import { Pool } from 'pg'
import { assertE2eTarget, disposableDatabase } from '../../tests/helpers/e2e-target.mjs'
import { orderMigrations } from '../../scripts/migration-order.mjs'
import { createTestDatabase, dropTestDatabase } from '../../tests/support/drop-test-database'
import { fakeThreadMachines } from '../../tests/support/thread-machine-fake'
import { dbUrl, seedBoundBot, seedIssue, seedUser, seedWorkspace } from '../../tests/support/workspace-admin-db'

test('Factory deadline and Owner Stop distinguish queue bookkeeping from native custody', { skip: !dbUrl, timeout: 120_000 }, async t => {
  assert.ok(disposableDatabase(), 'all database targets must be disposable')
  const target = assertE2eTarget(dbUrl)
  const admin = new Pool({ connectionString: target.href, max: 1 })
  const database = `factory_queue_${randomUUID().replaceAll('-', '')}_e2e`
  await createTestDatabase(admin, database, 'template0')
  target.pathname = `/${database}`
  const fixture = new Pool({ connectionString: target.href, max: 4 })
  // Invoke the exact sweep below; do not let a second background sweep own
  // the timed race. No test calls an external provider or allocates a VM.
  const env = { MIKKA_DATABASE_URL: target.href, DATABASE_URL: target.href, MIKKA_EDITION: 'cloud',
    BETTER_AUTH_URL: 'https://factory-queue.example.invalid', MIKKA_FACTORY_ROUTING_ENABLED: '0',
    MIKKA_FACTORY_LIFECYCLE_ENABLED: '0', E2B_API_URL: 'http://127.0.0.1:1', HTTPS_PROXY: '', https_proxy: '' }
  const previousEnv = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
  let appPool: Pool | undefined, workspacePool: Pool | undefined, restoreProvider: (() => void) | undefined
  try {
    Object.assign(process.env, env)
    const migrations = new URL('../../drizzle/', import.meta.url)
    for (const file of orderMigrations((await readdir(migrations)).filter(name => name.endsWith('.sql'))))
      await fixture.query(await readFile(new URL(file, migrations), 'utf8'))
    appPool = (await import('../db')).pool
    workspacePool = (await import('../workspace-db')).workspacePool
    const [{ createFactoryStore }, { factoryBinding }, { createFactorySpecApproval }, { tokenWorkspace },
      { handoffStage }, { sweepFactoryWatchdog }, { requestRunStop }, { failFactoryCloudStage },
      { writeQueuedThreadPlaceholder }, { reconcileThreadMachine }, { recordThreadSandbox, ensureThreadMachine }, { deleteThread }] = await Promise.all([
      import('../factory/store'), import('../factory/dispatch'), import('../factory/spec-approval'), import('../tokens/principal'),
      import('../../workflows/factory-stage/steps'), import('../factory/watchdog'), import('../agent-runs'), import('../factory/cloud-stage-handoff'),
      import('../computer/queued-thread-placeholder'), import('./thread-lifecycle'), import('./thread-machines'), import('../thread-lifecycle'),
    ])
    restoreProvider = (await fakeThreadMachines(fixture, [{ harness: 'codex', installed: true }])).restore
    const exercise = async (mode: 'ordinary' | 'allocator-wait' | 'claim-active' | 'claim-expired' | 'owner-stop' | 'non-factory-stop'
      | 'worker-lease' | 'legacy-restore' | 'observer-writeback' | 'deleted-wake') => {
      const userId = await seedUser(fixture, 'factory-queue')
      const { id: workspaceId } = await seedWorkspace(fixture, userId, [{ userId, role: 'admin' }])
      const actor = { userId, workspaceId }, issueId = await seedIssue(fixture, userId, workspaceId)
      const botId = await seedBoundBot(fixture, workspaceId, userId)
      const makeRun = async (kind: 'plan' | 'implement') => {
        const [id, thread, device, repo, agent] = Array.from({ length: 5 }, () => randomUUID())
        await fixture.query(`INSERT INTO devices(id,"ownerId",name,kind) VALUES ($1,$2,'Factory fixture','cloud')`, [device, userId])
        await fixture.query(`INSERT INTO device_repos(id,"deviceId","userId","repoPath","remoteUrl")
          VALUES ($1,$2,$3,'v2/github.com/acme/app','https://github.com/acme/app.git')`, [repo, device, userId])
        await fixture.query(`INSERT INTO agents(id,"userId",harness,name,"deviceId") VALUES ($1,$2,'codex',$3,$4)`,
          [agent, userId, `Factory fixture ${kind}`, device])
        await fixture.query(`INSERT INTO threads(id,workspace_id,owner_id,kind,bot_id,environment_id,issue_id)
          SELECT $1,"workspaceId","ownerId",'work',id,"environmentId",$2 FROM bots WHERE id=$3`, [thread, issueId, botId])
        await fixture.query(`INSERT INTO agent_runs(id,"userId","workspaceId","agentId","botId","issueId","deviceId","deviceRepoId",thread_id,
          kind,status,prompt,"agentDefinition","createdAt") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'queued','Fixture',$11,
          CASE WHEN $10='plan' THEN now()-interval '1 hour' ELSE now() END)`,
        [id, userId, workspaceId, agent, botId, issueId, device, repo, thread, kind,
          { harness: 'codex', readOnly: kind === 'plan', taskCompute: { provider: 'e2b', size: 'medium' } }])
        await fixture.query('INSERT INTO computer_run_bindings("runId","botId","workspaceId","ownerId") VALUES ($1,$2,$3,$4)', [id, botId, workspaceId, userId])
        return id
      }
      const executor = await makeRun('implement')
      if (mode === 'non-factory-stop') {
        await writeQueuedThreadPlaceholder(fixture, actor, executor, botId, null)
        assert.deepEqual(await requestRunStop(userId, executor), { stoppedRunIds: [executor] })
        const { rows: [run] } = await fixture.query('SELECT status,"stopRequestedAt","explicitStopRequested" FROM agent_runs WHERE id=$1', [executor])
        assert.deepEqual([run.status, run.explicitStopRequested], ['queued', true])
        assert.ok(run.stopRequestedAt, 'non-Factory Stop retains stock behavior')
        return
      }
      const planner = await makeRun('plan'), sourceEventId = randomUUID()
      await fixture.query(`INSERT INTO cloud_machines("workspaceId","ownerId","sandboxId","operationId","runtimeReady",state,"deviceId")
        SELECT $2,$3,$4,$5,true,'running',"deviceId" FROM agent_runs WHERE id=$1`, [executor, workspaceId, userId, `fixture-bot-${workspaceId}`, randomUUID()])
      await fixture.query(`INSERT INTO coordinator_events(id,"userId","botId",kind,"dedupeKey",payload)
        VALUES ($1,$2,$3,'user_message',$1::uuid::text,'{"text":"Plan first"}')`, [sourceEventId, userId, botId])
      const store = createFactoryStore(fixture, async (owner, issue) => owner === userId && issue === issueId, botId, {})
      const spec = await store.route(userId, { issueId, sourceEventId, eventId: randomUUID(), rationale: 'Prepare specification',
        missingInformation: [], missingPermissions: [], needsSpec: true })
      const bound = await store.apply(userId, factoryBinding(spec.task), spec.task.attemptId, { action: 'bind_run', runId: planner })
      const sessionId = 'synthetic-planner'
      await fixture.query(`UPDATE agent_runs SET status='succeeded',"stopReason"='submitted',"sessionId"=$2,
        "startedAt"=now()-interval '1 hour',"finishedAt"=now(),report='{"summary":"Specification ready"}' WHERE id=$1`, [planner, sessionId])
      const ready = await store.apply(userId, factoryBinding(bound.task), randomUUID(), { action: 'finish', status: 'passed',
        reason: 'Specification ready', output: {}, evidence: [{ artifact: `run-report:${planner}`, kind: 'report',
          runId: planner, sessionId, candidateId: null, sha: null, environment: 'fixture', recordedAt: new Date().toISOString() }] })
      const approve = createFactorySpecApproval(fixture, store, async (tx, authority, attempt) => {
        await writeQueuedThreadPlaceholder(tx, actor, executor, botId, null)
        await authority.apply(userId, factoryBinding(attempt), attempt.attemptId, { action: 'bind_run', runId: executor }, tx)
        return undefined
      })
      const approved = await approve({ userId, sessionId: 'synthetic-owner' },
        { binding: { taskId: ready.task.id, revision: ready.task.revision }, eventId: randomUUID() })
      const read = async () => (await fixture.query(`SELECT m.*,r.status,r."stopReason",r."stopRequestedAt",r."explicitStopRequested",
        r."finishedAt",t.status AS "taskStatus",t.reason FROM thread_machines m JOIN agent_runs r ON r.id=m."runId"
        JOIN factory_tasks t ON t.id=$2 WHERE m."runId"=$1`, [executor, approved.binding.taskId])).rows[0]
      const expire = async () => {
        await fixture.query(`UPDATE factory_tasks SET "updatedAt"=now()-interval '46 minutes' WHERE id=$1`, [approved.binding.taskId])
        await fixture.query(`UPDATE factory_attempts SET "createdAt"=now()-interval '46 minutes' WHERE id=$1`, [approved.binding.attemptId])
      }
      const sweep = () => sweepFactoryWatchdog(fixture, {
        runtime: () => ({ store, reconcile: { run: async () => assert.fail('the target has not finished in a worker') } }),
        dispatch: async () => assert.fail('expiry cannot dispatch a replacement ahead of Stop'),
        wake: async () => assert.equal(mode, 'legacy-restore'),
      }, new Date(), undefined, { userId, runId: executor })
      const handoff = (hasPredecessor = true) => handoffStage(actor, hasPredecessor ? planner : null, executor)
      if (mode === 'ordinary') {
        assert.equal(await handoff(false), true)
        const current = await read()
        assert.equal(current.state, 'running')
        assert.ok(current.sandboxId, 'stock allocation reached only the fake provider')
        return
      }
      if (mode === 'deleted-wake') {
        assert.equal(await deleteThread({ id: userId, [tokenWorkspace]: workspaceId }, executor), true)
        const before = await read()
        await assert.rejects(ensureThreadMachine(fixture, actor, executor), { status: 404 })
        assert.deepEqual(await read(), before, 'a tombstoned Run cannot acquire a worker lease or a sandbox')
        return
      }
      if (mode === 'allocator-wait' || mode === 'observer-writeback') {
        const retain = mode === 'observer-writeback'
        if (retain) {
          const fault = { query: async (statement: string, values?: unknown[]) => {
            if (statement.includes('SET lifecycle=(lifecycle-') && JSON.parse(String(values?.[6])).reason === 'provider_missing')
              throw new Error('Temporary passive writeback failure')
            return fixture.query(statement, values)
          } } as unknown as Pool
          await reconcileThreadMachine(fault, actor, executor, {
            provider: { info: async () => assert.fail('the observer has no provider machine') },
          })
          assert.equal((await read()).lifecycle.reason, 'operation_failed', 'the stock catch persisted its retry')
          await fixture.query(`INSERT INTO thread_machines ("runId","ownerId","workspaceId","botId","issueId","operationId",
            "snapshotId","templateKind","sandboxId","deviceId","repoId",state)
            SELECT id,"userId","workspaceId","botId","issueId",$2,'codex','codex',$3,"deviceId","deviceRepoId",'paused'
            FROM agent_runs WHERE id=$1`, [planner, randomUUID(), `retained-${planner}`])
        }
        const readSource = async () => (await fixture.query('SELECT * FROM thread_machines WHERE "runId"=$1', [planner])).rows[0]
        const prior = await readSource(), existing = await read(), holder = await fixture.connect()
        const { rows: [{ progressAt, deadline }] } = await holder.query(`SELECT clock_timestamp()-interval '44 minutes 53 seconds' AS "progressAt",
          clock_timestamp()+interval '7 seconds' AS deadline`)
        await holder.query('UPDATE factory_tasks SET "updatedAt"=$2 WHERE id=$1', [approved.binding.taskId, progressAt])
        await holder.query('UPDATE factory_attempts SET "createdAt"=$2 WHERE id=$1', [approved.binding.attemptId, progressAt])
        await holder.query('BEGIN')
        if (retain) await holder.query('SELECT "runId" FROM thread_machines WHERE "runId"=$1 FOR UPDATE', [planner])
        else await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`thread-machine:${executor}`])
        const { rows: [{ pid }] } = await holder.query('SELECT pg_backend_pid() AS pid')
        const start = handoff(false)
        try {
          let waited = false
          while (!waited && Date.now() < deadline.getTime()) {
            waited = Boolean((await fixture.query(`SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))
              AND query LIKE $2`, [pid, retain ? 'SELECT m.* FROM thread_machines m%'
              : 'SELECT pg_advisory_xact_lock(hashtextextended($1,0))'])).rowCount)
            if (!waited) await new Promise(resolve => setTimeout(resolve, 20))
          }
          assert.ok(waited, 'the actual allocator passed the front check and is queued on its lock')
          await holder.query('SELECT pg_sleep(GREATEST(0,EXTRACT(EPOCH FROM $1::timestamptz-clock_timestamp()))+0.1)', [deadline])
        } finally { await holder.query('ROLLBACK'); holder.release(); assert.equal(await start, false) }
        assert.deepEqual(await read(), existing, 'no lease, operation rotation, failure, or registration after expiry')
        assert.deepEqual(await readSource(), prior, 'deadline refusal must roll back tentative adoption without mutating the prior VM')
        if (retain) {
          assert.equal((await sweep()).blocked, 1)
          assert.equal((await read()).status, 'stopped', 'read-only writeback failure is still a terminalizable queue')
        }
        return
      }
      if (mode === 'legacy-restore' || mode === 'worker-lease') {
        const lease = randomUUID(), token = randomUUID()
        await fixture.query(`UPDATE thread_machines SET "snapshotId"='codex',"templateKind"='codex',"issueId"=$2,
          "workerLeaseId"=$3,"workerLeaseUntil"=now()+interval '1 minute',epoch=epoch+1 WHERE "runId"=$1`, [executor, issueId, lease])
        if (mode === 'legacy-restore') {
          assert.equal(await recordThreadSandbox(fixture, executor, `legacy-${executor}`, lease, true), true)
          await fixture.query(`UPDATE thread_machines SET state='error',"workerLeaseId"=NULL,"workerLeaseUntil"=NULL WHERE "runId"=$1`, [executor])
          await fixture.query(`INSERT INTO run_tokens(id,"runId","userId","tokenHash","expiresAt")
            VALUES ($1,$2,$3,$4,now()+interval '1 hour')`, [token, executor, userId, `fixture-${token}`])
        }
        const before = await read()
        await expire()
        if (mode === 'legacy-restore') assert.equal(await handoff(), false)
        const result = await sweep()
        assert.deepEqual([result.blocked, result.failed], [1, 0])
        const after = await read()
        assert.deepEqual([after.status, after.state, after.operationId, after.sandboxId, after.workerLeaseId, after.finishedAt],
          ['queued', before.state, before.operationId, before.sandboxId, before.workerLeaseId, null])
        if (mode === 'legacy-restore') {
          assert.equal(after.stopRequestedAt, null)
          assert.match(after.reason, /machine may still hold the workspace/)
          assert.deepEqual(after.lifecycle, before.lifecycle)
          assert.equal((await fixture.query('SELECT "revokedAt" FROM run_tokens WHERE id=$1', [token])).rows[0].revokedAt, null)
        } else assert.ok(after.stopRequestedAt, 'real provisioning still uses its ordinary acknowledgment path')
        return
      }

      // Hold the actual committed reconciliation claim without changing the
      // stored value or funding/assigning a provider machine in a fixture.
      const claimed = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
      const observing = { query: async (statement: string, values?: unknown[]) => {
        const result = await fixture.query(statement, values)
        if (statement.includes("'reconcileId',$6::text,'reconcileUntil'") && result.rowCount === 1) {
          claimed.resolve()
          await release.promise
        }
        return result
      } } as unknown as Pool
      const asOf = Date.now() - (mode === 'claim-expired' ? 120_000 : 0)
      const observed = reconcileThreadMachine(observing, actor, executor, {
        now: () => asOf, provider: { info: async () => assert.fail('a pristine reservation has no external VM') },
      })
      try {
        await Promise.race([claimed.promise, observed.then(() => assert.fail('the stock claim did not commit'))])
        const before = await read()
        assert.deepEqual([before.status, before.state, before.snapshotId, before.sandboxId, before.workerLeaseId],
          ['queued', 'starting', 'pending', null, null])
        assert.match(before.lifecycle.reconcileId, /^[0-9a-f-]{36}$/)
        if (mode === 'owner-stop') {
          assert.deepEqual(await requestRunStop(userId, executor), { stoppedRunIds: [executor] })
          await failFactoryCloudStage(fixture, actor, executor, 'Late handoff error')
          assert.equal((await read()).explicitStopRequested, true)
        } else {
          if (mode === 'claim-active') assert.deepEqual(await handoff(), { retryAt: before.lifecycle.reconcileUntil })
          await expire()
          assert.equal(await handoff(mode !== 'claim-expired'), false, 'including a re-entry with no predecessor argument')
          const first = await sweep()
          assert.equal(first.failed, 0)
          if (mode === 'claim-active') {
            assert.deepEqual([first.deferred, first.blocked], [1, 0])
            assert.deepEqual(await read(), before, 'no premature stop or durable custody hold')
            release.resolve()
            await observed
            const next = await sweep()
            assert.deepEqual([next.deferred, next.blocked, next.failed], [0, 1, 0])
          } else assert.deepEqual([first.deferred, first.blocked], [0, 1], 'a stale outstanding callback cannot hold up the deadline')
        }
        const ended = await read()
        assert.deepEqual([ended.status, ended.state, ended.sandboxId, ended.lifecycle.reconcileId],
          ['stopped', 'ended', null, undefined])
        assert.ok(ended.finishedAt && ended.endedAt && ended.stopRequestedAt)
        assert.equal(ended.lifecycle.reconcileVersion, before.lifecycle.reconcileVersion + 1)
        release.resolve()
        await observed
        assert.deepEqual(await read(), ended, 'a released old callback cannot rewrite the stopped queue row')
        const notices = await fixture.query(`SELECT 1 FROM coordinator_events WHERE "runId"=$1 AND kind='run_finished'
          AND payload->>'stopReason'='device_lost'`, [executor])
        assert.equal(notices.rowCount, 0)
      } finally {
        release.resolve()
        await observed
      }
    }
    await t.test('ordinary approved work provisions through the real allocator within budget', () => exercise('ordinary'))
    await t.test('a real allocator waking after the deadline cannot write the startup lease', () => exercise('allocator-wait'))
    await t.test('a real passive writeback error cannot unlock late adoption or mask the deadline', () => exercise('observer-writeback'))
    await t.test('a stock owner-deleted queued Run cannot be provisioned by the native wake', () => exercise('deleted-wake'))
    await t.test('non-Factory Stop does not adopt the Factory fast path', () => exercise('non-factory-stop'))
    await t.test('a live read-only claim delays only exact terminal mutation, never admissions past expiry', () => exercise('claim-active'))
    await t.test('an outstanding stale claim cannot delay the canonical no-provider Stop', () => exercise('claim-expired'))
    await t.test('explicit Owner Stop cancels read-only bookkeeping rather than leaving a permanently queued Run', () => exercise('owner-stop'))
    await t.test('an active worker lease remains actual custody even without a sandbox ID', () => exercise('worker-lease'))
    await t.test('ordinary watchdog expiry preserves a real obtainable legacy restore and its tokens', () => exercise('legacy-restore'))
  } finally {
    restoreProvider?.()
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value
    }
    try { await dropTestDatabase(admin, database, fixture, appPool, workspacePool) }
    finally { await admin.end() }
  }
})

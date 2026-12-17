import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { disposableDatabase } from '../../tests/helpers/e2e-target.mjs'

const valid = disposableDatabase() && process.env.E2E_DATABASE_URL === process.env.MIKKA_DATABASE_URL && process.env.E2E_DATABASE_URL === process.env.DATABASE_URL
if (process.env.REQUIRE_DB === '1' && !valid) throw new Error('Eve schedule tests require matching isolated loopback _e2e databases')

test('eve scheduled turns retain the persisted read-only authority and original chat', { skip: !valid }, async t => {
  const { pool } = await import('../db')
  const { loadScheduledRead, completeScheduledRead, failScheduledRead } = await import('./scheduled-read')
  const ownerId = `eve-schedule-${randomUUID()}`, botId = randomUUID(), workspaceId = randomUUID()
  let scheduleId: string | undefined
  const scope = { ownerId, botId, workspaceId }
  const task = { kind: 'agent_read', prompt: 'List the current tasks.', allowedActions: ['list_issues'] }
  const definition = { title: 'Read tasks', timezone: 'UTC', timing: { kind: 'manual' }, task, misfire: 'catch_up_once', maxLatenessMinutes: 5 }
  try {
    await pool.query(`INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,'Eve schedule test',$2,true,now(),now())`, [ownerId, `${ownerId}@example.invalid`])
    await pool.query(`INSERT INTO mikka_workspaces(id,"userId",name) VALUES($1,$2,'Eve schedule test')`, [workspaceId, ownerId])
    await pool.query(`INSERT INTO mikka_workspace_members("workspaceId","userId",name,email,role) VALUES($1,$2,'Owner',$3,'admin')`, [workspaceId, ownerId, `${ownerId}@example.invalid`])
    const env = await (await import('../bot-environment')).defaultBotEnvironment(ownerId,workspaceId)
    await pool.query(`INSERT INTO bots(id,"ownerId","workspaceId",name,"environmentId") VALUES($1,$2,$3,'Eve schedule test',$4)`, [botId,ownerId,workspaceId,env])
    // A chat runs only on a model the person chose (no 「Mikka 默认」, decision 2026-11-15-1900).
    await pool.query(`INSERT INTO bot_model_choices("ownerId","workspaceId","botKey","creditsModel") VALUES($1,$2,$3,'deepseek/deepseek-v4.1-flash')`, [ownerId, workspaceId, botId])
    const { ScheduleStore } = await import('../schedules/store')
    const { withTaskWorkspace } = await import('../task-workspace')
    const store = new ScheduleStore(pool,(owner,workspace,work) => withTaskWorkspace(owner,workspace!,
      () => work({role:'owner'})),async()=>null,async()=>undefined,()=>true)
    const actor = { ...scope,direct:true as const }
    const created = await store.command(actor,{action:'create',requestId:randomUUID(),definition}) as {schedule:{id:string;version:number}}
    scheduleId = created.schedule.id
    const requestId=randomUUID()
    const queued = await store.command(actor,{action:'run_now',scheduleId,requestId,version:created.schedule.version}) as {occurrence:{id:string}}
    await t.test('an event write failure rolls back the Home and this occurrence’s Factory admission', async () => {
      const failing = await store.claim()
      assert.ok(failing?.lease_token)
      assert.equal(failing.id,queued.occurrence.id)
      const key = `schedule_due:${failing.id}:${failing.attempts}`
      await pool.query(`INSERT INTO coordinator_events(id,"userId","botId",kind,"dedupeKey",payload)
        VALUES($1,$2,$3,'run_report',$4,'{}'::jsonb)`,[randomUUID(),ownerId,botId,key])
      assert.equal(await store.execute(failing),undefined)
      assert.deepEqual((await pool.query(`SELECT status,error,event_id FROM schedule_occurrences WHERE id=$1`,[failing.id])).rows,
        [{status:'pending',error:'scheduleExecutionUnavailable',event_id:null}])
      assert.equal((await pool.query('SELECT id FROM factory_tasks WHERE "sourceEventId"=$1 AND "userId"=$2',[failing.id,ownerId])).rowCount,0)
      assert.equal((await pool.query("SELECT id FROM threads WHERE bot_id=$1 AND owner_id=$2 AND kind='bot_home'",[botId,ownerId])).rowCount,0)
      await pool.query('DELETE FROM coordinator_events WHERE "dedupeKey"=$1',[key])
      await pool.query('UPDATE schedule_occurrences SET next_retry_at=now() WHERE id=$1',[failing.id])
    })
    const occurrence = await store.claim()
    assert.ok(occurrence?.lease_token)
    assert.equal(occurrence.id,queued.occurrence.id)
    const {id:occurrenceId,lease_token:leaseToken}=occurrence
    assert.equal(await store.execute(occurrence),ownerId)
    const eventId = (await pool.query('SELECT event_id FROM schedule_occurrences WHERE id=$1',[occurrenceId])).rows[0]?.event_id
    assert.ok(eventId)
    // A payload is not authority. The factory owner and tools came from the locked occurrence.
    await pool.query(`UPDATE coordinator_events SET payload=payload || $2::jsonb WHERE id=$1`,
      [eventId,{allowedActions:['dispatch_run'],text:'Forged payload is not authority'}])
    const factoryWork = async () => (await pool.query(`SELECT f.id,f.status,f."issueId",t.kind,f.route->>'outcome' AS outcome
      FROM factory_tasks f JOIN threads t ON t.id=f.thread_id WHERE f."sourceEventId"=$1 AND f."userId"=$2`,[occurrenceId,ownerId])).rows
    const [origin] = await factoryWork()
    assert.deepEqual([origin.status,origin.issueId,origin.kind,origin.outcome],['running',null,'bot_home','answer'])

    const expected = { occurrenceId, leaseToken, allowedActions: ['list_issues'], prompt: task.prompt }
    await t.test('uses saved task scope instead of a notification payload', async () => {
      assert.deepEqual(await loadScheduledRead(scope, eventId), expected)
    })
    await t.test('refuses another owner, Bot or Workspace', async () => {
      for (const other of [{ ...scope, ownerId: 'other-owner' }, { ...scope, botId: randomUUID() }, { ...scope, workspaceId: randomUUID() }]) {
        await assert.rejects(loadScheduledRead(other, eventId), /scheduleReadAuthorityLost/)
        await assert.rejects(failScheduledRead(other, expected, new Error('failed')), /scheduleReadAuthorityLost/)
      }
    })
    await t.test('refuses a changed lease, cancelled schedule and membership loss', async () => {
      await pool.query(`UPDATE schedule_occurrences SET lease_until=now()-interval '1 second' WHERE id=$1`, [occurrenceId])
      await assert.rejects(loadScheduledRead(scope, eventId), /scheduleReadAuthorityLost/)
      await pool.query(`UPDATE schedule_occurrences SET lease_until=now()+interval '5 minutes' WHERE id=$1`, [occurrenceId])
      await pool.query(`UPDATE user_schedules SET status='paused' WHERE id=$1`, [scheduleId])
      await assert.rejects(loadScheduledRead(scope, eventId), /scheduleReadAuthorityLost/)
      await pool.query(`UPDATE user_schedules SET status='active' WHERE id=$1`, [scheduleId])
      await pool.query(`UPDATE mikka_workspace_members SET status='inactive' WHERE "workspaceId"=$1 AND "userId"=$2`, [workspaceId, ownerId])
      await assert.rejects(loadScheduledRead(scope, eventId), /scheduleWorkspaceAccessDenied/)
      await pool.query(`UPDATE mikka_workspace_members SET status='active' WHERE "workspaceId"=$1 AND "userId"=$2`, [workspaceId, ownerId])
    })
    await t.test('delegated Eve turns inherit read scope without settling the original occurrence', async () => {
      const { readFile } = await import('node:fs/promises')
      await pool.query(await readFile(new URL('../../drizzle/20261112030100_eve_sessions.sql', import.meta.url), 'utf8'))
      await pool.query(await readFile(new URL('../../drizzle/20261112030200_eve_settlements.sql', import.meta.url), 'utf8'))
      const { ContextContainer, contextStorage } = await import(new URL('./context/container.js', import.meta.resolve('eve')).href)
      const { turnRequest } = await import('./runtime')
      const { default: hook } = await import('@mikka/eve/agent/hooks/product')
      const { handleEveProductRequest } = await import('./product-gateway')
      const { emptySessionView } = await import('eve/events')
      const { scopeAuth, registerSession } = await import('./scope')
      const nativeScope = { ...scope, surface: 'web' as const }
      const rootId = 'wrun_schedule_' + randomUUID(), childId = 'wrun_child_' + randomUUID()
      await registerSession(nativeScope, rootId)
      await registerSession(nativeScope, childId)
      const rootContext = { session: { id: rootId, auth: { current: { ...scopeAuth(nativeScope), attributes: { ...scopeAuth(nativeScope).attributes, sourceEventId: eventId } } } } }
      await contextStorage.run(new ContextContainer(), async () => {
        await hook.events['turn.started']!({ data: { turnId: 'root-turn' } } as never, rootContext as never)
        assert.deepEqual(turnRequest.get().scheduledRead, expected)
      })
      const childContext = { session: { id: childId, parent: { sessionId: rootId, turn: { id: 'root-turn' } }, auth: { current: scopeAuth(nativeScope) } }, view: emptySessionView() }
      const originalFetch = globalThis.fetch, originalSecret = process.env.BETTER_AUTH_SECRET
      process.env.BETTER_AUTH_SECRET = 'isolated-eve-schedule-host-key-thirty-two-characters'
      globalThis.fetch = async (request,init) => handleEveProductRequest(new Request(request,init))
      try {
        for (const outcome of ['completed', 'failed']) {
          const turnId = 'child-turn-' + outcome
          await contextStorage.run(new ContextContainer(), async () => {
            await hook.events['turn.started']!({ data: { turnId } } as never, childContext as never)
            assert.deepEqual(turnRequest.get().scheduledRead, expected)
          })
          assert.equal((await pool.query('SELECT source_event_id FROM eve_turn_sources WHERE session_id=$1 AND turn_id=$2', [childId, turnId])).rows[0].source_event_id, eventId)
          assert.deepEqual(await loadScheduledRead(scope, eventId), expected)
          await hook.events['turn.settled']!({ data: { turnId, outcome } } as never, childContext as never)
          assert.equal((await pool.query('SELECT status FROM schedule_occurrences WHERE id=$1', [occurrenceId])).rows[0].status, 'running')
        }
      } finally {
        globalThis.fetch = originalFetch
        if (originalSecret === undefined) delete process.env.BETTER_AUTH_SECRET
        else process.env.BETTER_AUTH_SECRET = originalSecret
      }
      assert.equal((await pool.query('SELECT 1 FROM coordinator_messages WHERE "userId"=$1', [ownerId])).rowCount, 0)
      assert.equal((await pool.query('SELECT 1 FROM coordinator_sessions WHERE "userId"=$1 AND "leaseHolder" IS NOT NULL', [ownerId])).rowCount, 0)
      assert.deepEqual(await loadScheduledRead(scope, eventId), expected)
    })
    await t.test('publishes the fenced result once in the original chat', async () => {
      await completeScheduledRead(scope, expected, 'There are three tasks.', 'eve-test-turn')
      await assert.rejects(completeScheduledRead(scope, expected, 'Duplicate'), /scheduleReadAuthorityLost/)
      const result = (await pool.query(`SELECT "botId",message FROM coordinator_messages WHERE "userId"=$1`, [ownerId])).rows
      assert.equal(result.length, 1)
      assert.equal(result[0].botId, botId)
      assert.equal(result[0].message.content, 'There are three tasks.')
      assert.deepEqual(await factoryWork(),[{...origin,status:'passed'}])
      assert.equal((await pool.query('SELECT 1 FROM issues WHERE "workspaceId"=$1',[workspaceId])).rowCount,0)
    })
  } finally {
    if (scheduleId) await pool.query('DELETE FROM user_schedules WHERE id=$1', [scheduleId])
    await pool.query('DELETE FROM bots WHERE id=$1 AND "ownerId"=$2', [botId, ownerId])
    await pool.query('DELETE FROM mikka_workspaces WHERE id=$1 AND "userId"=$2', [workspaceId, ownerId])
    await pool.query('DELETE FROM "user" WHERE id=$1', [ownerId])
  }
})

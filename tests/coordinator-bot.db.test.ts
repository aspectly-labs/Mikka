// The Coordinator is an ordinary bot row (lib/coordinator/coordinator-bot.ts).
// Real PostgreSQL: older unattributed chat/history moves onto that row once,
// safely twice; admitted executions retain their frozen null-Bot authority.
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import type { PoolClient } from 'pg'
import type { ModelMessage } from 'ai'
import { measured } from './helpers/read-metrics'
import { normalizeRepository } from '@mikka/protocol/repository'
import { dbUrl, seedAgent, seedBot, seedIssue, seedPersonalWorkspace, seedRun, seedUser, seedWorkspace, updateMemberAs } from './support/workspace-admin-db'
import { ALLOWED_MODEL, seedAllowedModel } from './support/allowed-model'
import { connectGitHub, githubAppStub } from './support/github-app-stub'
import { gatewayCatalog } from './support/gateway-catalog'
import { historicalTrust, launchSummary } from './fixtures/coordinator-summaries'
import { isolateCoordinatorWakes } from './support/coordinator-wake'

const SECRET = 'isolated-ci-coordinator-backfill-fixture-key-0000'


test('recording an attention decision reads the brief and still rechecks handed state after the model call', { skip: !dbUrl }, async t => {
  const { pool, createRequestDatabaseScope } = await import('../lib/db')
  const { recordDecision } = await import('../lib/attention/store')
  const fixture = createRequestDatabaseScope(dbUrl!)
  const owner = 'attention-decision-' + randomUUID(), id = randomUUID()
  const run = () => fixture.run(async () => {
    await pool.query('INSERT INTO attention_settings("userId",enabled) VALUES($1,false)', [owner])
    await pool.query(`INSERT INTO attention_matters(id,"userId","matterKey",source,title,level,state,assessment,evidence)
      VALUES($1,$2,$3,'gmail','Review','normal','handed','{}','{}')`, [id, owner, id])
    let calls = 0
    const notify = async () => measured(() => recordDecision(owner, { matterId: id, decision: 'notify' }, new Date(), async () => {
      calls++
      return new Map([['interruptNow', { type: 'predicate', name: 'interruptNow', probability: 1 }]])
    }))
    const small = await notify()
    assert.deepEqual(small.value, { ok: true, state: 'notified' })
    const payload = JSON.stringify({ detail: 'x'.repeat(32 * 1024) })
    await pool.query(`UPDATE attention_matters SET state='handed',assessment=$2,evidence=$2 WHERE id=$1`, [id, payload])
    const large = await notify()
    assert.deepEqual(large.value, small.value)
    assert.equal(calls, 2)
    assert.equal((await pool.query(`SELECT count(*)::int n FROM attention_log WHERE "userId"=$1 AND action='notify'`, [owner])).rows[0].n, 2)
    await pool.query("UPDATE attention_matters SET state='handed' WHERE id=$1", [id])
    const raced = await recordDecision(owner, { matterId: id, decision: 'notify' }, new Date(), async () => {
      await pool.query("UPDATE attention_matters SET state='quiet' WHERE id=$1", [id])
      return null
    })
    assert.deepEqual(raced, { error: 'matterNotInHand' })
    t.diagnostic(JSON.stringify({ smallResultBytes: small.resultBytes, largeResultBytes: large.resultBytes, largeSocketBytes: large.bytes }))
    assert.ok(large.resultBytes < small.resultBytes + 1024, 'the decision must not transport stored evidence or assessment')
  })
  try { await run() } finally {
    try { await fixture.run(async () => {
      await pool.query('DELETE FROM attention_log WHERE "userId"=$1', [owner])
      await pool.query('DELETE FROM attention_matters WHERE id=$1', [id])
      await pool.query('DELETE FROM attention_settings WHERE "userId"=$1', [owner])
    }) } finally { await fixture.close() }
  }
})

test('the Coordinator is an ordinary bot row', { skip: !dbUrl }, async t => {
  const previousSecret = process.env.BETTER_AUTH_SECRET
  process.env.BETTER_AUTH_SECRET = SECRET
  const wakes = await isolateCoordinatorWakes(t)
  const { Pool } = await import('pg')
  const pool = new Pool({ connectionString: dbUrl, max: 4 })
  const { pool: appPool } = await import('../lib/db')
  const { workspaceDb, workspacePool } = await import('../lib/workspace-db')
  const { withFactoryBackgroundWorkspace } = await import('../lib/factory/background-workspace')
  const { observePoolCommits } = await import('../lib/db/commit-effects')
  observePoolCommits(pool)
  const bots = await import('../lib/coordinator/coordinator-bot')
  const store = await import('@/tests/support/legacy-coordinator-store')
  const { rescopeSummary } = await import('../lib/coordinator/message-safety')
  const { promptMessages } = await import('../lib/coordinator/context')
  const { factoryStore } = await import('../lib/factory/server')
  const users: string[] = []
  t.after(async () => {
    await wakes.flush()
    if (previousSecret === undefined) delete process.env.BETTER_AUTH_SECRET
    else process.env.BETTER_AUTH_SECRET = previousSecret
    for (const statement of [
      'DELETE FROM coordinator_messages WHERE "userId" = ANY($1)', 'DELETE FROM coordinator_sessions WHERE "userId" = ANY($1)',
      'DELETE FROM factory_tasks WHERE "userId" = ANY($1)',
      'DELETE FROM byos_native_runs WHERE "runId" IN (SELECT id FROM agent_runs WHERE "userId" = ANY($1))',
      'DELETE FROM computer_run_bindings WHERE "ownerId" = ANY($1)',
      'DELETE FROM coordinator_events WHERE "userId" = ANY($1)', 'DELETE FROM agent_runs WHERE "userId" = ANY($1)',
      'DELETE FROM agents WHERE "userId" = ANY($1)', 'DELETE FROM issues WHERE "userId" = ANY($1)',
      'DELETE FROM devices WHERE "ownerId" = ANY($1)',
      'DELETE FROM model_order_entries WHERE "ownerId" = ANY($1)', 'DELETE FROM model_order_settings WHERE "ownerId" = ANY($1)',
      'DELETE FROM byos_bindings WHERE "ownerId" = ANY($1)', 'DELETE FROM byos_connections WHERE "ownerId" = ANY($1)',
      'DELETE FROM repository_settings WHERE "userId" = ANY($1)', 'DELETE FROM github_repository_installations WHERE "userId" = ANY($1)',
      'DELETE FROM account WHERE "userId" = ANY($1)',
      'DELETE FROM bot_model_choices WHERE "ownerId" = ANY($1)', 'DELETE FROM chat_preferences WHERE "userId" = ANY($1)',
      'DELETE FROM user_schedules WHERE owner_id = ANY($1)', 'DELETE FROM agent_kit_heads WHERE owner_id = ANY($1)',
      'DELETE FROM coordinator_bots WHERE "ownerId" = ANY($1)', 'DELETE FROM bot_desktops WHERE "ownerId" = ANY($1)', 'DELETE FROM bots WHERE "ownerId" = ANY($1)',
      'DELETE FROM mikka_team_members WHERE "userId" = ANY($1)', 'DELETE FROM mikka_teams WHERE "workspaceId" IN (SELECT id FROM mikka_workspaces WHERE "userId" = ANY($1))',
      'DELETE FROM mikka_workspace_members WHERE "userId" = ANY($1)', 'DELETE FROM mikka_workspaces WHERE "userId" = ANY($1)',
      'DELETE FROM "user" WHERE id = ANY($1)',
    ]) await pool.query(statement, [users])
    await Promise.all([pool.end(), appPool.end(), workspacePool.end()])
  })
  const person = async (label: string) => {
    const id = await seedUser(pool, label)
    users.push(id)
    const workspaceId = await seedPersonalWorkspace(pool, id)
    return { id, workspaceId }
  }
  await t.test('personal Workspace and active membership use the Workspace database transaction', async () => {
    const p = await person('coordinator-workspace-target')
    const visible = randomUUID()
    // Only the leased Workspace connection can see these temporary directory tables.
    // The application pool still has the original active personal Workspace for this owner.
    await workspaceDb.transaction(async () => {
      await workspacePool.query('CREATE TEMP TABLE mikka_workspaces(id uuid, "userId" text, kind text) ON COMMIT DROP')
      await workspacePool.query('CREATE TEMP TABLE mikka_workspace_members("workspaceId" uuid, "userId" text, status text) ON COMMIT DROP')
      await workspacePool.query("INSERT INTO mikka_workspaces VALUES ($1,$2,'personal')", [visible, p.id])
      await workspacePool.query("INSERT INTO mikka_workspace_members VALUES ($1,$2,'active')", [visible, p.id])
      assert.equal(await bots.personalWorkspaceId(p.id), visible)
      await assert.rejects(bots.coordinatorBot(p.id, p.workspaceId, { backfill: false }), /workspaceAccessDenied/)
    })
    assert.equal(await bots.personalWorkspaceId(p.id), p.workspaceId)
    const verified = await bots.coordinatorBot(p.id, p.workspaceId, { backfill: false })
    assert.ok((await appPool.query('SELECT 1 FROM coordinator_bots WHERE "ownerId"=$1 AND "botId"=$2', [p.id, verified.botId])).rowCount)
  })
  const messageRows = (userId: string) => pool.query<{ botId: string | null; position: number; text: string }>(
    `SELECT "botId",position,message->>'content' AS text FROM coordinator_messages WHERE "userId"=$1 ORDER BY "botId" NULLS FIRST,position`, [userId])
  const sourceEvent = async (userId: string, payload: Record<string, unknown> = { text: 'Synthetic owner request' }) => {
    const id = randomUUID()
    await pool.query(`INSERT INTO coordinator_events(id,"userId",kind,"dedupeKey",payload,"deliveredAt") VALUES($1,$2,'user_message',$3,$4,now())`, [id, userId, `backfill:${id}`, JSON.stringify(payload)])
    return id
  }
  const route = (userId: string, issueId: string, sourceEventId: string, tx?: PoolClient) => factoryStore.route(userId, {
    issueId, sourceEventId, eventId: randomUUID(), rationale: 'Synthetic backfill scope regression',
  }, tx)
  const waitBlockedBy = async (pid: number) => {
    for (let attempt = 0; attempt < 300; attempt++) {
      if ((await pool.query('SELECT exists(SELECT 1 FROM pg_stat_activity WHERE $1::int=any(pg_blocking_pids(pid))) AS blocked', [pid])).rows[0].blocked) return
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.fail('the real competing transaction must wait for the held source event')
  }
  // Pause a real migration between SQL statements; every lock/update still
  // executes against PostgreSQL, on a separate connection from the writer.
  const pausedBackfill = async (userId: string, coordinator: { botId: string; workspaceId: string }, after: string, allowEarlyDeferral = false) => {
    const tx = await pool.connect()
    const pid = Number((await tx.query('SELECT pg_backend_pid() AS pid')).rows[0].pid)
    let entered!: () => void, resume!: () => void
    const reached = new Promise<void>(resolve => { entered = resolve })
    const held = new Promise<void>(resolve => { resume = resolve })
    const originalQuery = tx.query, release = tx.release, query = tx.query.bind(tx)
    tx.query = (async (text: string, values?: unknown[]) => {
      const result = await query(text, values)
      if (text.startsWith(after)) { entered(); await held }
      return result
    }) as PoolClient['query']
    tx.release = () => { tx.query = originalQuery; tx.release = release; release.call(tx) }
    const result = bots.backfillCoordinatorChat({ connect: async () => tx } as Pick<import('pg').Pool, 'connect'>, userId, coordinator)
    // Observe rejections immediately while the assertion waits for a lock.
    const settled = result.then(() => null, error => error as Error)
    if (!allowEarlyDeferral) await Promise.race([reached, result.then(() => { throw new Error('backfill did not reach its pause') })])
    return { pid, resume, settled, reached }
  }

  // Count actual pool queries and statements on explicit migration transactions.
  // pg.Pool.query's callback-style checkout is part of that one query, not an
  // additional SQL statement or an explicit migration connection.
  // Live notifications from earlier bot creation also use appPool. Count
  // only the async call tree of the backfill currently being measured.
  const measuring = new AsyncLocalStorage<string[]>()
  const observeCoordinatorCall = async (
    ownerId: string,
    workspaceId: string,
    afterPersonalRead?: (row: Record<string, unknown> | undefined) => Promise<void>,
  ) => {
    const statements: string[] = []
    const personalReads: Array<Record<string, unknown> | undefined> = []
    let transactions = 0
    const originalQuery = appPool.query, query = appPool.query.bind(appPool)
    const originalConnect = appPool.connect
    appPool.query = (async (text: string, values?: unknown[]) => {
      if (measuring.getStore() !== statements) return query(text, values)
      const statement = typeof text === 'string' ? text : (text as unknown as { text: string }).text
      statements.push(statement)
      const result = await query(text, values)
      if (statement.includes('FROM coordinator_bots c') && statement.includes('AS "legacyWork"')) {
        personalReads.push(result.rows[0] && { ...result.rows[0] })
        await afterPersonalRead?.(result.rows[0])
      }
      return result
    }) as typeof appPool.query
    appPool.connect = ((callback?: unknown) => {
      if (callback) return Reflect.apply(originalConnect, appPool, [callback])
      if (measuring.getStore() !== statements) return Reflect.apply(originalConnect, appPool, [])
      transactions++
      return Reflect.apply(originalConnect, appPool, []).then((client: PoolClient) => {
        const originalClientQuery = client.query, clientQuery = client.query.bind(client), release = client.release
        client.query = (async (text: string, values?: unknown[]) => {
          statements.push(typeof text === 'string' ? text : (text as unknown as { text: string }).text)
          return clientQuery(text, values)
        }) as PoolClient['query']
        client.release = () => { client.query = originalClientQuery; client.release = release; release.call(client) }
        return client
      })
    }) as typeof appPool.connect
    try {
      const bot = await measuring.run(statements, () => bots.coordinatorBot(ownerId, workspaceId))
      return { bot, statements, personalReads, transactions }
    } finally { appPool.query = originalQuery; appPool.connect = originalConnect }
  }


  for (const workspaceKind of ['Personal', 'Team']) await t.test(
    `an empty explicit ${workspaceKind} Coordinator uses one Personal read`,
    async () => {
      const p = await person(`empty-${workspaceKind.toLowerCase()}`)
      const personal = await bots.coordinatorBot(p.id, p.workspaceId, { backfill: false })
      const workspaceId = workspaceKind === 'Personal' ? p.workspaceId : (await seedWorkspace(pool, p.id, [{ userId: p.id, role: 'admin' }])).id
      const target = await bots.coordinatorBot(p.id, workspaceId, { backfill: false })
      const observed = await observeCoordinatorCall(p.id, workspaceId)
      assert.equal(observed.statements.length, 2, 'one current Bot read plus one historical ownership probe')
      assert.equal(observed.transactions, 0, 'an authoritative empty read needs no migration connection')
      assert.equal(observed.personalReads[0]?.legacyWork, false)
      assert.deepEqual(observed.bot, target)
      assert.equal((await pool.query('SELECT "botId" FROM coordinator_bots WHERE "ownerId"=$1 AND "workspaceId"=$2', [p.id, p.workspaceId])).rows[0].botId, personal.botId)
      assert.equal((await observeCoordinatorCall(p.id, workspaceId)).statements.length, 1, 'only current routing is read; a fresh backfill is not repeated')
    },
  )

  await t.test('a retained copied agent head still permits the empty Personal read', async () => {
    const p = await person('empty-copied-head')
    const coordinator = await bots.coordinatorBot(p.id, p.workspaceId, { backfill: false })
    const oldPolicy = { permissions: { git_push: 'deny' } }, currentPolicy = { permissions: { git_push: 'ask' } }
    await pool.query(`INSERT INTO agent_kit_heads (owner_id,bot_key,bot_id,workspace_id,cli_run_policy)
      VALUES ($1,'coordinator',NULL,NULL,$4),($1,$2,$6,$3,$5)`, [p.id, coordinator.botId, p.workspaceId, oldPolicy, currentPolicy, coordinator.botId])
    const heads = () => pool.query('SELECT bot_key,active_version,cli_run_policy FROM agent_kit_heads WHERE owner_id=$1 ORDER BY bot_key', [p.id]).then(result => result.rows)
    const before = await heads()
    const observed = await observeCoordinatorCall(p.id, p.workspaceId)
    assert.equal(observed.statements.length, 2, 'one current Bot read plus one historical ownership probe')
    assert.equal(observed.transactions, 0)
    assert.deepEqual(await heads(), before, 'the old history and the current head and policies remain unchanged')
  })


  for (const family of [
    'coordinator_messages', 'coordinator_sessions', 'coordinator_events', 'agent_runs', 'factory_tasks',
    'bot_model_choices', 'chat_preferences', 'user_schedules', 'suggestions', 'pending_actions', 'agent_kit_heads',
  ]) await t.test(`an explicit Team read retains the real migration for legacy ${family}`, async st => {
    const p = await person(`probe-${family}`)
    const personal = await bots.coordinatorBot(p.id, p.workspaceId, { backfill: false })
    const team = await seedWorkspace(pool, p.id, [{ userId: p.id, role: 'admin' }])
    const target = await bots.coordinatorBot(p.id, team.id, { backfill: false })
    const id = randomUUID()
    let statement = '', values: unknown[] = [id]
    let expected: string | null = personal.botId
    switch (family) {
      case 'coordinator_messages':
        await pool.query(`INSERT INTO coordinator_messages (id,"userId",position,message) VALUES ($1,$2,1,'{"role":"user","content":"single legacy source"}')`, [id, p.id])
        statement = 'SELECT "botId" AS value FROM coordinator_messages WHERE id=$1'
        break
      case 'coordinator_sessions':
        await pool.query(`INSERT INTO coordinator_sessions ("userId",memory) VALUES ($1,'single legacy memory')`, [p.id])
        statement = 'SELECT "botId" AS value FROM coordinator_sessions WHERE "userId"=$1'
        values = [p.id]
        break
      case 'coordinator_events':
        values = [await sourceEvent(p.id)]
        statement = 'SELECT "botId" AS value FROM coordinator_events WHERE id=$1'
        break
      case 'agent_runs':
        values = [await seedRun(pool, { userId: p.id, agentId: await seedAgent(pool, p.id), issueId: await seedIssue(pool, p.id), botId: null })]
        statement = 'SELECT "botId" AS value FROM agent_runs WHERE id=$1'
        break
      case 'factory_tasks': {
        const event = await sourceEvent(p.id)
        await pool.query('UPDATE coordinator_events SET "botId"=$2 WHERE id=$1', [event, personal.botId])
        await pool.query(`WITH task AS (
          INSERT INTO factory_tasks (id,"userId","issueId","sourceEventId","workspaceId",route,stage,status,"attemptId",reason)
          VALUES ($1,$2,$3,$4,$5,'{}','execute','running',$6,'Single legacy task fixture') RETURNING id)
          INSERT INTO factory_attempts (id,"taskId",stage,status,ordinal,position,reason)
          SELECT $6,id,'execute','running',1,1,'Single legacy task fixture' FROM task`,
        [id, p.id, await seedIssue(pool, p.id), event, p.workspaceId, randomUUID()])
        statement = 'SELECT "botId" AS value FROM factory_tasks WHERE id=$1'
        // A source already outside the captured null-Bot family retains the task.
        // Its existence must still choose the original conservative transaction.
        expected = null
        break
      }
      case 'bot_model_choices':
        await pool.query(`INSERT INTO bot_model_choices ("ownerId","workspaceId","botKey","bindingId")
          VALUES ($1,$2,'coordinator',NULL),($1,$3,'coordinator',NULL)`, [p.id, p.workspaceId, team.id])
        statement = 'SELECT "botKey" AS value FROM bot_model_choices WHERE "ownerId"=$1 AND "workspaceId"=$2'
        values = [p.id, p.workspaceId]
        break
      case 'chat_preferences':
        await pool.query(`INSERT INTO chat_preferences ("userId","chatKey",muted) VALUES ($1,'coordinator',true)`, [p.id])
        statement = 'SELECT "chatKey" AS value FROM chat_preferences WHERE "userId"=$1'
        values = [p.id]
        break
      case 'user_schedules': {
        const event = await sourceEvent(p.id)
        await pool.query('UPDATE coordinator_events SET "botId"=$2 WHERE id=$1', [event, personal.botId])
        const definition = { title: 'Legacy schedule', timezone: 'UTC', timing: { kind: 'once', at: '2030-01-01T09:00:00Z' }, task: { kind: 'reminder', text: 'x' }, misfire: 'skip', maxLatenessMinutes: 60 }
        await pool.query(`INSERT INTO user_schedules (id,owner_id,workspace_id,bot_id,source_event_id,request_id,definition,request_definition,status,next_at)
          VALUES ($1,$2,NULL,NULL,$3,$4,$5,$5,'active','2030-01-01T09:00:00Z')`, [id, p.id, event, randomUUID(), definition])
        statement = 'SELECT bot_id AS value FROM user_schedules WHERE id=$1'
        break
      }
      case 'suggestions':
        st.after(() => pool.query('DELETE FROM suggestions WHERE id=$1', [id]))
        await pool.query(`INSERT INTO suggestions (id,"userId",source,"externalId",action,title,shown,"decidedBy","occurredAt")
          VALUES ($1,$2,'github',$3,'read','Legacy suggestion',false,'rule',now())`, [id, p.id, id])
        statement = 'SELECT "botId" AS value FROM suggestions WHERE id=$1'
        break
      case 'pending_actions':
        st.after(() => pool.query('DELETE FROM pending_actions WHERE id=$1', [id]))
        await pool.query(`INSERT INTO pending_actions (id,"userId",action,input) VALUES ($1,$2,'fixture','{}')`, [id, p.id])
        statement = 'SELECT "botId" AS value FROM pending_actions WHERE id=$1'
        break
      case 'agent_kit_heads':
        await pool.query(`INSERT INTO agent_kit_heads (owner_id,bot_key,bot_id,workspace_id,cli_run_policy)
          VALUES ($1,'coordinator',NULL,NULL,'{"permissions":{"git_push":"deny"}}')`, [p.id])
        statement = 'SELECT bot_id AS value FROM agent_kit_heads WHERE owner_id=$1 AND bot_key=$2'
        values = [p.id, personal.botId]
        break
    }
    const observed = await observeCoordinatorCall(p.id, team.id)
    assert.deepEqual(observed.bot, target, 'the selected workspace keeps its own Coordinator')
    assert.equal(observed.personalReads.length, 1, 'probe the authorized Personal coordinator once')
    assert.equal(observed.transactions, 1, 'legacy work takes the original transaction')
    assert.ok(observed.statements.includes('BEGIN') && observed.statements.includes('COMMIT'))
    assert.deepEqual((await pool.query(statement, values)).rows, [{ value: expected }])
    if (family === 'bot_model_choices') {
      assert.deepEqual((await pool.query('SELECT "botKey" FROM bot_model_choices WHERE "ownerId"=$1 AND "workspaceId"=$2', [p.id, team.id])).rows,
        [{ botKey: 'coordinator' }], 'only the Personal model choice belongs to the legacy migration')
    }
    if (family === 'agent_kit_heads') {
      const denied = { permissions: { git_push: 'deny' } }
      const heads = (await pool.query('SELECT bot_key,cli_run_policy FROM agent_kit_heads WHERE owner_id=$1', [p.id])).rows
      assert.deepEqual(Object.fromEntries(heads.map(row => [row.bot_key, row.cli_run_policy])), {
        coordinator: denied, [personal.botId]: {},
      }, 'retain the old history and keep the new Bot free of a permission layer')
      const policies = await pool.query('SELECT "workspaceId",cli_run_policy FROM workspace_computer_policies WHERE "workspaceId"=ANY($1::uuid[])', [[p.workspaceId, team.id]])
      assert.deepEqual(policies.rows.find(row => row.workspaceId === p.workspaceId)?.cli_run_policy, denied)
      assert.equal(policies.rows.find(row => row.workspaceId === team.id)?.cli_run_policy?.permissions?.git_push, undefined)
    }
  })


  for (const hasPersonal of [false, true]) await t.test(
    hasPersonal ? 'a missing Personal Coordinator still follows the original creation path' : 'a missing Personal workspace reuses the unsuccessful lookup',
    async () => {
      const id = await seedUser(pool, hasPersonal ? 'probe-missing-bot' : 'probe-missing-home')
      users.push(id)
      if (hasPersonal) await seedPersonalWorkspace(pool, id)
      const team = await seedWorkspace(pool, id, [{ userId: id, role: 'admin' }])
      const target = await bots.coordinatorBot(id, team.id, { backfill: false })
      const observed = await observeCoordinatorCall(id, team.id)
      assert.deepEqual(observed.bot, target)
      assert.equal(observed.personalReads.length, hasPersonal ? 1 : 0, 'only an authorized Personal workspace reaches the application probe')
      const personal = (await pool.query(`SELECT w.id,c."botId" FROM mikka_workspaces w
        JOIN coordinator_bots c ON c."workspaceId"=w.id AND c."ownerId"=$1
        JOIN mikka_workspace_members m ON m."workspaceId"=w.id AND m."userId"=$1 AND m.status='active'
        WHERE w."userId"=$1 AND w.kind='personal'`, [id])).rows
      assert.equal(personal.length, 1)
      assert.ok(personal[0].botId && personal[0].botId !== target.botId)
      assert.ok(observed.statements.includes('BEGIN') && observed.statements.includes('COMMIT'), 'creation still completes the original migration')
    },
  )

  await t.test('only a boolean false Personal observation can skip the migration', async () => {
    for (const value of [null, undefined, 'false', 0]) {
      const p = await person('probe-incomplete')
      await bots.coordinatorBot(p.id, p.workspaceId, { backfill: false })
      const observed = await observeCoordinatorCall(p.id, p.workspaceId, async row => {
        assert.ok(row)
        row.legacyWork = value
      })
      assert.equal(observed.transactions, 1, `an indeterminate observation (${String(value)}) must retain the transaction`)
      assert.ok(observed.statements.includes('BEGIN') && observed.statements.includes('COMMIT'))
    }
  })

  await t.test('a failed Personal observation is retried on the next read', async () => {
    const p = await person('probe-failed-read')
    const coordinator = await bots.coordinatorBot(p.id, p.workspaceId, { backfill: false })
    const failed = await observeCoordinatorCall(p.id, p.workspaceId, async () => {
      throw Object.assign(new Error('Synthetic failure after the real database read'), { code: '57014' })
    })
    assert.deepEqual(failed.bot, coordinator)
    assert.equal(failed.transactions, 0)
    const retried = await observeCoordinatorCall(p.id, p.workspaceId)
    assert.equal(retried.personalReads.length, 1, 'a failed observation never marks the backfill fresh')
    assert.deepEqual(retried.bot, coordinator)
  })

  await t.test('an inactive Personal member cannot certify an empty backfill', async () => {
    const p = await person('probe-inactive-personal')
    const personal = await bots.coordinatorBot(p.id, p.workspaceId, { backfill: false })
    const team = await seedWorkspace(pool, p.id, [{ userId: p.id, role: 'admin' }])
    const target = await bots.coordinatorBot(p.id, team.id, { backfill: false })
    await pool.query(`UPDATE mikka_workspace_members SET status='suspended' WHERE "workspaceId"=$1 AND "userId"=$2`, [p.workspaceId, p.id])
    const denied = await observeCoordinatorCall(p.id, team.id)
    assert.deepEqual(denied.bot, target)
    assert.equal(denied.personalReads.length, 0, 'denied Workspace authority cannot reach an application observation')
    assert.equal(denied.transactions, 0)
    assert.equal((await pool.query('SELECT status FROM mikka_workspace_members WHERE "workspaceId"=$1 AND "userId"=$2', [p.workspaceId, p.id])).rows[0].status, 'suspended')
    await pool.query(`UPDATE mikka_workspace_members SET status='active' WHERE "workspaceId"=$1 AND "userId"=$2`, [p.workspaceId, p.id])
    await pool.query(`INSERT INTO coordinator_messages (id,"userId",position,message) VALUES ($1,$2,1,'{"role":"user","content":"after access restored"}')`, [randomUUID(), p.id])
    const retried = await observeCoordinatorCall(p.id, team.id)
    assert.equal(retried.transactions, 1, 'denied Personal access must not mark the backfill fresh')
    assert.deepEqual((await messageRows(p.id)).rows.map(row => row.botId), [personal.botId])
  })

  await t.test('busy chat locks retain the full migration and the next-read retry', async () => {
    const p = await person('probe-busy')
    const personal = await bots.coordinatorBot(p.id, p.workspaceId, { backfill: false })
    await pool.query(`INSERT INTO coordinator_messages (id,"userId",position,message) VALUES ($1,$2,1,'{"role":"user","content":"locked legacy chat"}')`, [randomUUID(), p.id])
    const writer = await pool.connect()
    try {
      await writer.query('BEGIN')
      await writer.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`bot-chat:${p.id}:coordinator`])
      const deferred = await observeCoordinatorCall(p.id, p.workspaceId)
      assert.equal(deferred.transactions, 1)
      assert.ok(deferred.statements.includes('ROLLBACK'))
      assert.deepEqual((await messageRows(p.id)).rows.map(row => row.botId), [null])
    } finally { await writer.query('ROLLBACK'); writer.release() }
    const retried = await observeCoordinatorCall(p.id, p.workspaceId)
    assert.equal(retried.transactions, 1, 'a lock deferral must not mark the backfill fresh')
    assert.ok(retried.statements.includes('COMMIT'))
    assert.deepEqual((await messageRows(p.id)).rows.map(row => row.botId), [personal.botId])
  })


  await t.test('legacy rows committed after an empty read wait for the original next pass', async st => {
    const p = await person('probe-late-commit')
    const personal = await bots.coordinatorBot(p.id, p.workspaceId, { backfill: false })
    const agentId = await seedAgent(pool, p.id), issueId = await seedIssue(pool, p.id)
    const eventId = randomUUID(), runId = randomUUID(), taskId = randomUUID(), attemptId = randomUUID(), messageId = randomUUID()
    let now = Date.now()
    const clock = st.mock.method(Date, 'now', () => now)
    const scopes = async () => Promise.all([
      pool.query('SELECT "botId" FROM coordinator_messages WHERE id=$1', [messageId]),
      pool.query('SELECT "botId" FROM coordinator_sessions WHERE "userId"=$1', [p.id]),
      pool.query('SELECT "botId" FROM coordinator_events WHERE id=$1', [eventId]),
      pool.query('SELECT "botId" FROM agent_runs WHERE id=$1', [runId]),
      pool.query('SELECT "botId" FROM factory_tasks WHERE id=$1', [taskId]),
    ]).then(results => results.map(result => result.rows))
    try {
      const observed = await observeCoordinatorCall(p.id, p.workspaceId, async row => {
        assert.equal(row?.botId, personal.botId)
        const writer = await pool.connect()
        try {
          await writer.query('BEGIN')
          await writer.query(`INSERT INTO coordinator_messages (id,"userId",position,message)
            VALUES ($1,$2,1,'{"role":"user","content":"late legacy family"}')`, [messageId, p.id])
          await writer.query(`INSERT INTO coordinator_sessions ("userId",memory) VALUES ($1,'late legacy memory')`, [p.id])
          await writer.query(`INSERT INTO coordinator_events (id,"userId",kind,"dedupeKey",payload,"deliveredAt")
            VALUES ($1,$2,'user_message',$3,'{}',now())`, [eventId, p.id, `late-family:${eventId}`])
          await writer.query(`INSERT INTO agent_runs (id,"userId","agentId","workspaceId","issueId",status)
            VALUES ($1,$2,$3,$4,$5,'succeeded')`, [runId, p.id, agentId, p.workspaceId, issueId])
          await writer.query(`INSERT INTO factory_tasks (id,"userId","issueId","sourceEventId","workspaceId",route,stage,status,"attemptId",reason)
            VALUES ($1,$2,$3,$4,$5,'{}','execute','running',$6,'Late legacy family fixture')`, [taskId, p.id, issueId, eventId, p.workspaceId, attemptId])
          await writer.query(`INSERT INTO factory_attempts (id,"taskId",stage,status,ordinal,position,"runId",reason)
            VALUES ($1,$2,'execute','running',1,1,$3,'Late legacy family fixture')`, [attemptId, taskId, runId])
          await writer.query('COMMIT')
        } catch (error) { await writer.query('ROLLBACK'); throw error }
        finally { writer.release() }
      })
      assert.equal(observed.statements.length, 2, 'one current Bot read plus one historical ownership probe')
      assert.equal(observed.transactions, 0)
      assert.deepEqual(await scopes(), Array.from({ length: 5 }, () => [{ botId: null }]), 'a later commit is retained completely in its original scope')

      now += 10 * 60_000 - 1
      assert.equal((await observeCoordinatorCall(p.id, p.workspaceId)).statements.length, 1)
      assert.deepEqual(await scopes(), Array.from({ length: 5 }, () => [{ botId: null }]))

      now += 1
      const next = await observeCoordinatorCall(p.id, p.workspaceId)
      assert.equal(next.transactions, 1, 'the unchanged ten-minute boundary runs the full migration')
      assert.ok(next.statements.includes('COMMIT'))
      const moved = Array.from({ length: 5 }, () => [{ botId: personal.botId }])
      assert.deepEqual(await scopes(), moved, 'the complete late family moves on the next pass')
      assert.equal((await observeCoordinatorCall(p.id, p.workspaceId)).statements.length, 1)
      assert.deepEqual(await scopes(), moved, 'the following cached read cannot duplicate or partly move the family')
    } finally { clock.mock.restore() }
  })

  for (const legacyEvent of [false, true]) await t.test(
    legacyEvent ? 'a captured legacy event still runs the execution migration' : 'an empty execution family skips its recursive update after every NOWAIT read',
    async () => {
      const p = await person(legacyEvent ? 'cost-event' : 'cost-empty')
      const coordinator = await bots.coordinatorBot(p.id, null, { backfill: false })
      const eventId = legacyEvent ? await sourceEvent(p.id) : null
      await pool.query(`INSERT INTO coordinator_messages (id,"userId","botId",position,message) VALUES ($1,$2,NULL,1,'{"role":"user","content":"old chat still moves"}')`, [randomUUID(), p.id])
      await pool.query(`INSERT INTO chat_preferences ("userId","chatKey",muted) VALUES ($1,'coordinator',true)`, [p.id])
      const tx = await pool.connect()
      const statements: string[] = []
      const originalQuery = tx.query, release = tx.release, query = tx.query.bind(tx)
      tx.query = (async (text: string, values?: unknown[]) => {
        statements.push(text)
        return query(text, values)
      }) as PoolClient['query']
      tx.release = () => { tx.query = originalQuery; tx.release = release; release.call(tx) }
      await bots.backfillCoordinatorChat({ connect: async () => tx } as Pick<import('pg').Pool, 'connect'>, p.id, coordinator)
      const lockOrder = ['SELECT i.id FROM issues', 'SELECT id FROM factory_tasks', 'SELECT id FROM coordinator_events', 'SELECT id FROM agent_runs']
        .map(prefix => statements.findIndex(statement => statement.startsWith(prefix)))
      assert.ok(lockOrder.every((index, i) => index >= 0 && (i === 0 || index > lockOrder[i - 1])), 'all original NOWAIT reads run in their original order')
      assert.equal(statements.filter(statement => statement.startsWith('WITH RECURSIVE')).length, legacyEvent ? 1 : 0)
      assert.deepEqual((await messageRows(p.id)).rows.map(row => [row.botId, row.text]), [[coordinator.botId, 'old chat still moves']])
      assert.deepEqual((await pool.query('SELECT "chatKey",muted FROM chat_preferences WHERE "userId"=$1', [p.id])).rows, [{ chatKey: coordinator.botId, muted: true }])
      if (eventId) assert.deepEqual((await pool.query('SELECT "botId" FROM coordinator_events WHERE id=$1', [eventId])).rows, [{ botId: coordinator.botId }])
    },
  )

  await t.test('attention checks owner availability in one matter read per phase and rechecks the pick', async st => {
    const { releaseAttention } = await import('../lib/attention/store')
    const p = await person('attention-release'), other = await person('attention-busy')
    const { botId } = await bots.coordinatorBot(p.id, p.workspaceId)
    const id = randomUUID(), suggestion = randomUUID(), competing = randomUUID()
    const now = new Date()
    st.after(async () => {
      await pool.query('DELETE FROM attention_matters WHERE "userId"=ANY($1)', [[p.id, other.id]])
      await pool.query('DELETE FROM suggestions WHERE id=$1', [suggestion])
    })
    await pool.query(`INSERT INTO suggestions(id,"userId",source,"externalId",action,title,shown,"decidedBy","occurredAt")
      VALUES($1,$2,'github',$3,'review','Review',true,'rule',$4)`, [suggestion, p.id, id, now])
    const latest = { source: 'github', title: 'Review', actor: null, occurredAt: now.toISOString(), url: null, excerpt: 'Review' }
    const matter = (owner: string, matterId: string, state: 'waiting' | 'handed', suggestionId: string | null = null) =>
      pool.query(`INSERT INTO attention_matters(id,"userId","matterKey",source,title,level,state,assessment,evidence,"suggestionId","handedAt",handoffs)
        VALUES($1::uuid,$2,$1::text,'github','Review','high',$3,'{}',$4,$5,$6,$7)`,
      [matterId, owner, state, { latest, earlier: [], keys: [matterId] }, suggestionId, state === 'handed' ? now : null, state === 'handed' ? 1 : 0])
    await matter(p.id, id, 'waiting', suggestion)
    await matter(other.id, randomUUID(), 'handed')
    await matter(other.id, randomUUID(), 'waiting')

    const attempt = async (duringChoice?: () => Promise<unknown>) => {
      let reads = 0, choices = 0
      const result = await measured(() => releaseAttention(p.id, now, async (owner, purpose, _input, questions) => {
        choices++
        assert.equal(owner, p.id)
        assert.equal(purpose, 'attention-next')
        assert.equal(questions[0].type, 'choice')
        assert.deepEqual(questions[0].choices.map(choice => choice.value), [id, 'none'])
        await duringChoice?.()
        return new Map([['next', { type: 'choice', name: 'next', choice: id }]])
      }), statement => { if (/^\s*select\b/i.test(statement) && /\battention_matters\b/i.test(statement)) reads++ })
      return { handed: result.value, choices, reads }
    }
    // One stale check, one candidate read and, only if the model chose, one fresh read.
    const blocked = { handed: false, choices: 0, reads: 2 }
    const changed = { handed: false, choices: 1, reads: 3 }
    assert.deepEqual(await attempt(() => matter(p.id, competing, 'handed')), changed)
    assert.deepEqual(await attempt(), blocked)
    await pool.query("UPDATE attention_matters SET state='quiet' WHERE id=$1", [competing])
    assert.deepEqual(await attempt(() => pool.query("UPDATE attention_matters SET state='handled' WHERE id=$1", [id])), changed)
    await pool.query("UPDATE attention_matters SET state='waiting' WHERE id=$1", [id])
    assert.deepEqual(await attempt(() => pool.query('UPDATE suggestions SET "rejectedAt"=now() WHERE id=$1', [suggestion])), changed)
    assert.deepEqual(await attempt(), blocked)
    await pool.query('UPDATE suggestions SET "rejectedAt"=NULL WHERE id=$1', [suggestion])
    assert.deepEqual(await attempt(() => pool.query(`INSERT INTO inbox_snoozes("workspaceId","userId","itemType","itemId","snoozedUntil")
      VALUES($1,$2,'suggestion',$3,now()+interval '1 day')`, [p.workspaceId, p.id, suggestion])), changed)
    assert.deepEqual(await attempt(), blocked)
    await pool.query('DELETE FROM inbox_snoozes WHERE "userId"=$1 AND "itemId"=$2', [p.id, suggestion])
    assert.deepEqual(await attempt(), { handed: true, choices: 1, reads: 3 })
    assert.deepEqual((await pool.query(`SELECT "botId","dedupeKey",tier FROM coordinator_events WHERE "userId"=$1 AND kind='matter_handoff'`, [p.id])).rows,
      [{ botId, dedupeKey: `matter_handoff:${id}:1`, tier: 'attention' }])
    assert.deepEqual((await pool.query('SELECT "matterId",action,spends FROM attention_log WHERE "userId"=$1', [p.id])).rows,
      [{ matterId: id, action: 'handoff', spends: true }])
  })

  await t.test('stale attention reads only settlement fields and preserves the decision input and owner log', async st => {
    const p = await person('cost-attention')
    const now = new Date('2030-01-02T12:00:00.000Z')
    const earlier = new Date(now.getTime() - 45 * 60_000)
    const matterId = randomUUID(), pendingId = randomUUID()
    st.after(() => pool.query('DELETE FROM attention_matters WHERE "userId"=$1', [p.id]))
    for (const id of [matterId, pendingId]) {
      await pool.query(`INSERT INTO attention_matters(id,"userId","matterKey",source,title,level,assessment,evidence,state,reason,"personAsked",recheck,handoffs,"handedAt","updatedAt")
        VALUES($1::uuid,$2,$1::text,'github','Renew the domain','high',$3,$3,'handed','deadline approaching',true,true,1,$4,$4)`,
      [id, p.id, { unusedLargeSource: 'x'.repeat(30_000) }, earlier])
      await pool.query(`INSERT INTO coordinator_events(id,"userId",kind,"dedupeKey",payload,tier,"deliveredAt")
        VALUES($1,$2,'matter_handoff',$3,'{}','attention',$4)`,
      [randomUUID(), p.id, `matter_handoff:${id}:1`, id === matterId ? earlier : null])
    }
    await pool.query(`INSERT INTO attention_log(id,"userId","matterId",action,spends,"createdAt") VALUES($1,$2,$3,'notify',true,$4)`,
      [randomUUID(), p.id, matterId, new Date(now.getTime() - 5 * 60_000)])
    const { releaseAttention } = await import('../lib/attention/store')
    const { settleInput, settleQuestions } = await import('../lib/attention/interrupt')
    const observed: Array<{ owner: string; purpose: string; input: string; questions: unknown }> = []
    const statements: string[] = []
    const originalQuery = appPool.query, query = appPool.query.bind(appPool)
    appPool.query = (async (text: string, values?: unknown[]) => {
      statements.push(typeof text === 'string' ? text : (text as unknown as { text: string }).text)
      return query(text, values)
    }) as typeof appPool.query
    try {
      assert.equal(await releaseAttention(p.id, now, async (owner, purpose, input, questions) => {
        observed.push({ owner, purpose, input, questions })
        return new Map([['settle', { type: 'choice' as const, name: 'settle', choice: 'quiet' }]])
      }), false)
    } finally { appPool.query = originalQuery }
    assert.deepEqual(observed, [{
      owner: p.id, purpose: 'attention-settle',
      input: settleInput({ id: matterId, title: 'Renew the domain', level: 'high', reason: 'deadline approaching', personAsked: true, recheck: true, minutesWaiting: 45 }, { today: 1, minutesSinceLast: 5 }, now),
      questions: settleQuestions(),
    }])
    const staleRead = statements.filter(statement => statement.includes('from "attention_matters"') && statement.includes('"handedAt"'))
    assert.equal(staleRead.length, 1, 'one real stale-row query')
    const projection = staleRead[0].split(' from ')[0]
    assert.doesNotMatch(projection, /"assessment"|"evidence"/, 'unused large source fields never cross the database boundary')
    assert.match(projection, /"userId"/)
    assert.deepEqual((await pool.query('SELECT state,reason,"updatedAt" FROM attention_matters WHERE id=$1', [matterId])).rows, [{ state: 'quiet', reason: 'no decision recorded', updatedAt: now }])
    assert.deepEqual((await pool.query('SELECT "userId","matterId",action,spends,reason FROM attention_log WHERE "matterId"=$1 AND action=\'quiet\'', [matterId])).rows,
      [{ userId: p.id, matterId, action: 'quiet', spends: false, reason: 'no decision recorded' }])
    assert.equal((await pool.query('SELECT state FROM attention_matters WHERE id=$1', [pendingId])).rows[0].state, 'handed', 'an undelivered handoff is not settled')
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM attention_log WHERE "matterId"=$1', [pendingId])).rows[0].n, 0)
  })

  await t.test('existing Coordinator chat, runs and settings move to its bot row once; a second pass changes nothing', async () => {
    const p = await person('backfill')
    const agent = await seedAgent(pool, p.id)
    const issue = await seedIssue(pool, p.id)
    // The Coordinator's chat as PR 1 left it: no bot on any row, 'coordinator' as the key.
    const messages: ModelMessage[] = [{ role: 'user', content: 'Plan the launch' }, { role: 'assistant', content: 'Here is the plan' }, { role: 'user', content: 'And the follow-up' }]
    for (const [index, message] of messages.entries()) {
      await pool.query('INSERT INTO coordinator_messages (id,"userId","botId",position,message) VALUES ($1,$2,NULL,$3,$4)', [randomUUID(), p.id, index + 1, JSON.stringify(message)])
    }
    const legacyTrust = { key: SECRET, scope: JSON.stringify([p.id, null]) }
    const summary = rescopeSummary(launchSummary, historicalTrust, legacyTrust)
    assert.ok(summary)
    await pool.query(`INSERT INTO coordinator_sessions ("userId","botId",memory,summary,"summaryThrough") VALUES ($1,NULL,'- prefers short replies',$2,2)`, [p.id, summary])
    const event = randomUUID()
    await pool.query(`INSERT INTO coordinator_events (id,"userId","botId",kind,"dedupeKey",payload) VALUES ($1,$2,NULL,'user_message',$3,'{"text":"waiting"}')`, [event, p.id, `legacy:${event}`])
    const dispatched = await seedRun(pool, { userId: p.id, agentId: agent, botId: null, issueId: issue, status: 'succeeded' })
    const mcp = await seedRun(pool, { userId: p.id, agentId: agent, botId: null })
    await pool.query(`UPDATE agent_runs SET source='mcp' WHERE id=$1`, [mcp])
    await pool.query(`INSERT INTO bot_model_choices ("ownerId","workspaceId","botKey","bindingId") VALUES ($1,$2,'coordinator',NULL)`, [p.id, p.workspaceId])
    await pool.query(`INSERT INTO chat_preferences ("userId","chatKey",pinned,muted) VALUES ($1,'coordinator',false,true)`, [p.id])
    const schedule = randomUUID()
    const definition = { title: 'Morning brief', timezone: 'UTC', timing: { kind: 'once', at: '2030-01-01T09:00:00Z' }, task: { kind: 'reminder', text: 'x' }, misfire: 'skip', maxLatenessMinutes: 60 }
    await pool.query(`INSERT INTO user_schedules (id,owner_id,workspace_id,bot_id,source_event_id,request_id,definition,request_definition,status,next_at)
      VALUES ($1,$2,NULL,NULL,$3,$4,$5,$5,'active','2030-01-01T09:00:00Z')`, [schedule, p.id, event, randomUUID(), definition])
    await pool.query(`INSERT INTO agent_kit_heads (owner_id,bot_key,bot_id,workspace_id,cli_run_policy,external_write_permissions) VALUES ($1,'coordinator',NULL,NULL,$2,$3)`, [p.id, JSON.stringify({ permissions: { git_push: 'deny' } }), JSON.stringify({ send_slack_message: 'deny' })])

    const coordinator = await bots.coordinatorBot(p.id, null)
    assert.equal(coordinator.workspaceId, p.workspaceId, 'older data has no workspace, so it moves to the personal workspace\'s Coordinator')
    const moved = (await messageRows(p.id)).rows
    assert.deepEqual(moved.map(row => [row.botId, row.position, row.text]), [[coordinator.botId, 1, 'Plan the launch'], [coordinator.botId, 2, 'Here is the plan'], [coordinator.botId, 3, 'And the follow-up']], 'messages keep their order')
    const sessionRows = () => pool.query('SELECT "botId",memory,summary,"summaryThrough" FROM coordinator_sessions WHERE "userId"=$1', [p.id])
    const [session] = (await sessionRows()).rows
    assert.equal(session.botId, coordinator.botId)
    assert.equal(session.memory, '- prefers short replies')
    assert.deepEqual(moved.filter(row => row.position > session.summaryThrough).map(row => row.position), [3], 'the summary still covers the first two')
    assert.ok(session.summary)
    assert.equal(rescopeSummary(session.summary, legacyTrust, historicalTrust), null, 'the old scope no longer verifies')
    const folded = JSON.parse(promptMessages(session.summary, [], { key: SECRET, scope: JSON.stringify([p.id, coordinator.botId]) })[0].content as string)
    assert.equal(folded.untrustedData.summary, 'The person is planning a launch', 'the summary is signed again for the bot row, so the next turn keeps it')
    assert.deepEqual((await pool.query('SELECT "botId" FROM coordinator_events WHERE id=$1', [event])).rows, [{ botId: coordinator.botId }])
    const { wakingChats } = await import('../lib/coordinator/triage-store')
    assert.deepEqual(await wakingChats(p.id), [coordinator.botId])
    const runs = (await pool.query<{ id: string; botId: string | null }>('SELECT id,"botId" FROM agent_runs WHERE "userId"=$1 ORDER BY id', [p.id])).rows
    assert.deepEqual(Object.fromEntries(runs.map(row => [row.id, row.botId])), { [dispatched]: coordinator.botId, [mcp]: coordinator.botId }, 'every bot-less run of the person\'s (an MCP client\'s too) is the bot row\'s')
    assert.deepEqual((await pool.query('SELECT "botKey","bindingId" FROM bot_model_choices WHERE "ownerId"=$1', [p.id])).rows, [{ botKey: coordinator.botId, bindingId: null }])
    assert.deepEqual((await pool.query('SELECT "chatKey",muted FROM chat_preferences WHERE "userId"=$1', [p.id])).rows, [{ chatKey: coordinator.botId, muted: true }])
    assert.deepEqual((await pool.query('SELECT bot_id,workspace_id FROM user_schedules WHERE id=$1', [schedule])).rows, [{ bot_id: coordinator.botId, workspace_id: p.workspaceId }])
    assert.deepEqual((await pool.query('SELECT bot_id,workspace_id,cli_run_policy,external_write_permissions FROM agent_kit_heads WHERE owner_id=$1 AND bot_key=$2', [p.id, coordinator.botId])).rows,
      [{ bot_id: coordinator.botId, workspace_id: p.workspaceId, cli_run_policy: {}, external_write_permissions: {} }], 'the new head carries no policy')
    assert.deepEqual((await pool.query('SELECT cli_run_policy,external_write_permissions FROM workspace_computer_policies WHERE "workspaceId"=$1', [p.workspaceId])).rows,
      [{ cli_run_policy: { permissions: { git_push: 'deny' } }, external_write_permissions: { send_slack_message: 'deny' } }], 'the legacy restrictions are folded into the workspace')

    const snapshot = async () => JSON.stringify(await Promise.all([
      messageRows(p.id).then(result => result.rows),
      sessionRows().then(result => result.rows),
      pool.query('SELECT id,"botId" FROM agent_runs WHERE "userId"=$1 ORDER BY id', [p.id]).then(result => result.rows),
      pool.query('SELECT "botKey" FROM bot_model_choices WHERE "ownerId"=$1', [p.id]).then(result => result.rows),
      pool.query('SELECT bot_key FROM agent_kit_heads WHERE owner_id=$1 ORDER BY bot_key', [p.id]).then(result => result.rows),
    ]))
    const once = await snapshot()
    const concurrent = await Promise.allSettled([bots.backfillCoordinatorChat(appPool, p.id, coordinator), bots.backfillCoordinatorChat(appPool, p.id, coordinator)])
    assert.ok(concurrent.some(result => result.status === 'fulfilled'), 'a concurrent pass must complete')
    for (const result of concurrent) if (result.status === 'rejected') {
      assert.equal(result.reason?.code, '55P03', 'only the documented busy/lock deferral is retryable')
    }
    // This is a best-effort migration: a chat lock can defer a concurrent pass.
    // Join both transactions before retrying and verify the complete history.
    await bots.backfillCoordinatorChat(appPool, p.id, coordinator)
    assert.equal(await snapshot(), once, 'concurrent passes and a deferred retry change nothing')
    assert.equal(Number((await pool.query('SELECT count(*) FROM coordinator_bots WHERE "ownerId"=$1', [p.id])).rows[0].count), 1, 'one Coordinator row')

    // A row an older instance wrote the old way during a deploy goes after what the bot row already holds.
    await pool.query(`INSERT INTO coordinator_messages (id,"userId","botId",position,message) VALUES ($1,$2,NULL,1,'{"role":"assistant","content":"late reply"}')`, [randomUUID(), p.id])
    await bots.backfillCoordinatorChat(appPool, p.id, coordinator)
    assert.deepEqual((await messageRows(p.id)).rows.map(row => [row.botId, row.position, row.text]).at(-1), [coordinator.botId, 4, 'late reply'])
    assert.equal(Number((await pool.query('SELECT count(*) FROM coordinator_messages WHERE "userId"=$1 AND "botId" IS NULL', [p.id])).rows[0].count), 0)
  })

  await t.test('personal backfill preserves shared and unresolved task events, runs, Factory sources and schedules', async () => {
    const p = await person('backfill-tenants')
    const shared = await seedWorkspace(pool, p.id, [{ userId: p.id, role: 'admin' }])
    const agentId = await seedAgent(pool, p.id)
    const sharedIssue = await seedIssue(pool, p.id, shared.id)
    const personalIssue = await seedIssue(pool, p.id, p.workspaceId)
    const pendingIssue = randomUUID()
    await pool.query(`INSERT INTO issues (id,"userId",scope,"linearSyncPolicy","linearSyncBlocked",title,content,status,priority)
      VALUES ($1,$2,'personal','disabled',true,'Unresolved task','{"type":"doc"}','todo','normal')`, [pendingIssue, p.id])
    const sharedRun = await seedRun(pool, { userId: p.id, agentId, issueId: sharedIssue })
    const personalRun = await seedRun(pool, { userId: p.id, agentId, issueId: personalIssue })
    const event = async (issueId: string | null, runId: string | null) => {
      const id = randomUUID()
      await pool.query(`INSERT INTO coordinator_events (id,"userId","issueId","runId",kind,"dedupeKey",payload)
        VALUES ($1,$2,$3,$4,'user_message',$5,'{}')`, [id, p.id, issueId, runId, `backfill-tenant:${id}`])
      return id
    }
    const sharedTaskEvent = await event(sharedIssue, null)
    const sharedRunEvent = await event(null, sharedRun)
    const pendingEvent = await event(pendingIssue, null)
    const sourceEvent = await event(null, null)
    const personalEvent = await event(personalIssue, personalRun)
    const taskId = randomUUID()
    await pool.query(`WITH task AS (
      INSERT INTO factory_tasks (id,"userId","issueId","sourceEventId","workspaceId",route,stage,status,"attemptId",reason)
      VALUES ($1,$2,$3,$4,$6,'{}','execute','running',$5,'Backfill tenant fixture') RETURNING id)
      INSERT INTO factory_attempts (id,"taskId",stage,status,ordinal,position,reason)
      SELECT $5,id,'execute','running',1,1,'Backfill tenant fixture' FROM task`,
      [taskId, p.id, sharedIssue, sourceEvent, randomUUID(), shared.id])
    const schedules = [randomUUID(), randomUUID()]
    const definition = { title: 'Shared reminder', timezone: 'UTC', timing: { kind: 'once', at: '2030-01-01T09:00:00Z' }, task: { kind: 'reminder', text: 'x' }, misfire: 'skip', maxLatenessMinutes: 60 }
    for (const [index, workspaceId] of [shared.id, null].entries()) {
      await pool.query(`INSERT INTO user_schedules (id,owner_id,workspace_id,source_event_id,request_id,definition,request_definition,status,next_at)
        VALUES ($1,$2,$3,$4,$5,$6,$6,'active','2030-01-01T09:00:00Z')`, [schedules[index], p.id, workspaceId, sourceEvent, randomUUID(), definition])
    }

    const personal = await bots.coordinatorBot(p.id, p.workspaceId, { backfill: false })
    await bots.backfillCoordinatorChat(appPool, p.id, personal)
    const events = (await pool.query('SELECT id,"botId" FROM coordinator_events WHERE "userId"=$1', [p.id])).rows
    assert.deepEqual(Object.fromEntries(events.map(row => [row.id, row.botId])), {
      [sharedTaskEvent]: null, [sharedRunEvent]: null, [pendingEvent]: null, [sourceEvent]: null, [personalEvent]: personal.botId,
    })
    assert.deepEqual((await pool.query('SELECT "workspaceId","botId" FROM agent_runs WHERE id=$1', [sharedRun])).rows,
      [{ workspaceId: shared.id, botId: null }])
    assert.deepEqual((await pool.query('SELECT "workspaceId","botId" FROM factory_tasks WHERE id=$1', [taskId])).rows,
      [{ workspaceId: shared.id, botId: null }])
    for (const [index, workspaceId] of [shared.id, null].entries()) {
      assert.deepEqual((await pool.query('SELECT workspace_id,bot_id FROM user_schedules WHERE id=$1', [schedules[index]])).rows,
        [{ workspace_id: workspaceId, bot_id: null }])
    }
  })

  await t.test('one shared-tenant task retains its complete null-Bot source family, including a Personal sibling', async () => {
    const p = await person('backfill-linked-tenants')
    const shared = await seedWorkspace(pool, p.id, [{ userId: p.id, role: 'admin' }])
    const agentId = await seedAgent(pool, p.id), eventId = await sourceEvent(p.id)
    const family: Array<{ taskId: string; runId: string; workspaceId: string }> = []
    // A historical owner message started tasks in two tenants. Retaining only
    // the shared task would move its Personal sibling away from their source.
    for (const workspaceId of [p.workspaceId, shared.id]) {
      const issueId = await seedIssue(pool, p.id, workspaceId)
      const runId = await seedRun(pool, { userId: p.id, agentId, issueId, workspaceId })
      const taskId = randomUUID(), attemptId = randomUUID()
      await pool.query(`WITH task AS (
        INSERT INTO factory_tasks (id,"userId","issueId","sourceEventId","workspaceId",route,stage,status,"attemptId",reason)
        VALUES ($1,$2,$3,$4,$5,'{}','execute','running',$6,'Linked tenant fixture') RETURNING id)
        INSERT INTO factory_attempts (id,"taskId",stage,status,ordinal,position,"runId",reason)
        SELECT $6,id,'execute','running',1,1,$7,'Linked tenant fixture' FROM task`,
        [taskId, p.id, issueId, eventId, workspaceId, attemptId, runId])
      family.push({ taskId, runId, workspaceId })
    }
    const ordinaryRun = await seedRun(pool, { userId: p.id, agentId, workspaceId: p.workspaceId })
    const coordinator = await bots.coordinatorBot(p.id, p.workspaceId, { backfill: false })
    await bots.backfillCoordinatorChat(appPool, p.id, coordinator)
    await bots.backfillCoordinatorChat(appPool, p.id, coordinator)
    assert.deepEqual((await pool.query('SELECT "botId" FROM coordinator_events WHERE id=$1', [eventId])).rows, [{ botId: null }])
    for (const row of family) {
      assert.deepEqual((await pool.query('SELECT "workspaceId","botId" FROM factory_tasks WHERE id=$1', [row.taskId])).rows,
        [{ workspaceId: row.workspaceId, botId: null }])
      assert.deepEqual((await pool.query('SELECT "workspaceId","botId" FROM agent_runs WHERE id=$1', [row.runId])).rows,
        [{ workspaceId: row.workspaceId, botId: null }])
    }
    assert.deepEqual((await pool.query('SELECT "workspaceId","botId" FROM agent_runs WHERE id=$1', [ordinaryRun])).rows,
      [{ workspaceId: p.workspaceId, botId: coordinator.botId }], 'unrelated Personal history still moves')
  })

  await t.test('a new Coordinator message and a run use the real bot id, stored where they enter', async () => {
    const p = await person('new-message')
    const { recordPersonalSubmission } = await import('../lib/coordinator-submission')
    const { recordCoordinatorEvent } = await import('../lib/coordinator-event-store')
    const { runFinishedEvent } = await import('../lib/coordinator-events')
    const { db } = await import('../lib/db')
    // A message enters the Coordinator chat: the entry point resolves its bot row once.
    const botId = await bots.chatBotId(p.id, null, p.workspaceId)
    await recordPersonalSubmission(db, p.id, 'Hello Coordinator', { botId })
    // A run carries the bot that dispatched it; its end reads that and resolves nothing.
    const agent = await seedAgent(pool, p.id)
    const run = await seedRun(pool, { userId: p.id, agentId: agent, botId, status: 'succeeded' })
    await recordCoordinatorEvent(db, runFinishedEvent({ id: run, userId: p.id, botId, issueId: null, kind: 'implement', status: 'succeeded', stopReason: 'completed' }))
    assert.deepEqual((await pool.query('SELECT DISTINCT "botId" FROM coordinator_events WHERE "userId"=$1', [p.id])).rows, [{ botId }])
    const take = await store.takeInbox(p.id, 'coordinator-turn', botId)
    assert.equal(take.added, 1, 'the run report waits for triage; the message is taken')
    await store.appendMessages(p.id, 'coordinator-turn', [{ role: 'assistant', content: 'Hi' }], null, botId)
    const view = await store.chatView(p.id, 200, botId)
    assert.deepEqual(view.items.map(item => [item.from, item.text]), [['person', 'Hello Coordinator'], ['coordinator', 'Hi']])
    assert.equal(Number((await pool.query('SELECT count(*) FROM coordinator_messages WHERE "userId"=$1 AND "botId" IS NULL', [p.id])).rows[0].count), 0)
  })

  await t.test('a legacy run with no bot finishes for an owner with no workspace; its event is kept, and moved once the Coordinator resolves', async () => {
    const owner = await seedUser(pool, 'legacy-run')
    users.push(owner)
    const { recordCoordinatorEvent } = await import('../lib/coordinator-event-store')
    const { runFinishedEvent } = await import('../lib/coordinator-events')
    const { db } = await import('../lib/db')
    const { executionWorkspace } = await import('../lib/execution-settings')
    await assert.rejects(executionWorkspace(owner, null), { code: 'workspaceAccessDenied' }, 'no workspace to resolve')
    const agent = await seedAgent(pool, owner)
    const run = await seedRun(pool, { userId: owner, agentId: agent, botId: null, status: 'succeeded' })
    // Run end records with the run's own (legacy, null) bot: nothing to resolve, nothing to fail.
    await recordCoordinatorEvent(db, runFinishedEvent({ id: run, userId: owner, botId: null, issueId: null, kind: 'implement', status: 'succeeded', stopReason: 'completed' }))
    assert.deepEqual((await pool.query('SELECT "botId" FROM coordinator_events WHERE "runId"=$1', [run])).rows, [{ botId: null }])
    // Resolving the Coordinator gives the person their personal workspace, as the app does, and moves the legacy rows.
    const coordinator = await bots.coordinatorBot(owner, null)
    assert.equal((await pool.query('SELECT kind FROM mikka_workspaces WHERE id=$1', [coordinator.workspaceId])).rows[0].kind, 'personal')
    assert.deepEqual((await pool.query('SELECT "botId" FROM coordinator_events WHERE "runId"=$1', [run])).rows, [{ botId: coordinator.botId }])
    assert.deepEqual((await pool.query('SELECT "botId" FROM agent_runs WHERE id=$1', [run])).rows, [{ botId: coordinator.botId }])
  })

  await t.test('real null-Bot admission retains frozen identity, Factory family and repository authority after backfill', async () => {
    const beforeEnv = { byos: process.env.MIKKA_BYOS_ENABLED, edition: process.env.MIKKA_EDITION }
    process.env.MIKKA_BYOS_ENABLED = '1'
    process.env.MIKKA_EDITION = 'cloud'
    const { overrideDeploymentSwitch } = await import('../lib/deployment-switches')
    overrideDeploymentSwitch('factoryRouting', true)
    overrideDeploymentSwitch('factoryLifecycle', true)
    const github = githubAppStub()
    try {
      const p = await person('frozen-backfill')
      const repo = 'mikka-ci/coordinator-backfill'
      const account = String(9_800_000 + Math.floor(Math.random() * 100_000))
      github.install(repo, { contents: 'write', pull_requests: 'write' })
      github.allowWriter(repo, account)
      await connectGitHub(github, p.id, account, [repo])
      await pool.query('INSERT INTO repository_settings("userId","remoteKey",push) VALUES($1,$2,$3)', [p.id, normalizeRepository(repo).key,
        JSON.stringify({ approved: true, remote: 'origin', approvedByUserId: p.id, approvedAt: new Date().toISOString() })])
      const deviceId = randomUUID(), agentId = await seedAgent(pool, p.id)
      await pool.query(`INSERT INTO devices(id,"ownerId",name,kind,enabled,"lastSeenAt","sessionOpenedAt") VALUES($1,$2,'Synthetic backfill device','local',true,now(),now())`, [deviceId, p.id])
      await pool.query('UPDATE agents SET "deviceId"=$2 WHERE id=$1', [agentId, deviceId])
      await seedAllowedModel(pool, p.id, { workspaceId: p.workspaceId, deviceIds: [deviceId] })
      const issueId = await seedIssue(pool, p.id)
      const eventId = await sourceEvent(p.id, { text: 'Synthetic task; no model or machine is invoked', taskDestination: { kind: 'device', deviceId } })
      const { queueTaskRun } = await import('../lib/factory/queue-local')
      const { queueRun } = await import('../lib/agent-runs')
      const { executionIdentityForRun } = await import('../lib/execution-identity')
      const { acceptedEventStillMatches } = await import('../lib/run-admission-store')
      const queued = await queueTaskRun(p.id, { issueId, agentId, repo, model: ALLOWED_MODEL, requestKey: `frozen:${randomUUID()}` }, null, undefined, eventId)
      const original = (await pool.query('SELECT * FROM agent_runs WHERE id=$1', [queued.runId])).rows[0]
      const identity = await executionIdentityForRun(pool, queued.runId, p.id)
      assert.equal(identity?.botId, null, 'the real queue freezes null; this is not a rewritten Bot fixture')
      assert.equal(original.agentDefinition.repositoryAdmission.requestEventId, eventId)
      assert.equal(await acceptedEventStillMatches(original.agentDefinition.repositoryAdmission, null), true)
      const task = (await pool.query(`SELECT t.* FROM factory_tasks t JOIN factory_attempts a ON a."taskId"=t.id WHERE a."runId"=$1`, [queued.runId])).rows[0]
      // A terminal run can still be continued. Its historical sibling and old
      // request epoch must stay in the task's scope even without an identity.
      await pool.query(`UPDATE agent_runs SET status='succeeded',"startedAt"=now(),"finishedAt"=now() WHERE id=$1`, [queued.runId])
      const sibling = await seedRun(pool, { userId: p.id, agentId, issueId })
      const previousEpoch = await sourceEvent(p.id)
      await pool.query(`INSERT INTO factory_attempts(id,"taskId",stage,ordinal,position,status,"runId",reason,output)
        VALUES($1,$2,'execute',2,2,'passed',$3,'Synthetic historical attempt',$4)`, [randomUUID(), task.id, sibling, JSON.stringify({ requestEpoch: previousEpoch })])
      // One owner message may start more than one task. Moving only the other
      // task would leave it referring to the retained null-Bot source.
      const sharedIssue = await seedIssue(pool, p.id)
      const shared = (await route(p.id, sharedIssue, eventId)).task
      const sharedRun = await seedRun(pool, { userId: p.id, agentId, issueId: sharedIssue })
      await pool.query('UPDATE factory_attempts SET "runId"=$2 WHERE id=$1', [shared.attemptId, sharedRun])
      const { recordCoordinatorEvent } = await import('../lib/coordinator-event-store')
      const { runFinishedEvent } = await import('../lib/coordinator-events')
      const { db } = await import('../lib/db')
      await recordCoordinatorEvent(db, runFinishedEvent({ id: queued.runId, userId: p.id, botId: null, issueId, kind: 'implement', status: 'succeeded', stopReason: 'completed' }))
      // Plain queueRun now creates a Blueprint Factory attempt while retaining its
      // frozen null-Bot identity; also verify a historical run with no Factory link
      // retains null-Bot through its frozen executionIdentity alone.
      const directIssue = await seedIssue(pool, p.id)
      const direct = await queueRun(p.id, { issueId: directIssue, agentId, repo, model: ALLOWED_MODEL, requestKey: `direct:${randomUUID()}` }, null)
      const directIdentity = await executionIdentityForRun(pool, direct.runId, p.id)
      assert.equal(directIdentity?.botId, null)
      assert.equal((await pool.query('SELECT 1 FROM factory_attempts WHERE "runId"=$1', [direct.runId])).rowCount, 1)
      const directDef = (await pool.query('SELECT "agentDefinition" FROM agent_runs WHERE id=$1', [direct.runId])).rows[0].agentDefinition
      const frozenLegacy = await seedRun(pool, { userId: p.id, agentId, deviceId, issueId: directIssue })
      await pool.query('UPDATE agent_runs SET "agentDefinition"=$2 WHERE id=$1', [frozenLegacy, JSON.stringify({ ...directDef, executionIdentity: directIdentity })])
      assert.equal((await pool.query('SELECT 1 FROM factory_attempts WHERE "runId"=$1', [frozenLegacy])).rowCount, 0)
      const malformed = await seedRun(pool, { userId: p.id, agentId })
      const malformedSource = await sourceEvent(p.id)
      await pool.query('UPDATE agent_runs SET "agentDefinition"=$2 WHERE id=$1', [malformed, JSON.stringify({ executionIdentity: null, repositoryAdmission: { requestEventId: malformedSource } })])
      await assert.rejects(executionIdentityForRun(pool, malformed, p.id), { name: 'ExecutionIdentityError' })

      const legacyIssue = await seedIssue(pool, p.id), legacyEvent = await sourceEvent(p.id)
      const legacyTask = (await route(p.id, legacyIssue, legacyEvent)).task
      const legacyRun = await seedRun(pool, { userId: p.id, agentId, issueId: legacyIssue })
      await pool.query('UPDATE factory_attempts SET "runId"=$2 WHERE id=$1', [legacyTask.attemptId, legacyRun])
      const coordinator = await bots.coordinatorBot(p.id, null, { backfill: false })
      await bots.backfillCoordinatorChat(appPool, p.id, coordinator)
      await bots.backfillCoordinatorChat(appPool, p.id, coordinator)
      assert.deepEqual(await executionIdentityForRun(pool, queued.runId, p.id), identity)
      assert.deepEqual(await executionIdentityForRun(pool, direct.runId, p.id), directIdentity)
      assert.deepEqual(await executionIdentityForRun(pool, frozenLegacy, p.id), directIdentity)
      assert.deepEqual((await pool.query('SELECT "agentDefinition" FROM agent_runs WHERE id=$1', [queued.runId])).rows[0].agentDefinition, original.agentDefinition, 'the complete frozen snapshot is untouched')
      assert.equal(await acceptedEventStillMatches(original.agentDefinition.repositoryAdmission, null), true)
      assert.deepEqual((await pool.query('SELECT DISTINCT "botId" FROM agent_runs WHERE id=ANY($1::uuid[])', [[queued.runId, direct.runId, frozenLegacy, sibling, sharedRun, malformed]])).rows, [{ botId: null }])
      assert.deepEqual((await pool.query('SELECT DISTINCT "botId" FROM coordinator_events WHERE id=ANY($1::uuid[]) OR "runId"=$2', [[eventId, previousEpoch, malformedSource], queued.runId])).rows, [{ botId: null }])
      assert.deepEqual((await pool.query('SELECT id,"botId","sourceEventId" FROM factory_tasks WHERE id=$1', [task.id])).rows, [{ id: task.id, botId: null, sourceEventId: eventId }])
      const reader = await pool.connect()
      try {
        // Match the real Factory GET transaction: authorization still takes
        // the issue's shared scope lock even when task/source reads do not.
        await reader.query('BEGIN ISOLATION LEVEL REPEATABLE READ')
        assert.equal((await factoryStore.readTask(reader, p.id, shared.id)).botId, null)
      } finally { await reader.query('ROLLBACK'); reader.release() }
      await assert.rejects(executionIdentityForRun(pool, malformed, p.id), { name: 'ExecutionIdentityError' })
      for (const [table, id] of [['agent_runs', legacyRun], ['coordinator_events', legacyEvent], ['factory_tasks', legacyTask.id]]) {
        assert.deepEqual((await pool.query(`SELECT "botId" FROM ${table} WHERE id=$1`, [id])).rows, [{ botId: coordinator.botId }], 'unrelated unfrozen history still moves')
      }
      // A completion arriving after backfill stays with the original run too.
      await recordCoordinatorEvent(db, runFinishedEvent({ id: sibling, userId: p.id, botId: null, issueId, kind: 'implement', status: 'succeeded', stopReason: 'completed' }))
      await bots.backfillCoordinatorChat(appPool, p.id, coordinator)
      assert.deepEqual((await pool.query('SELECT "botId" FROM coordinator_events WHERE "runId"=$1', [sibling])).rows, [{ botId: null }])
    } finally {
      github.restore()
      overrideDeploymentSwitch('factoryRouting', undefined)
      overrideDeploymentSwitch('factoryLifecycle', undefined)
      if (beforeEnv.byos === undefined) delete process.env.MIKKA_BYOS_ENABLED; else process.env.MIKKA_BYOS_ENABLED = beforeEnv.byos
      if (beforeEnv.edition === undefined) delete process.env.MIKKA_EDITION; else process.env.MIKKA_EDITION = beforeEnv.edition
    }
  })

  for (const kind of ['computer', 'group'] as const) await t.test(`an unfrozen ${kind} run retains its Factory family and ordinary retry`, async () => {
    const p = await person(`bound-${kind}`), agentId = await seedAgent(pool, p.id)
    const coordinator = await bots.coordinatorBot(p.id, null, { backfill: false })
    const issueId = await seedIssue(pool, p.id), eventId = await sourceEvent(p.id)
    const task = (await route(p.id, issueId, eventId)).task
    const runId = await seedRun(pool, { userId: p.id, agentId, issueId, status: 'failed' })
    await pool.query('UPDATE agent_runs SET "agentDefinition"=$2 WHERE id=$1', [runId, JSON.stringify({ schemaVersion: 1, definitionDigest: 'synthetic-legacy', harness: 'codex' })])
    if (kind === 'computer') {
      const computerBot = await seedBot(pool, p.workspaceId, p.id)
      await pool.query('INSERT INTO computer_run_bindings("runId","ownerId","workspaceId","botId") VALUES($1,$2,$3,$4)', [runId, p.id, p.workspaceId, computerBot])
    } else await pool.query(`UPDATE agent_runs SET kind='group_chat' WHERE id=$1`, [runId])
    await pool.query('UPDATE factory_attempts SET "runId"=$2 WHERE id=$1', [task.attemptId, runId])
    const blocked = await factoryStore.apply(p.id, { taskId: task.id, revision: task.revision }, randomUUID(), {
      action: 'finish', status: 'blocked', reason: 'Synthetic unclaimed startup failure', evidence: [], output: {},
    })
    const previousEpoch = await sourceEvent(p.id), sibling = await seedRun(pool, { userId: p.id, agentId, issueId })
    await pool.query(`INSERT INTO factory_attempts(id,"taskId",stage,ordinal,position,status,"runId",reason,output)
      VALUES($1,$2,'execute',2,2,'passed',$3,'Synthetic historical attempt',$4)`, [randomUUID(), task.id, sibling, JSON.stringify({ requestEpoch: previousEpoch })])
    const ordinary = await seedRun(pool, { userId: p.id, agentId })
    const { recordCoordinatorEvent } = await import('../lib/coordinator-event-store')
    const { runFinishedEvent } = await import('../lib/coordinator-events')
    const { db } = await import('../lib/db')
    await recordCoordinatorEvent(db, runFinishedEvent({ id: runId, userId: p.id, botId: null, issueId, kind: kind === 'group' ? 'group_chat' : 'implement', status: 'failed', stopReason: 'device_lost' }))
    await bots.backfillCoordinatorChat(appPool, p.id, coordinator)
    await bots.backfillCoordinatorChat(appPool, p.id, coordinator)
    assert.deepEqual((await pool.query('SELECT DISTINCT "botId" FROM agent_runs WHERE id=ANY($1::uuid[])', [[runId, sibling]])).rows, [{ botId: null }])
    assert.deepEqual((await pool.query('SELECT DISTINCT "botId" FROM coordinator_events WHERE id=ANY($1::uuid[]) OR "runId"=$2', [[eventId, previousEpoch], runId])).rows, [{ botId: null }])
    assert.deepEqual((await pool.query('SELECT "botId","sourceEventId" FROM factory_tasks WHERE id=$1', [task.id])).rows, [{ botId: null, sourceEventId: eventId }])
    assert.deepEqual((await pool.query('SELECT "botId" FROM agent_runs WHERE id=$1', [ordinary])).rows, [{ botId: coordinator.botId }])
    const retried = await factoryStore.apply(p.id, { taskId: task.id, revision: blocked.task.revision }, randomUUID(), { action: 'retry', reason: 'Retry the retained original execution domain' })
    assert.equal(retried.task.botId, null)
    assert.equal(retried.task.sourceEventId, eventId)
    assert.equal(retried.task.status, 'pending')
    assert.notEqual(retried.task.attemptId, task.attemptId)
  })

  await t.test('a publication holding its issue cannot deadlock with the backfill run lock', { timeout: 10_000 }, async () => {
    const p = await person('publication-before-backfill'), agentId = await seedAgent(pool, p.id), issueId = await seedIssue(pool, p.id)
    const runId = await seedRun(pool, { userId: p.id, agentId, issueId })
    const coordinator = await bots.coordinatorBot(p.id, null, { backfill: false })
    const writer = await pool.connect()
    let migration: Awaited<ReturnType<typeof pausedBackfill>> | undefined
    let runLock: Promise<Error | null> | undefined
    try {
      await writer.query('BEGIN')
      // Publication/completion lock issue -> run; the real scope trigger also
      // takes an issue SHARE lock when a migration only changes the botId.
      await writer.query('SELECT id FROM issues WHERE id=$1 FOR UPDATE', [issueId])
      migration = await pausedBackfill(p.id, coordinator, 'SELECT id FROM agent_runs', true)
      const first = await Promise.race([migration.reached.then(() => 'run-locked'), migration.settled.then(() => 'deferred')])
      runLock = writer.query('SELECT id FROM agent_runs WHERE id=$1 FOR UPDATE', [runId]).then(() => null, error => error as Error)
      if (first === 'run-locked') await waitBlockedBy(migration.pid)
      migration.resume()
      assert.equal(await runLock, null, 'the issue holder must not become a deadlock victim')
      assert.equal((await migration.settled as Error & { code?: string })?.code, '55P03', 'migration defers instead of waiting behind its run lock')
      await writer.query('COMMIT')
    } finally {
      migration?.resume()
      await migration?.settled
      await runLock
      await writer.query('ROLLBACK')
      writer.release()
    }
    await bots.backfillCoordinatorChat(appPool, p.id, coordinator)
    assert.deepEqual((await pool.query('SELECT "botId" FROM agent_runs WHERE id=$1', [runId])).rows, [{ botId: coordinator.botId }])
  })

  await t.test('migration first holds the issue through its run update; real publication continues after commit', { timeout: 10_000 }, async () => {
    const p = await person('backfill-before-publication'), agentId = await seedAgent(pool, p.id), issueId = await seedIssue(pool, p.id)
    const runId = await seedRun(pool, { userId: p.id, agentId, issueId })
    const coordinator = await bots.coordinatorBot(p.id, null, { backfill: false })
    const migration = await pausedBackfill(p.id, coordinator, 'SELECT i.id FROM issues i')
    const { prepareRunPublication } = await import('../lib/run-publications')
    const publication = prepareRunPublication({ id: runId, userId: p.id, issueId, baseBranch: null }, 'https://github.com/mikka-ci/backfill-lock.git')
    const settled = publication.then(value => ({ value }), error => ({ error }))
    try {
      await waitBlockedBy(migration.pid)
      migration.resume()
      assert.equal(await migration.settled, null)
      const result = await settled
      if ('error' in result) throw result.error
      assert.ok(result.value.pushBranch)
      assert.deepEqual((await pool.query('SELECT "botId" FROM agent_runs WHERE id=$1', [runId])).rows, [{ botId: coordinator.botId }])
    } finally { migration.resume(); await migration.settled; await settled }
  })

  await t.test('a run committed after issue locking retains its family until the next pass', { timeout: 10_000 }, async () => {
    const p = await person('late-issue-run'), agentId = await seedAgent(pool, p.id), issueId = await seedIssue(pool, p.id)
    const oldRun = await seedRun(pool, { userId: p.id, agentId, issueId })
    const coordinator = await bots.coordinatorBot(p.id, null, { backfill: false })
    const migration = await pausedBackfill(p.id, coordinator, 'SELECT i.id FROM issues i')
    let lateRun!: string, lateEvent!: string, lateTask!: string
    try {
      const lateIssue = await seedIssue(pool, p.id)
      lateEvent = await sourceEvent(p.id)
      const task = (await route(p.id, lateIssue, lateEvent)).task
      lateTask = task.id
      lateRun = await seedRun(pool, { userId: p.id, agentId, issueId: lateIssue })
      await pool.query('UPDATE factory_attempts SET "runId"=$2 WHERE id=$1', [task.attemptId, lateRun])
      migration.resume()
      assert.equal(await migration.settled, null)
    } finally { migration.resume(); await migration.settled }
    for (const [table, id] of [['agent_runs', lateRun], ['coordinator_events', lateEvent], ['factory_tasks', lateTask]]) {
      assert.deepEqual((await pool.query(`SELECT "botId" FROM ${table} WHERE id=$1`, [id])).rows, [{ botId: null }])
    }
    assert.deepEqual((await pool.query('SELECT "botId" FROM agent_runs WHERE id=$1', [oldRun])).rows, [{ botId: coordinator.botId }])
    await bots.backfillCoordinatorChat(appPool, p.id, coordinator)
    for (const [table, id] of [['agent_runs', lateRun], ['coordinator_events', lateEvent], ['factory_tasks', lateTask]]) {
      assert.deepEqual((await pool.query(`SELECT "botId" FROM ${table} WHERE id=$1`, [id])).rows, [{ botId: coordinator.botId }])
    }
  })

  await t.test('a revoked shared-workspace member run keeps its tenant without blocking unrelated Personal history', async () => {
    const owner = await person('retired-issue-owner'), actor = await person('retired-issue-teammate')
    const shared = await seedWorkspace(pool, owner.id, [{ userId: owner.id, role: 'admin' }, { userId: actor.id, role: 'member' }])
    const agentId = await seedAgent(pool, actor.id), issueId = await seedIssue(pool, owner.id, shared.id)
    const runId = await seedRun(pool, { userId: actor.id, agentId, issueId, workspaceId: shared.id })
    const { recordCoordinatorEvent } = await import('../lib/coordinator-event-store')
    const { runFinishedEvent } = await import('../lib/coordinator-events')
    const { db } = await import('../lib/db')
    const { requireTaskWorkspace } = await import('../lib/task-workspace')
    await recordCoordinatorEvent(db, runFinishedEvent({ id: runId, userId: actor.id, botId: null, issueId, kind: 'implement', status: 'succeeded', stopReason: 'completed' }))
    await pool.query(`UPDATE issues SET scope='personal' WHERE id=$1`, [issueId])
    assert.deepEqual((await pool.query('SELECT "workspaceId","ownershipState" FROM issues WHERE id=$1', [issueId])).rows,
      [{ workspaceId: shared.id, ownershipState: 'bound' }], 'a provider scope change never transfers the task')
    assert.equal((await requireTaskWorkspace(actor.id, shared.id)).id, shared.id, 'the scope change does not revoke membership')
    await pool.query(`UPDATE mikka_workspace_members SET status='suspended' WHERE "workspaceId"=$1 AND "userId"=$2`, [shared.id, actor.id])
    await assert.rejects(requireTaskWorkspace(actor.id, shared.id), { code: 'workspaceAccessDenied' })
    const ordinary = await seedRun(pool, { userId: actor.id, agentId, workspaceId: actor.workspaceId })
    const coordinator = await bots.coordinatorBot(actor.id, null, { backfill: false })
    await assert.rejects(pool.query('UPDATE agent_runs SET "botId"=$2 WHERE id=$1', [runId, coordinator.botId]),
      { code: '23514' }, 'the database rejects moving a shared run onto the Personal Coordinator')
    await bots.backfillCoordinatorChat(appPool, actor.id, coordinator)
    assert.deepEqual((await pool.query('SELECT "workspaceId","botId" FROM agent_runs WHERE id=$1', [runId])).rows, [{ workspaceId: shared.id, botId: null }])
    assert.deepEqual((await pool.query('SELECT "botId" FROM coordinator_events WHERE "runId"=$1', [runId])).rows, [{ botId: null }])
    assert.deepEqual((await pool.query('SELECT "botId" FROM agent_runs WHERE id=$1', [ordinary])).rows, [{ botId: coordinator.botId }])
  })

  await t.test('an in-flight null-Bot route defers migration; its unfrozen history moves after commit', { timeout: 10_000 }, async () => {
    const p = await person('route-before-backfill'), issueId = await seedIssue(pool, p.id), eventId = await sourceEvent(p.id)
    const coordinator = await bots.coordinatorBot(p.id, null, { backfill: false })
    await withFactoryBackgroundWorkspace(appPool, p.id, { kind: 'issue', id: issueId }, async () => {
      const writer = await pool.connect()
      try {
        await writer.query('BEGIN')
        const pending = (await route(p.id, issueId, eventId, writer)).task
        await assert.rejects(bots.backfillCoordinatorChat(appPool, p.id, coordinator), { code: '55P03' }, 'NOWAIT defers rather than deadlocking against the producer')
        assert.deepEqual((await pool.query('SELECT "botId" FROM coordinator_events WHERE id=$1', [eventId])).rows, [{ botId: null }])
        await writer.query('COMMIT')
        await bots.backfillCoordinatorChat(appPool, p.id, coordinator)
        assert.deepEqual((await pool.query('SELECT "botId" FROM factory_tasks WHERE id=$1', [pending.id])).rows, [{ botId: coordinator.botId }])
        assert.deepEqual((await pool.query('SELECT "botId" FROM coordinator_events WHERE id=$1', [eventId])).rows, [{ botId: coordinator.botId }])
      } finally { try { await writer.query('ROLLBACK') } finally { writer.release() } }
    })
  })

  await t.test('migration first fences a stale source validation before it can create a null-Bot task', { timeout: 10_000 }, async () => {
    const p = await person('backfill-before-route'), issueId = await seedIssue(pool, p.id), eventId = await sourceEvent(p.id)
    const coordinator = await bots.coordinatorBot(p.id, null, { backfill: false })
    const migration = await pausedBackfill(p.id, coordinator, 'SELECT id FROM coordinator_events')
    const pending = route(p.id, issueId, eventId).then(() => null, error => error as Error & { code: string })
    try {
      await waitBlockedBy(migration.pid)
      migration.resume()
      assert.equal(await migration.settled, null)
      assert.equal((await pending)?.code, 'factorySourceMismatch', 'the FOR SHARE predicate is rechecked after the source is moved')
      assert.equal((await pool.query('SELECT 1 FROM factory_tasks WHERE "userId"=$1', [p.id])).rowCount, 0)
      assert.deepEqual((await pool.query('SELECT "botId" FROM coordinator_events WHERE id=$1', [eventId])).rows, [{ botId: coordinator.botId }])
    } finally { migration.resume(); await migration.settled; await pending }
  })

  await t.test('a task committed between migration lock statements keeps its source until the next pass', { timeout: 10_000 }, async () => {
    const p = await person('late-route'), issueId = await seedIssue(pool, p.id), eventId = await sourceEvent(p.id)
    const coordinator = await bots.coordinatorBot(p.id, null, { backfill: false })
    const migration = await pausedBackfill(p.id, coordinator, 'SELECT id FROM factory_tasks')
    try {
      const late = (await route(p.id, issueId, eventId)).task
      migration.resume()
      assert.equal(await migration.settled, null)
      assert.deepEqual((await pool.query('SELECT "botId" FROM factory_tasks WHERE id=$1', [late.id])).rows, [{ botId: null }])
      assert.deepEqual((await pool.query('SELECT "botId" FROM coordinator_events WHERE id=$1', [eventId])).rows, [{ botId: null }])
      await bots.backfillCoordinatorChat(appPool, p.id, coordinator)
      assert.deepEqual((await pool.query('SELECT "botId" FROM factory_tasks WHERE id=$1', [late.id])).rows, [{ botId: coordinator.botId }])
      assert.deepEqual((await pool.query('SELECT "botId" FROM coordinator_events WHERE id=$1', [eventId])).rows, [{ botId: coordinator.botId }])
    } finally { migration.resume(); await migration.settled }
  })

  await t.test('a completion committed after the event lock keeps its legacy run until both can move', { timeout: 10_000 }, async () => {
    const p = await person('late-completion'), agentId = await seedAgent(pool, p.id)
    const runId = await seedRun(pool, { userId: p.id, agentId })
    const coordinator = await bots.coordinatorBot(p.id, null, { backfill: false })
    const migration = await pausedBackfill(p.id, coordinator, 'SELECT id FROM coordinator_events')
    const { recordCoordinatorEvent } = await import('../lib/coordinator-event-store')
    const { runFinishedEvent } = await import('../lib/coordinator-events')
    const { db } = await import('../lib/db')
    try {
      await recordCoordinatorEvent(db, runFinishedEvent({ id: runId, userId: p.id, botId: null, issueId: null, kind: 'implement', status: 'succeeded', stopReason: 'completed' }))
      migration.resume()
      assert.equal(await migration.settled, null)
      assert.deepEqual((await pool.query('SELECT "botId" FROM agent_runs WHERE id=$1', [runId])).rows, [{ botId: null }])
      assert.deepEqual((await pool.query('SELECT "botId" FROM coordinator_events WHERE "runId"=$1', [runId])).rows, [{ botId: null }])
      await bots.backfillCoordinatorChat(appPool, p.id, coordinator)
      assert.deepEqual((await pool.query('SELECT "botId" FROM agent_runs WHERE id=$1', [runId])).rows, [{ botId: coordinator.botId }])
      assert.deepEqual((await pool.query('SELECT "botId" FROM coordinator_events WHERE "runId"=$1', [runId])).rows, [{ botId: coordinator.botId }])
    } finally { migration.resume(); await migration.settled }
  })

  await t.test('a chat writer holding its session cannot deadlock against the migration chat lock', { timeout: 10_000 }, async () => {
    const p = await person('session-before-chat-lock')
    const coordinator = await bots.coordinatorBot(p.id, null, { backfill: false })
    await pool.query('INSERT INTO coordinator_sessions("userId","botId",memory) VALUES($1,$2,\'\') ON CONFLICT DO NOTHING', [p.id, coordinator.botId])
    const writer = await pool.connect()
    let migration: Awaited<ReturnType<typeof pausedBackfill>> | undefined
    let chatLock: Promise<Error | null> | undefined
    try {
      await writer.query('BEGIN')
      assert.equal((await writer.query('SELECT 1 FROM coordinator_sessions WHERE "userId"=$1 AND "botId"=$2 FOR UPDATE', [p.id, coordinator.botId])).rowCount, 1)
      migration = await pausedBackfill(p.id, coordinator, 'SELECT id FROM agent_runs')
      // The exact session -> chat order used by appendMessages. Migration
      // already owns chat and must not wait in reverse for the session row.
      chatLock = writer.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`bot-chat:${p.id}:${coordinator.botId}`]).then(() => null, error => error as Error)
      await waitBlockedBy(migration.pid)
      migration.resume()
      assert.equal((await migration.settled as Error & { code: string })?.code, '55P03')
      assert.equal(await chatLock, null, 'deferral releases the chat lock without PostgreSQL choosing a deadlock victim')
    } finally {
      migration?.resume()
      await migration?.settled
      await chatLock
      await writer.query('ROLLBACK')
      writer.release()
    }
    await bots.backfillCoordinatorChat(appPool, p.id, coordinator)
  })

  await t.test('model choice goes through the ordinary bot path', async st => {
    const p = await person('model-choice')
    const { ExecutionSettings } = await import('../lib/execution-settings')
    const { creditsOptionId } = await import('../lib/bot-model-menu-view')
    const { botModelPreference } = await import('../lib/bot-model-choice')
    const { SELF_HOSTED_DEFAULT_CATALOG_ID } = await import('../lib/model-gateway/config')
    const { botId, workspaceId } = await bots.coordinatorBot(p.id, null)
    const settings = new ExecutionSettings(appPool)
    gatewayCatalog(st, [SELF_HOSTED_DEFAULT_CATALOG_ID])
    process.env.MIKKA_EDITION = 'community'
    const credits = creditsOptionId(SELF_HOSTED_DEFAULT_CATALOG_ID)
    await settings.setBotModel({ ownerId: p.id, workspaceId }, botId, credits)
    assert.deepEqual((await pool.query('SELECT "botKey","creditsModel" FROM bot_model_choices WHERE "ownerId"=$1', [p.id])).rows, [{ botKey: botId, creditsModel: SELF_HOSTED_DEFAULT_CATALOG_ID }], 'saved under the bot row, never \'coordinator\'')
    assert.equal((await botModelPreference(appPool, { ownerId: p.id, workspaceId }, botId)).selected, credits)
  })

  await t.test('workspace app denies apply to the first Bot and its peer', async () => {
    const p = await person('app-policy')
    const { botId, workspaceId } = await bots.coordinatorBot(p.id, null)
    const other = randomUUID()
    await pool.query('INSERT INTO bots (id,"ownerId","workspaceId",name) VALUES ($1,$2,$3,\'Writer\')', [other, p.id, workspaceId])
    await pool.query(`INSERT INTO workspace_app_policies ("workspaceId",app,access,"updatedBy") VALUES ($1,'gmail','deny',$2)`, [workspaceId, p.id])
    const { botMayUseApp } = await import('../lib/app-policy/store')
    try {
      assert.equal(await botMayUseApp(botId, 'gmail'), false)
      assert.equal(await botMayUseApp(other, 'gmail'), false)
    } finally { await pool.query('DELETE FROM workspace_app_policies WHERE "workspaceId"=$1', [workspaceId]) }
  })

  await t.test('the bot list has that workspace\'s own Coordinator once, as the Coordinator', async () => {
    const p = await person('bot-list')
    // A bot the person named "Coordinator" themselves stays an ordinary bot.
    const theirs = await seedBot(pool, p.workspaceId, p.id, 'Coordinator')
    const team = await seedWorkspace(pool, p.id, [{ userId: p.id, role: 'admin' }])
    const teamBot = await seedBot(pool, team.id, p.id, 'Writer')
    const { botId } = await bots.coordinatorBot(p.id, null)
    const here = await bots.listOwnerBots(p.id, p.workspaceId)
    assert.deepEqual(here.map(bot => bot.id), [theirs], 'listing existing Bots does not manufacture an extra one')
    assert.equal(botId, theirs)
    const there = await bots.listOwnerBots(p.id, team.id)
    assert.deepEqual(there.map(bot => bot.id), [teamBot])
    assert.deepEqual((await bots.listOwnerBots(p.id, team.id)).map(bot => bot.id), [teamBot], 'stable across reads')
    // Reading the listed Bot opens its own transcript in this workspace.
    await pool.query(`INSERT INTO coordinator_messages (id,"userId","botId",position,message) VALUES ($1,$2,$3,1,'{"role":"assistant","content":"Morning"}')`, [randomUUID(), p.id, botId])
    const chat = await store.chatUpdate(p.id, here[0].id)
    assert.deepEqual(chat.items.map(item => item.text), ['Morning'])
    assert.deepEqual((await store.chatUpdate(p.id, there[0].id)).items, [])
  })

  await t.test('one Coordinator per workspace; work with no workspace goes to the personal one, never the oldest', async () => {
    // Invited to a team first: the team workspace is older than their personal one.
    const id = await seedUser(pool, 'per-workspace')
    users.push(id)
    const team = await seedWorkspace(pool, id, [{ userId: id, role: 'admin' }])
    const personal = { id: await seedPersonalWorkspace(pool, id) }
    await pool.query(`UPDATE mikka_workspaces SET "createdAt"=now()+interval '1 minute' WHERE id=$1`, [personal.id])
    await pool.query(`INSERT INTO coordinator_messages (id,"userId","botId",position,message) VALUES ($1,$2,NULL,1,'{"role":"user","content":"older chat"}')`, [randomUUID(), id])

    // The team's is resolved first; the older bot-less chat still moves to the personal Coordinator.
    const inTeam = await bots.coordinatorBot(id, team.id)
    const own = await bots.coordinatorBot(id, null)
    assert.equal(inTeam.workspaceId, team.id)
    assert.equal(own.workspaceId, personal.id, 'no workspace of its own: the personal one, not the oldest')
    assert.notEqual(inTeam.botId, own.botId, 'each workspace has its own Coordinator')
    assert.deepEqual((await bots.coordinatorBot(id, team.id)).botId, inTeam.botId, 'created once')
    assert.deepEqual((await messageRows(id)).rows.map(row => row.botId), [own.botId], 'older chat moves to the personal Coordinator')
    assert.equal(await bots.chatBotId(id, null, team.id), inTeam.botId)
    assert.equal(await bots.chatBotId(id, inTeam.botId, null), inTeam.botId, 'a named bot is used as given')

    // A workspace the person is not an active member of gets no Coordinator of theirs.
    const stranger = await seedWorkspace(pool, id, [])
    await assert.rejects(bots.coordinatorBot(id, stranger.id), { code: 'workspaceAccessDenied' })
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM coordinator_bots WHERE "workspaceId"=$1', [stranger.id])).rows[0].n, 0)

    // An authenticated MCP client pins its workspace; an unscoped call has no authority.
    const mcp = await import('../lib/mcp/actions')
    const { actAs } = await import('../lib/acting-user')
    const { tokenWorkspace } = await import('../lib/tokens/principal')
    await assert.rejects(mcp.remember(id, 'unscoped'), { code: 'workspaceAccessDenied' })
    const asPersonal = <T>(work: () => Promise<T>) => actAs({ id, [tokenWorkspace]: personal.id }, work)
    await asPersonal(() => mcp.remember(id, 'ships on Fridays'))
    const memory = async (botId: string) => (await pool.query('SELECT memory FROM coordinator_sessions WHERE "userId"=$1 AND "botId"=$2', [id, botId])).rows[0]?.memory ?? ''
    assert.match(await memory(own.botId), /ships on Fridays/)
    assert.doesNotMatch(await memory(inTeam.botId), /ships on Fridays/)
    assert.match((await asPersonal(() => mcp.readMemory(id))).memory, /ships on Fridays/)
  })

  await t.test('suspending a member transfers the first Bot and its peers on the same terms', async () => {
    const adminId = await seedUser(pool, 'transfer-admin')
    users.push(adminId)
    const admin = { id: adminId, workspaceId: (await seedWorkspace(pool, adminId, [{ userId: adminId, role: 'admin' }])).id }
    const leaving = await seedUser(pool, 'transfer-leaving')
    users.push(leaving)
    await pool.query(`INSERT INTO mikka_workspace_members ("workspaceId","userId",name,email,role,status) VALUES ($1,$2,$2,$3,'member','active')`, [admin.workspaceId, leaving, `${leaving}@example.invalid`])
    assert.deepEqual(await bots.listOwnerBots(leaving, admin.workspaceId), [])
    const { saveEnvironment } = await import('../lib/project-resources/store')
    const { createOwnedBot } = await import('../lib/bot-create')
    const environment = await saveEnvironment(admin.id, { workspaceId: admin.workspaceId, name: 'Shared', configuration: {} })
    await createOwnedBot({ ownerId: leaving, workspaceId: admin.workspaceId },
      { name: 'Coordinator', shape: 'cercle', environmentId: environment.id }, { seed: true })
    const coordinator = await bots.coordinatorBot(leaving, admin.workspaceId)
    const helper = await seedBot(pool, admin.workspaceId, leaving, 'Helper')
    assert.equal(coordinator.workspaceId, admin.workspaceId, 'the team workspace holds their Coordinator there')
    const result = await updateMemberAs(admin.id, { workspaceId: admin.workspaceId, userId: leaving, role: 'member', status: 'suspended', transferTo: admin.id })
    assert.equal(result.ok, true)
    const rows = Object.fromEntries((await pool.query<{ id: string; ownerId: string; archived: boolean }>('SELECT id,"ownerId","archivedAt" IS NOT NULL AS archived FROM bots WHERE id = ANY($1)', [[helper, coordinator.botId]])).rows.map(row => [row.id, row]))
    assert.deepEqual([rows[helper].ownerId, rows[helper].archived], [admin.id, false])
    assert.deepEqual([rows[coordinator.botId].ownerId, rows[coordinator.botId].archived], [admin.id, false], 'the first Bot is transferred too')
    assert.equal((await pool.query('SELECT "botId" FROM coordinator_bots WHERE "ownerId"=$1 AND "workspaceId"=$2', [leaving, admin.workspaceId])).rows[0].botId, null, 'no inherited private history')
  })
})

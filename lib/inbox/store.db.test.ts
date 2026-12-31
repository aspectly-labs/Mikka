import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { Pool } from 'pg'
import { measured } from '../../tests/helpers/read-metrics'
import { isE2eTarget } from '../../tests/helpers/e2e-target.mjs'
import { taskStateOf } from '../task-state'
import { InboxStore, readTaskAttention } from './store'
import { createInboxGuard } from './workspace'
import { handleInbox } from './http'
import { tokenWorkspace } from '../tokens/principal'
import { ActionFailureError } from '../action-error'

const target = process.env.E2E_DATABASE_URL
const valid = isE2eTarget(target) && target === process.env.MIKKA_DATABASE_URL && target === process.env.DATABASE_URL
if (process.env.REQUIRE_DB === '1' && !valid) throw new Error('Inbox tests require matching isolated loopback _e2e URLs')

test('inbox PostgreSQL: workspace authority, receipts, undo and durable deadlines', { skip: !valid }, async t => {
  const admin = new Pool({ connectionString: target, max: 1 })
  const schema = `inbox_${randomUUID().replaceAll('-', '')}`
  await admin.query(`CREATE SCHEMA ${schema}`)
  const pool = new Pool({ connectionString: target, options: `-c search_path=${schema}`, max: 6 })
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end() })
  // Actual migrated source columns, defaults and constraints. LIKE deliberately
  // omits foreign keys to public so every fixture stays in our private schema.
  for (const table of ['"user"', 'issues', 'agent_runs', 'threads', 'bots', 'suggestions', 'run_messages', 'factory_tasks', 'factory_attempts', 'factory_thread_turns', 'factory_questions', 'factory_approvals', 'factory_merges', 'attention_matters', 'coordinator_events', 'mikka_workspaces', 'mikka_workspace_members', 'mikka_teams', 'mikka_team_issues', 'resource_access_policies', 'resource_access_grants', 'run_publications', 'agent_tool_approvals', 'local_computer_reviews', 'factory_candidates', 'factory_deliverable_acceptances', 'devices']) {
    await pool.query(`CREATE TABLE ${table} (LIKE public.${table} INCLUDING DEFAULTS INCLUDING CONSTRAINTS INCLUDING INDEXES)`)
  }
  // Exercise the function installed by the real ACL migrations against this
  // schema's isolated policy and grant rows, including inherited restrictions.
  const acl = await admin.query<{ definition: string }>(`
    SELECT pg_get_functiondef('public.mikka_resource_acl_allowed(text,text,uuid,text,uuid,text)'::regprocedure) AS definition`)
  await pool.query(acl.rows[0].definition.replace('public.mikka_resource_acl_allowed', 'mikka_resource_acl_allowed'))
  await pool.query('ALTER TABLE suggestions DROP COLUMN "rejectedAt", DROP COLUMN "rejectedBy"')
  await pool.query(await readFile(new URL('../../drizzle/20261109130000_inbox.sql', import.meta.url), 'utf8'))
  await pool.query(await readFile(new URL('../../drizzle/20261113165037_inbox_conversations.sql', import.meta.url), 'utf8'))
  const owner = 'inbox-owner', peer = 'inbox-peer', stranger = 'inbox-stranger'
  const personal = randomUUID(), workspace = randomUUID(), other = randomUUID(), team = randomUUID(), otherTeam = randomUUID(), bot = randomUUID(), teamBot = randomUUID()
  for (const user of [owner, peer, stranger]) await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$1,$2,true,now(),now())', [user, `${user}@example.invalid`])
  for (const [id, kind] of [[personal, 'personal'], [workspace, 'team'], [other, 'team']]) await pool.query('INSERT INTO mikka_workspaces(id,"userId",name,kind) VALUES($1::uuid,$2,$1::text,$3)', [id, owner, kind])
  for (const [id, user] of [[personal, owner], [workspace, owner], [workspace, peer], [other, owner]]) await pool.query('INSERT INTO mikka_workspace_members("workspaceId","userId",name,email,role) VALUES($1,$2,$2,$2,\'member\')', [id, user])
  for (const [id, ws] of [[team, workspace], [otherTeam, other]]) await pool.query('INSERT INTO mikka_teams(id,"workspaceId","userId",name,identifier) VALUES($1::uuid,$2,$3,$1::text,\'INBOX\')', [id, ws, owner])
  for (const [id, ws] of [[bot, personal], [teamBot, workspace]]) await pool.query('INSERT INTO bots(id,"workspaceId","ownerId",name) VALUES($1::uuid,$2,$3,$1::text)', [id, ws, owner])
  const issue = randomUUID(), privateIssue = randomUUID(), foreignIssue = randomUUID(), run = randomUUID()
  for (const [id, ws] of [[issue, workspace], [foreignIssue, other], [privateIssue, personal]]) await pool.query('INSERT INTO issues(id,"userId",title,content,status,priority,scope,number,"workspaceId","ownershipState") VALUES($1::uuid,$2,$1::text,\'{"attrs":{"mikka":{}}}\',\'todo\',\'normal\',\'personal\',$3,$4,\'bound\')', [id, owner, ([issue, foreignIssue, privateIssue] as string[]).indexOf(id) + 1, ws])
  await pool.query(`INSERT INTO resource_access_policies(kind,id,"workspaceId","ownerId",visibility,provenance)
    SELECT 'task',id,"workspaceId","userId",'private','created' FROM issues`)
  await pool.query(`INSERT INTO resource_access_grants("resourceKind","resourceId","subjectKind","subjectId",capabilities)
    VALUES('task',$1,'account',$2,ARRAY['canReadContent'])`, [issue, peer])
  for (const [id, ws, tm] of [[issue, workspace, team], [foreignIssue, other, otherTeam]]) await pool.query('INSERT INTO mikka_team_issues("issueId","workspaceId","teamId",number,"userId") VALUES($1,$2,$3,1,$4)', [id, ws, tm, owner])
  for (const [id, task] of [[run, issue], [randomUUID(), privateIssue], [randomUUID(), foreignIssue]]) await pool.query('INSERT INTO agent_runs(id,"userId","issueId","agentId","workspaceId",status,outcome) VALUES($1,$2,$3,$4,(SELECT "workspaceId" FROM issues WHERE id=$3),\'waiting_input\',\'needs_input\')', [id, owner, task, randomUUID()])
  const suggestion = randomUUID(), teamSuggestion = randomUUID()
  for (const [id, botId] of [[suggestion, bot], [teamSuggestion, teamBot]]) await pool.query('INSERT INTO suggestions(id,"userId","botId",source,"externalId",action,title,shown,"decidedBy","occurredAt") VALUES($1::uuid,$2,$3,\'gmail\',$1::text,\'reply\',$1::text,true,\'rule\',now())', [id, owner, botId])
  let now = new Date()
  const pushes: [string, string][] = [], arms: number[] = []
  // The source/store suite keeps every fixture in its private schema. Exercise
  // the admission adapter with the same locked membership facts; the canonical
  // task-workspace DB suites own its session/Enterprise policy implementation.
  const admit: Parameters<typeof createInboxGuard>[0] = async (reader, workspaceId, work) => {
    const userId = typeof reader === 'string' ? reader : reader.id, tx = await pool.connect()
    try {
      await tx.query('BEGIN')
      const { rows: [selected] } = await tx.query<{ kind: 'personal' | 'team'; userId: string }>('SELECT kind,"userId" FROM mikka_workspaces WHERE id=$1 FOR SHARE', [workspaceId])
      if (!selected || (selected.kind === 'personal' && selected.userId !== userId)) throw new ActionFailureError('workspaceAccessDenied')
      const member = await tx.query('SELECT 1 FROM mikka_workspace_members WHERE "workspaceId"=$1 AND "userId"=$2 AND status=\'active\' FOR SHARE', [workspaceId, userId])
      if (!member.rowCount) throw new ActionFailureError('workspaceAccessDenied')
      const result = await work({ id: workspaceId, kind: selected.kind }, undefined as never)
      await tx.query('COMMIT')
      return result
    } catch (error) { await tx.query('ROLLBACK'); throw error } finally { tx.release() }
  }
  const store = new InboxStore(pool, createInboxGuard(admit), async (user, ws) => { pushes.push([user, ws]) }, async () => { arms.push(1) }, () => now)
  const list = (user = owner, ws = workspace, tab: 'pending' | 'done' | 'snoozed' = 'pending', limit = 50, cursor?: string) => store.list(user, ws, tab, limit, cursor)
  const reject = (id = teamSuggestion, ws = workspace, user = owner) => store.command(user, { workspaceId: ws, type: 'suggestion', id, action: 'reject' })

  await t.test('production admission uses canonical locked membership and rejects a removed or foreign personal member', async () => {
    const canonicalOwner = `inbox-canonical-${randomUUID()}`, canonicalPeer = `inbox-peer-${randomUUID()}`, id = randomUUID()
    const guard = createInboxGuard()
    try {
      for (const user of [canonicalOwner, canonicalPeer]) await admin.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$1,$2,true,now(),now())', [user, `${user}@example.invalid`])
      await admin.query('INSERT INTO mikka_workspaces(id,"userId",name,kind) VALUES($1,$2,\'fixture\',\'personal\')', [id, canonicalOwner])
      await admin.query('INSERT INTO mikka_workspace_members("workspaceId","userId",name,email,role) VALUES($1,$2,$2,$2,\'member\')', [id, canonicalOwner])
      // Migrated public tables reject new corrupt memberships. The private
      // schema below still exercises reads of historical corrupt rows.
      await assert.rejects(admin.query('INSERT INTO mikka_workspace_members("workspaceId","userId",name,email,role) VALUES($1,$2,$2,$2,\'member\')', [id, canonicalPeer]), { code: '23514' })
      assert.equal((await admin.query('SELECT 1 FROM mikka_workspace_members WHERE "workspaceId"=$1 AND "userId"=$2', [id, canonicalPeer])).rowCount, 0)
      assert.equal(await guard({ id: canonicalOwner }, id, async scope => scope.personal), true)
      await assert.rejects(guard({ id: canonicalPeer }, id, async () => assert.fail('foreign personal admission')), { code: 'workspaceAccessDenied' })
      await admin.query('UPDATE mikka_workspace_members SET status=\'suspended\' WHERE "workspaceId"=$1 AND "userId"=$2', [id, canonicalOwner])
      await assert.rejects(guard({ id: canonicalOwner }, id, async () => assert.fail('removed member admission')), { code: 'workspaceAccessDenied' })
    } finally {
      await admin.query('DELETE FROM mikka_workspace_members WHERE "workspaceId"=$1', [id])
      await admin.query('DELETE FROM mikka_workspaces WHERE id=$1', [id])
      await admin.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [[canonicalOwner, canonicalPeer]])
      await (await import('../workspace-db')).workspacePool.end()
    }
  })
  await t.test('active workspace isolation and task-specific reply authority', async () => {
    assert.deepEqual(new Set((await list(owner, personal)).items.map(i => i.id)), new Set([privateIssue, suggestion]))
    const mine = await list()
    assert.deepEqual(new Set(mine.items.map(i => i.id)), new Set([issue, teamSuggestion]))
    const counts = (viewer: string) => handleInbox(new Request(`https://mikka.test/api/inbox?workspaceId=${workspace}&count=1`), { id: viewer }, store).then(res => res.json())
    assert.deepEqual(await counts(owner), { count: 1, suggestionCount: 1 })
    assert.deepEqual(await counts(peer), { count: 1, suggestionCount: 0 })
    const shared = await list(peer)
    assert.deepEqual(shared.items.map(i => i.id), [issue])
    assert.ok(!shared.items[0].actions.includes('reply'))
    assert.ok(mine.items.find(i => i.id === issue)!.actions.includes('reply'))
    await assert.rejects(list(stranger), { code: 'workspaceAccessDenied' })
    await assert.rejects(reject(suggestion), { code: 'inboxNotFound' })
    await assert.rejects(reject(teamSuggestion, other), { code: 'inboxNotFound' })
    await assert.rejects(reject(teamSuggestion, workspace, peer), { code: 'inboxNotFound' })
  })
  await t.test('owner approvals outrank an active run; expiration and blocking match the Task state', async () => {
    const approval = randomUUID()
    await pool.query("UPDATE agent_runs SET status='running',outcome=NULL WHERE id=$1", [run])
    await pool.query(`INSERT INTO agent_tool_approvals(id,"runId","userId","deviceId","requestId",harness,method,input,digest,status,"expiresAt")
      VALUES($1,$2,$3,$4,'inbox-review','codex','fixture','{}','digest','pending',now()+interval '1 hour')`, [approval, run, owner, randomUUID()])
    const ownerRow = async () => (await list()).items.find(item => item.id === issue)
    const before = taskStateOf({ status:'todo',metadata:{pullRequests:[]} }, {runId:run,status:'running',outcome:null,awaitingApproval:true})
    assert.deepEqual([before.state,before.reason], ['waiting','approval'])
    assert.equal((await ownerRow())?.reason, 'confirm')
    assert.ok(!(await list(peer)).items.some(item => item.id === issue), 'a private tool prompt cannot create a teammate action')
    await pool.query("UPDATE issues SET status='review' WHERE id=$1", [issue])
    const peerReview = (await list(peer)).items.find(item => item.id === issue)
    assert.equal(peerReview?.reason, 'review', 'an owner-only running attempt cannot hide the reviewer’s own manual review')
    assert.equal(peerReview?.runId, null)
    assert.deepEqual(peerReview?.actions, ['open','dismiss','snooze'])
    await pool.query("UPDATE issues SET status='todo' WHERE id=$1", [issue])
    await pool.query(`UPDATE agent_runs SET "failureDetails"=$2 WHERE id=$1`, [run, {
      schemaVersion:1, runId:run, code:'run_failed', category:'subscription', occurredAt:'2026-11-08T00:00:00Z', appVersion:'fixture',
    }])
    assert.equal((await ownerRow())?.reason, 'subscription')
    await pool.query('UPDATE agent_runs SET "failureDetails"=NULL WHERE id=$1', [run])
    await pool.query('UPDATE agent_tool_approvals SET "expiresAt"=now() WHERE id=$1', [approval])
    assert.equal(await ownerRow(), undefined)
    await pool.query("UPDATE agent_runs SET status='waiting_input',outcome='needs_input' WHERE id=$1", [run])
  })
  await t.test('task and standalone run attention agree with card state and personal dismissal scope', async () => {
    const standalone = randomUUID(), thread = randomUUID(), retry = randomUUID(), agent = randomUUID()
    await pool.query('INSERT INTO threads(id,workspace_id,owner_id) VALUES($1,$2,$3)', [thread, workspace, owner])
    await pool.query(`INSERT INTO agent_runs(id,"userId","agentId","workspaceId",status,prompt,"promptTaskStart","promptTaskLength",thread_id)
      VALUES($1,$2,$3,$4,'running','System: visible',8,7,$5)`, [standalone, owner, agent, workspace, thread])
    const ids = [run, standalone]
    try {
      const cases = [
        ['waiting_input', null, null, null, null, 'needsReply'], ['paused', null, 'human_control', null, null, 'confirm'],
        ['paused', null, 'quota_exhausted', null, null, 'quota'], ['failed', 'failed', null, 'device_lost', null, 'offline'],
        ['failed', 'failed', null, null, 'api_key', 'api_key'], ['failed', 'failed', null, null, 'access_denied', 'access_denied'],
        ['failed', 'failed', null, null, 'subscription', 'subscription'], ['failed', 'failed', null, null, null, 'failed'],
        ['succeeded', 'blocked', null, null, null, 'blocked'], ['running', null, null, null, null, null],
      ] as const
      for (const [status, outcome, pauseReason, stopReason, category, reason] of cases) {
        const failure = category && { schemaVersion:1 as const, runId:run, code:'run_failed' as const, category, occurredAt:'2026-11-13T00:00:00Z', appVersion:'fixture' }
        await pool.query('UPDATE agent_runs SET status=$2,outcome=$3,"pauseReason"=$4,"stopReason"=$5,"failureDetails"=$6 WHERE id=ANY($1::uuid[])', [ids,status,outcome,pauseReason,stopReason,failure])
        const card = taskStateOf({ status:'todo', metadata:{pullRequests:[]} }, { runId:run, status, outcome, pauseReason, stopReason, failureDetails: failure })
        const items = (await list()).items.filter(item => item.id === issue || item.id === standalone)
        assert.equal((await readTaskAttention(pool, owner, workspace, [issue])).get(issue) ?? null, reason)
        assert.equal(items.length, card.group === 'pending' ? 2 : 0)
        for (const item of items) assert.equal(item.reason, reason)
      }
      await pool.query("UPDATE agent_runs SET status='waiting_input',outcome='needs_input' WHERE id=ANY($1::uuid[])", [ids])
      const request = { workspaceId: workspace, type:'conversation', id:standalone } as const
      const ask = (await list()).items.find(item => item.id === standalone)
      assert.equal(ask?.title, 'visible')
      assert.equal(ask?.issueId, null)
      assert.equal(ask?.runId, standalone)
      assert.equal((await readTaskAttention(pool, peer, workspace, [issue])).get(issue), 'needsReply')
      await store.command(peer, { workspaceId:workspace, type:'task', id:issue, action:'dismiss' })
      assert.equal((await readTaskAttention(pool, peer, workspace, [issue])).has(issue), false)
      assert.equal((await readTaskAttention(pool, owner, workspace, [issue])).has(issue), true)
      await store.command(peer, { workspaceId:workspace, type:'task', id:issue, action:'reopen' })
      const initial = await store.pendingCounts(owner, workspace)
      assert.deepEqual((await Promise.all([store.command(owner,{ ...request, action:'dismiss' }),store.command(owner,{ ...request, action:'dismiss' })])).map(r=>r.changed).sort(),[false,true])
      assert.ok(!(await list()).items.some(item => item.id === standalone))
      assert.equal((await store.pendingCounts(owner, workspace)).count, initial.count - 1)
      assert.deepEqual((await list(owner,workspace,'done')).items.find(item => item.id === standalone)?.actions, ['reopen'])
      assert.ok(!(await list(peer)).items.some(item => item.id === standalone))
      assert.ok(!(await list(peer,workspace,'done')).items.some(item => item.id === standalone))
      await assert.rejects(store.command(peer,{ ...request, action:'reopen' }), {code:'inboxNotFound'})
      await assert.rejects(store.command(owner,{ ...request, workspaceId:other, action:'dismiss' }), {code:'inboxNotFound'})
      assert.deepEqual(await store.command(owner,{ ...request, action:'reopen' }), {changed:true})
      assert.equal((await store.pendingCounts(owner, workspace)).count, initial.count)
      await store.command(owner,{ ...request, action:'snooze', until:new Date(Date.now()+60_000).toISOString() })
      assert.ok((await list(owner,workspace,'snoozed')).items.some(item=>item.id===standalone))
      await store.command(owner,{ ...request, action:'reopen' })
      await store.command(owner,{ ...request, action:'dismiss' })
      await pool.query("UPDATE agent_runs SET status='failed',outcome='failed' WHERE id=$1",[standalone])
      assert.equal((await list()).items.find(item=>item.id===standalone)?.reason,'failed', 'a new reason requires a new decision')
      await store.command(owner,{ ...request, action:'dismiss' })
      await pool.query(`INSERT INTO agent_runs(id,"userId","agentId","workspaceId",status,thread_id,"retryOf")
        VALUES($1,$2,$3,$4,'succeeded',$5,$6)`, [retry, owner, agent, workspace, thread, standalone])
      await pool.query(`INSERT INTO agent_runs(id,"userId","agentId","workspaceId",status,kind)
        VALUES(gen_random_uuid(),$1,$2,$3,'failed','group_chat'),(gen_random_uuid(),$1,$2,$3,'failed',DEFAULT)`, [owner, agent, workspace])
      assert.ok(!(await list()).items.some(item => item.type === 'conversation'), 'only current work needs attention')
      assert.equal((await store.pendingCounts(owner, workspace)).count, initial.count - 1)
      await assert.rejects(store.command(owner,{ ...request, action:'dismiss' }), {code:'inboxNotFound'})
      await assert.rejects(store.command(owner,{ ...request, action:'reopen' }), {code:'inboxNotFound'})
      const receipts = (await list(owner,workspace,'done')).items.filter(item => item.id === standalone)
      assert.equal(receipts.length, 2, 'both prior dismissals stay in personal history')
      for (const item of receipts) assert.deepEqual(item.actions, [])
      await pool.query(`UPDATE agent_runs SET status='failed' WHERE id=$1`, [retry])
      assert.deepEqual((await list()).items.filter(item => item.type === 'conversation').map(item => item.id), [retry])
      await pool.query(`UPDATE agent_runs SET "deletedAt"=now() WHERE id=$1`, [standalone])
      assert.ok(!(await list(owner,workspace,'done')).items.some(item => item.id === standalone))
      assert.equal((await store.pendingCounts(owner, workspace)).count, initial.count - 1)
    } finally {
      await pool.query('DELETE FROM inbox_dismissals WHERE "itemId"=$1',[standalone])
      await pool.query('DELETE FROM agent_runs WHERE "agentId"=$1',[agent])
      await pool.query('DELETE FROM threads WHERE id=$1',[thread])
      await pool.query(`UPDATE agent_runs SET status='waiting_input',outcome='needs_input',"pauseReason"=NULL,"stopReason"=NULL,"failureDetails"=NULL WHERE id=$1`,[run])
    }
  })
  await t.test('canonical ownership ignores missing and stale team links and denies unresolved tasks and corrupt personal members', async () => {
    await pool.query('DELETE FROM mikka_team_issues WHERE "issueId"=$1', [issue])
    assert.ok((await list(peer)).items.some(i => i.id === issue), 'team-less canonical tasks remain visible')
    await pool.query('UPDATE mikka_team_issues SET "workspaceId"=$2,"teamId"=$3 WHERE "issueId"=$1', [foreignIssue, workspace, team])
    assert.ok(!(await list()).items.some(i => i.id === foreignIssue), 'a stale link cannot cross tenants')
    await pool.query('UPDATE issues SET "workspaceId"=NULL,"ownershipState"=\'pending\' WHERE id=$1', [issue])
    assert.ok(!(await list()).items.some(i => i.id === issue))
    await assert.rejects(store.command(owner, { workspaceId: workspace, type: 'task', id: issue, action: 'reopen' }), { code: 'inboxNotFound' })
    await pool.query('UPDATE issues SET "workspaceId"=$2,"ownershipState"=\'bound\' WHERE id=$1', [issue, workspace])
    await pool.query('INSERT INTO mikka_workspace_members("workspaceId","userId",name,email,role) VALUES($1,$2,$2,$2,\'member\')', [personal, peer])
    await assert.rejects(list(peer, personal), { code: 'workspaceAccessDenied' })
  })
  await t.test('threadless manual and PR reviews retain canonical state, cursor, snooze and resource access', async () => {
    const review = randomUUID(), project = randomUUID()
    await pool.query(`INSERT INTO issues(id,"userId",title,content,status,priority,scope,number,"workspaceId","ownershipState")
      VALUES($1,$2,'Review without a run','{"attrs":{"mikka":{}}}','review','normal','workspace',91,$3,'bound')`, [review, owner, workspace])
    await pool.query(`INSERT INTO resource_access_policies(kind,id,"workspaceId","ownerId",visibility,provenance,"parentKind","parentId")
      VALUES('project',$1,$3,$4,'private','created',NULL,NULL),('task',$2,$3,$4,'shared','created','project',$1)`, [project, review, workspace, owner])
    const ids = async (user: string, tab: 'pending' | 'snoozed' | 'done' = 'pending') => {
      const entries = []
      let cursor: string | undefined
      do {
        const page = await list(user, workspace, tab, 1, cursor)
        entries.push(...page.items)
        cursor = page.nextCursor ?? undefined
      } while (cursor)
      return entries
    }
    const includes = async (user: string, tab: 'pending' | 'snoozed' | 'done' = 'pending') =>
      (await ids(user, tab)).some(item => item.id === review)
    const ownerCount = (await store.pendingCounts(owner, workspace)).count
    for (const [status, states] of [['review', []], ['todo', ['merged','draft']], ['todo', ['open']], ['todo', ['merged']], ['done', ['open']]] as const) {
      const pullRequests = states.map(state => ({ state, url: 'https://github.com/example/example/pull/1' }))
      await pool.query('UPDATE issues SET status=$2,content=$3 WHERE id=$1', [review, status, {attrs:{mikka:{pullRequests}}}])
      const waiting = taskStateOf({ status, metadata: { pullRequests } }).state === 'waiting'
      const row = (await ids(owner)).find(item => item.id === review)
      assert.equal(Boolean(row), waiting)
      assert.equal((await store.pendingCounts(owner, workspace)).count, ownerCount - Number(!waiting))
      if (row) {
        assert.equal(row.reason, 'review')
        assert.equal(row.runId, null)
        assert.deepEqual(row.actions, ['open','dismiss','snooze'])
      }
    }
    await pool.query("UPDATE issues SET status='review' WHERE id=$1", [review])
    const count = (await store.pendingCounts(peer, workspace)).count
    assert.equal(await includes(peer), false)
    await pool.query(`INSERT INTO resource_access_grants("resourceKind","resourceId","subjectKind","subjectId",capabilities)
      VALUES('project',$1,'account',$2,ARRAY['canReadContent'])`, [project,peer])
    assert.equal(await includes(peer), true)
    assert.equal((await store.pendingCounts(peer, workspace)).count, count + 1)
    const until = new Date(now.getTime() + 60_000).toISOString()
    assert.equal((await store.command(peer, {workspaceId: workspace, type:'task', id:review, action:'snooze', until})).changed, true)
    assert.equal(await includes(peer, 'snoozed'), true)
    assert.equal(await includes(owner), true)
    await pool.query(`INSERT INTO inbox_history(id,"itemType","itemId","ownerId","actorId",action,"sourceKey")
      VALUES($1,'task',$2,$3,$3,'approved',$4)`, [randomUUID(), review, owner, 'review-' + review])
    assert.equal(await includes(peer, 'done'), true)
    await pool.query(`UPDATE resource_access_grants SET "expiresAt"=now() WHERE "resourceKind"='project' AND "resourceId"=$1`, [project])
    assert.equal(await includes(peer, 'snoozed'), false)
    assert.equal(await includes(peer, 'done'), false)
    await assert.rejects(store.command(peer, {workspaceId: workspace, type:'task', id:review, action:'reopen'}), { code:'inboxNotFound' })
    assert.equal(await includes(owner, 'done'), true)
    await pool.query('DELETE FROM inbox_history WHERE "itemId"=$1', [review])
    await pool.query('DELETE FROM inbox_snoozes WHERE "itemId"=$1', [review])
    await pool.query('DELETE FROM issues WHERE id=$1', [review])
    pushes.length = 0
    arms.length = 0
  })
  await t.test('concurrent rejection is idempotent, attributed and undoable', async () => {
    const matter = randomUUID(), event = randomUUID()
    await pool.query(`INSERT INTO attention_matters(id,"userId","matterKey",source,"suggestionId",title,level,assessment,evidence,state)
      VALUES($1,$2,'inbox-test','gmail',$3,'fixture','ask','{}','{}','handed')`, [matter, owner, teamSuggestion])
    await pool.query(`INSERT INTO coordinator_events(id,"userId",kind,"dedupeKey",payload,tier)
      VALUES($1::uuid,$2,'matter_handoff',$1::text,jsonb_build_object('matterId',$3::text),'attention')`, [event, owner, matter])
    const results = await Promise.all([reject(), reject()])
    assert.equal((await pool.query('SELECT state FROM attention_matters WHERE id=$1', [matter])).rows[0].state, 'quiet')
    assert.ok((await pool.query('SELECT "deliveredAt" FROM coordinator_events WHERE id=$1', [event])).rows[0].deliveredAt, 'a queued handoff cannot reannounce the rejected suggestion')
    assert.equal(results.filter(r => r.changed).length, 1)
    assert.ok(!(await list()).items.some(i => i.id === teamSuggestion))
    const history = await list(owner, workspace, 'done')
    assert.equal(history.items.length, 1)
    assert.equal(history.items[0].completion!.action, 'rejected')
    assert.equal(history.items[0].completion!.actorId, owner)
    assert.deepEqual(history.items[0].actions, ['undo_reject'])
    assert.equal(pushes.length, 1)
    const undo = { workspaceId: workspace, type: 'suggestion' as const, id: teamSuggestion, action: 'undo_reject' as const }
    assert.equal((await store.command(owner, undo)).changed, true)
    assert.equal((await store.command(owner, undo)).changed, false)
    assert.ok((await list()).items.some(i => i.id === teamSuggestion))
    assert.equal((await list(owner, workspace, 'done')).items.length, 1, 'undo retains the audit receipt')
    assert.equal((await pool.query('SELECT state FROM attention_matters WHERE id=$1', [matter])).rows[0].state, 'waiting')
  })
  await t.test('task and suggestion snooze wake exactly at the persisted due time, with live invalidation and no polling', async () => {
    const due = new Date(now.getTime() + 60_123)
    for (const [type, id] of [['task', issue], ['suggestion', teamSuggestion]] as const) {
      const command = { workspaceId: workspace, type, id, action: 'snooze' as const, until: due.toISOString() }
      assert.equal((await store.command(owner, command)).changed, true)
      assert.equal((await store.command(owner, command)).changed, false)
    }
    assert.equal((await list()).items.length, 0)
    assert.equal((await list(owner, workspace, 'snoozed')).items.length, 2)
    assert.equal((await store.pendingCounts(owner, workspace)).count, 0, 'badge excludes both snoozed rows')
    assert.equal((await store.pendingCounts(peer, workspace)).count, 1, 'badge respects viewer scope')
    assert.equal((await list(peer)).items.length, 1, 'personal snooze never hides a teammate task')
    const before = pushes.length
    now = new Date(due.getTime() - 1)
    await store.expire()
    assert.equal((await list(owner, workspace, 'snoozed')).items.length, 2)
    assert.equal(pushes.length, before)
    now = due
    await store.expire()
    assert.equal((await list(owner, workspace, 'snoozed')).items.length, 0)
    assert.equal(pushes.length, before + 1)
    assert.deepEqual(pushes.at(-1), [owner, workspace])
    assert.equal((await list()).items.length, 2)
    await store.expire()
    assert.equal(pushes.length, before + 1)
    assert.equal(arms.length, 4)
  })
  await t.test('concurrent expiry commits both snooze tables before notifying once', async () => {
    const unavailable = new Error('fixture checkout failed')
    const closedPool = new Pool({ connectionString: target })
    t.mock.method(closedPool, 'connect', async () => { throw unavailable })
    try {
      const failed = new InboxStore(closedPool, store.guard, async () => assert.fail('nothing committed'), store.arm)
      await assert.rejects(failed.expire(), error => error === unavailable)
    } finally { await closedPool.end() }
    const user = stranger, due = now.toISOString()
    for (const [table, type] of [['inbox_snoozes', 'task'], ['inbox_conversation_snoozes', 'conversation']]) {
      await pool.query(`INSERT INTO ${table}("workspaceId","userId","itemType","itemId","snoozedUntil") VALUES($1,$2,$3,$4,$5)`,
        [workspace, user, type, randomUUID(), due])
    }
    const count = async () => Number((await admin.query(`SELECT
      (SELECT count(*) FROM ${schema}.inbox_snoozes WHERE "userId"=$1) +
      (SELECT count(*) FROM ${schema}.inbox_conversation_snoozes WHERE "userId"=$1) AS n`, [user])).rows[0].n)
    const seen: number[] = []
    const expire = new InboxStore(pool, store.guard, async () => { seen.push(await count()) }, store.arm, () => now)
    await pool.query(`CREATE FUNCTION refuse_expiry() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'expiry rejected'; END $$;
      CREATE TRIGGER refuse_expiry BEFORE DELETE ON inbox_conversation_snoozes FOR EACH ROW EXECUTE FUNCTION refuse_expiry()`)
    try {
      await assert.rejects(expire.expire(), { code: 'P0001', message: 'expiry rejected' })
      assert.equal(await count(), 2)
      assert.deepEqual(seen, [])
    } finally {
      await pool.query('DROP TRIGGER refuse_expiry ON inbox_conversation_snoozes; DROP FUNCTION refuse_expiry()')
    }
    const sweep = await measured(() => Promise.all([expire.expire(), expire.expire()]))
    assert.deepEqual(seen, [0], 'an independent connection sees both committed deletions before the sole notification')
    assert.equal(sweep.statements, 3, 'two autonomous sweeps and the callback read')
  })

  await t.test('manual reopen is idempotent; expired or malformed times are rejected', async () => {
    await store.command(owner, { workspaceId: workspace, type: 'task', id: issue, action: 'snooze', until: new Date(now.getTime() + 60_000).toISOString() })
    const reopen = { workspaceId: workspace, type: 'task' as const, id: issue, action: 'reopen' as const }
    assert.equal((await store.command(owner, reopen)).changed, true)
    assert.equal((await store.command(owner, reopen)).changed, false)
    await assert.rejects(store.command(owner, { ...reopen, action: 'snooze', until: now.toISOString() }), { code: 'inboxInvalid' })
  })
  await t.test('accepted suggestion and answered question receipts commit or roll back with the actual write', async () => {
    const tx = await pool.connect()
    try {
      await tx.query('BEGIN')
      await tx.query('UPDATE suggestions SET "dismissedAt"=now() WHERE id=$1', [teamSuggestion])
      assert.equal((await list(owner, workspace, 'done')).items.length, 1)
      await tx.query('ROLLBACK')
    } finally { tx.release() }
    await pool.query('UPDATE suggestions SET "dismissedAt"=now() WHERE id=$1', [teamSuggestion])
    const message = randomUUID()
    await pool.query('INSERT INTO run_messages(id,"runId","userId",text) VALUES($1,$2,$3,\'answer\') ON CONFLICT DO NOTHING', [message, run, owner])
    await pool.query('INSERT INTO run_messages(id,"runId","userId",text) VALUES($1,$2,$3,\'answer\') ON CONFLICT DO NOTHING', [message, run, owner])
    const done = await list(owner, workspace, 'done')
    assert.equal(done.items.length, 3)
    assert.ok(done.items.some(i => i.completion!.action === 'accepted'))
    assert.equal(done.items.filter(i => i.completion!.action === 'answered').length, 1)
    await assert.rejects(reject(), { code: 'inboxConflict' })
    assert.equal((await list(peer, workspace, 'done')).items.length, 1, 'teammates see task receipts, never private suggestions')
  })
  await t.test('Factory human answers, approvals and successful merges create one source-bound receipt', async () => {
    const task = randomUUID(), attempt = randomUUID(), candidate = randomUUID(), question = randomUUID(), answer = randomUUID(), merge = randomUUID()
    const sourceEvent = randomUUID()
    await pool.query(`INSERT INTO coordinator_events(id,"userId","issueId",kind,"dedupeKey",payload,tier)
      VALUES($1,$2,$3,'user_message',$4,'{}','background')`, [sourceEvent, owner, issue, 'inbox-'+sourceEvent])
    await pool.query(`INSERT INTO factory_tasks(id,"userId","issueId","sourceEventId",route,stage,status,"attemptId",reason,"workspaceId")
      VALUES($1,$2,$3,$4,'{}','approval','pending',$5,'fixture',$6)`, [task, owner, issue, sourceEvent, attempt, workspace])
    await pool.query(`INSERT INTO factory_attempts(id,"taskId",stage,ordinal,position,status,"runId",reason)
      VALUES($1,$2,'approval',1,1,'pending',$3,'fixture')`, [attempt, task, run])
    await pool.query(`INSERT INTO factory_questions(id,"userId","issueId","taskId","attemptId",stage,"originRunId","originSessionId","originRevision","waitingBinding",kind,question,request,status,reason,"sourceEventId")
      VALUES($1,$2,$3,$4,$5,'execute',$6,'synthetic',1,'{}','context','fixture','{}','waiting_user','fixture',$7)`, [question, owner, issue, task, attempt, run, randomUUID()])
    await pool.query(`UPDATE factory_tasks SET stage='execute' WHERE id=$1`, [task])
    await pool.query(`UPDATE agent_runs SET status='running' WHERE id=$1`, [run])
    assert.ok((await list(owner, workspace, 'pending')).items.some(item => item.id === issue), 'a waiting Factory question is a snoozable Inbox Task even while its run is active')
    assert.ok(!(await list(peer, workspace, 'pending')).items.some(item => item.id === issue), 'a private question cannot make the Task pending for another member')
    await pool.query(`UPDATE factory_tasks SET stage='approval' WHERE id=$1`, [task])
    await pool.query(`UPDATE factory_questions SET "answerId"=$2,"answerSource"='human',"answeredAt"=now() WHERE id=$1`, [question, answer])
    await pool.query("UPDATE factory_tasks SET stage='spec',status='passed' WHERE id=$1", [task])
    assert.equal((await list()).items.find(item => item.id === issue)?.reason, 'review')
    await pool.query("UPDATE factory_tasks SET status='blocked' WHERE id=$1", [task])
    assert.equal((await list()).items.find(item => item.id === issue)?.reason, 'blocked')
    await pool.query("UPDATE factory_tasks SET stage='monitor' WHERE id=$1", [task])
    assert.ok(!(await list()).items.some(item => item.id === issue), 'a retired stage cannot create a blocked task')
    for (const stage of ['approval', 'publish']) {
      await pool.query("UPDATE factory_tasks SET stage=$2,status='passed' WHERE id=$1", [task, stage])
      assert.ok(!(await list()).items.some(item => item.id === issue), stage + ' after approval cannot ask for another decision')
    }
    await pool.query("UPDATE factory_tasks SET stage='approval',status='pending' WHERE id=$1", [task])
    assert.equal((await list()).items.find(item => item.id === issue)?.attentionKind, 'pr_review')
    await pool.query("UPDATE coordinator_events SET kind='matter_handoff' WHERE id=$1", [sourceEvent])
    assert.ok(!(await list()).items.some(item => item.id === issue), 'an unverified Factory source cannot create an approval')
    await pool.query("UPDATE coordinator_events SET kind='user_message' WHERE id=$1", [sourceEvent])
    await pool.query(`INSERT INTO run_messages(id,"runId","userId",text) VALUES($1,$2,$3,'answer')`, [answer, run, owner])
    await pool.query(`INSERT INTO factory_approvals(id,"taskId","candidateId","attemptId","userId","eventId",request,candidate,action,target,evidence,"approvedRevision","publishAttemptId","publishRevision","expiresAt","principalId")
      VALUES($1,$2,$3,$4,$5,$6,'{}','{}','deploy_preview','fixture','{}',1,$4,1,now()+interval '1 day','human')`, [randomUUID(), task, candidate, attempt, owner, randomUUID()])
    await pool.query(`INSERT INTO factory_candidates(id,"taskId",sha,repository,environment,scope,"runId")
      VALUES ($1,$2,repeat('a',40),'example/example','fixture','repo',$3)`, [candidate, task, run])
    await pool.query('UPDATE factory_tasks SET "candidateId"=$2 WHERE id=$1', [task, candidate])
    await pool.query(`INSERT INTO factory_merges(id,"taskId","candidateId","userId","eventId","pullRequestUrl",sha,status,source)
      VALUES($1,$2,$3,$4,$5,'https://github.com/example/example/pull/1',repeat('a',40),'merging','mikka')`, [merge, task, candidate, owner, randomUUID()])
    assert.equal((await list(owner, workspace, 'done')).items.length, 5, 'reserving a merge is not completion')
    assert.equal((await list()).items.find(item => item.id === issue)?.attentionKind, 'pr_review')
    await pool.query(`UPDATE factory_merges SET status='merged',"headSha"=sha WHERE id=$1`, [merge])
    await pool.query(`UPDATE factory_merges SET status='merged' WHERE id=$1`, [merge])
    assert.ok(!(await list()).items.some(item => item.id === issue))
    const actions = (await list(owner, workspace, 'done')).items.map(i => i.completion!.action)
    assert.equal(actions.length, 6)
    assert.equal(actions.filter(a => a === 'approved').length, 1)
    assert.equal(actions.filter(a => a === 'merged').length, 1)
    assert.equal(actions.filter(a => a === 'answered').length, 2, 'the question and its display message deduplicate')
  })
  await t.test('keyset pagination preserves equal-time receipts and workspace isolation', async () => {
    await pool.query(`UPDATE inbox_history SET "createdAt"='2030-01-01T00:00:00.123456Z'`)
    const seen = new Set<string>()
    let cursor: string | undefined
    do {
      const page = await list(owner, workspace, 'done', 1, cursor)
      assert.ok(page.historySince)
      assert.equal(page.items.length, 1)
      const id = page.items[0].completion!.id
      assert.ok(!seen.has(id)); seen.add(id)
      cursor = page.nextCursor ?? undefined
    } while (cursor)
    assert.equal(seen.size, 6)
    assert.equal((await list(owner, other, 'done')).items.length, 0)
    await assert.rejects(list(owner, workspace, 'done', 50, 'invalid'), { code: 'inboxInvalid' })
  })
  await t.test('failed side, fork, subagent, or soft-deleted runs never pollute primary task or standalone Inbox attention', async () => {
    const cleanIssue = randomUUID(), agent = randomUUID(), standaloneThreads: string[] = [], standaloneRuns: string[] = []
    await pool.query(`INSERT INTO issues(id,"userId",title,content,status,priority,scope,number,"workspaceId","ownershipState") VALUES($1,$2,'Clean','{"attrs":{"mikka":{}}}','todo','normal','workspace',99,$3,'bound')`, [cleanIssue, owner, workspace])
    await pool.query(`INSERT INTO resource_access_policies(kind,id,"workspaceId","ownerId",visibility,provenance) VALUES('task',$1,$2,$3,'shared','created')`, [cleanIssue, workspace, owner])
    try {
      await pool.query(`INSERT INTO agent_runs(id,"userId","issueId","agentId","workspaceId",status,outcome,"deletedAt","createdAt") VALUES($1,$2,$3,$4,$5,'succeeded','done',NULL,now()-interval '2 minutes'),($6,$2,$3,$4,$5,'failed','failed',now(),now())`, [randomUUID(), owner, cleanIssue, agent, workspace, randomUUID()])
      for (const rel of ['side', 'fork', 'subagent'] as const) {
        const stThread = randomUUID(), stRun = randomUUID()
        standaloneThreads.push(stThread); standaloneRuns.push(stRun)
        await pool.query('INSERT INTO threads(id,workspace_id,owner_id) VALUES($1,$2,$3)', [stThread, workspace, owner])
        await pool.query(`INSERT INTO agent_runs(id,"userId","issueId","agentId","workspaceId",status,outcome,"threadRelation","createdAt") VALUES($1,$2,$3,$4,$5,'failed','failed',$6,now()-interval '1 minute'),($7,$8,$3,$4,$5,'waiting_input','needs_input',$6,now()-interval '30 seconds')`, [randomUUID(), owner, cleanIssue, agent, workspace, rel, randomUUID(), peer])
        await pool.query(`INSERT INTO agent_runs(id,"userId","agentId","workspaceId",status,outcome,"threadRelation",thread_id) VALUES($1,$2,$3,$4,'failed','failed',$5,$6)`, [stRun, owner, agent, workspace, rel, stThread])
      }
      const ownerPending = (await list(owner, workspace, 'pending')).items
      assert.deepEqual([(await readTaskAttention(pool, owner, workspace, [cleanIssue])).has(cleanIssue), ownerPending.some(i => i.id === cleanIssue || standaloneRuns.includes(i.id)), (await list(peer, workspace, 'pending')).items.some(i => i.id === cleanIssue)], [false, false, false])
    } finally {
      await pool.query('DELETE FROM agent_runs WHERE "issueId"=$1 OR id=ANY($2::uuid[])', [cleanIssue, standaloneRuns])
      await pool.query('DELETE FROM threads WHERE id=ANY($1::uuid[])', [standaloneThreads])
      await pool.query('DELETE FROM resource_access_policies WHERE kind=\'task\' AND id=$1', [cleanIssue])
      await pool.query('DELETE FROM issues WHERE id=$1', [cleanIssue])
    }
  })
  await t.test('HTTP authentication, origin, workspace token scope and validation', async () => {
    const url = `https://mikka.test/api/inbox?workspaceId=${workspace}`
    const get = () => new Request(url)
    assert.equal((await handleInbox(get(), null, store)).status, 401)
    assert.equal((await handleInbox(get(), { id: owner, [tokenWorkspace]: other }, store)).status, 403)
    const response = await handleInbox(get(), { id: owner }, store)
    assert.equal(response.status, 200)
    assert.equal((await response.json()).historyBackfilled, false)
    assert.equal((await handleInbox(new Request('https://mikka.test/api/inbox?tab=wrong'), { id: owner }, store)).status, 422)
    const command = { workspaceId: workspace, type: 'task', id: issue, action: 'reopen' }
    assert.equal((await handleInbox(new Request(url, { method: 'POST', body: JSON.stringify(command) }), { id: owner }, store)).status, 403)
    assert.equal((await handleInbox(new Request(url, { method: 'POST', headers: { origin: 'https://mikka.test' }, body: JSON.stringify(command) }), { id: owner }, store)).status, 200)
    assert.equal((await handleInbox(new Request(url, { method: 'POST', headers: { origin: 'https://mikka.test' }, body: '{' }), { id: owner }, store)).status, 422)
    await pool.query(`UPDATE mikka_workspace_members SET status='suspended' WHERE "workspaceId"=$1 AND "userId"=$2`, [workspace, owner])
    assert.equal((await handleInbox(get(), { id: owner }, store)).status, 403)
    await pool.query(`UPDATE mikka_workspace_members SET status='active' WHERE "workspaceId"=$1 AND "userId"=$2`, [workspace, owner])
  })
  await t.test('botId filter, canonical workStatus, attentionKind, and factory metadata align across list, counts, and HTTP', async () => {
    const botA = randomUUID(), botB = randomUUID(), foreignBot = randomUUID()
    const issueA = randomUUID(), issueB = randomUUID(), runA = randomUUID(), threadA = randomUUID(), threadConv = randomUUID(), convRun = randomUUID()
    const taskA = randomUUID(), attemptA = randomUUID(), sourceA = randomUUID()
    for (const [id, ws] of [[botA, workspace], [botB, workspace], [foreignBot, other]]) {
      await pool.query('INSERT INTO bots(id,"workspaceId","ownerId",name) VALUES($1::uuid,$2,$3,$1::text)', [id, ws, owner])
    }
    for (const [id, num] of [[issueA, 901], [issueB, 902]] as const) {
      await pool.query(`INSERT INTO issues(id,"userId",title,content,status,priority,scope,number,"workspaceId","ownershipState")
        VALUES($1,$2,$3,'{"attrs":{"mikka":{}}}','todo','normal','workspace',$4,$5,'bound')`, [id, owner, `Bot issue ${num}`, num, workspace])
      await pool.query(`INSERT INTO resource_access_policies(kind,id,"workspaceId","ownerId",visibility,provenance)
        VALUES('task',$1,$2,$3,'private','created')`, [id, workspace, owner])
    }
    await pool.query('INSERT INTO threads(id,workspace_id,owner_id,bot_id,issue_id) VALUES($1,$2,$3,$4,$7),($5,$2,$3,$6,NULL)', [threadA, workspace, owner, botA, threadConv, botB, issueA])
    await pool.query(`INSERT INTO agent_runs(id,"userId","issueId","botId","agentId","workspaceId",status,thread_id)
      VALUES($1,$2,$3,$4,$5,$6,'running',$7)`, [runA, owner, issueA, botA, randomUUID(), workspace, threadA])
    await pool.query(`INSERT INTO agent_runs(id,"userId","botId","agentId","workspaceId",status,outcome,thread_id,prompt,"promptTaskStart","promptTaskLength")
      VALUES($1,$2,$3,$4,$5,'failed','failed',$6,'Bot B failed',0,12)`, [convRun, owner, botB, randomUUID(), workspace, threadConv])
    await pool.query(`INSERT INTO coordinator_events(id,"userId","botId","issueId",kind,"dedupeKey",payload,tier)
      VALUES($1,$2,$3,$4,'user_message',$5,'{}','background')`, [sourceA, owner, botA, issueA, `inbox-bot-${sourceA}`])
    await pool.query(`INSERT INTO factory_tasks(id,"userId","workspaceId","botId","issueId","sourceEventId",route,stage,status,revision,"attemptId",reason)
      VALUES($1,$2,$3,$4,$5,$6,'{}','spec','passed',3,$7,'Spec ready')`, [taskA, owner, workspace, botA, issueA, sourceA, attemptA])
    await pool.query(`INSERT INTO factory_attempts(id,"taskId",stage,ordinal,position,status,"runId",reason)
      VALUES($1,$2,'spec',1,1,'passed',$3,'Spec ready')`, [attemptA, taskA, runA])

    // Newer work by another Bot on the same issue cannot take over an approval.
    const otherThread = randomUUID(), runB = randomUUID()
    await pool.query('INSERT INTO threads(id,workspace_id,owner_id,bot_id,issue_id) VALUES($1,$2,$3,$4,$5)', [otherThread, workspace, owner, botB, issueA])
    await pool.query(`INSERT INTO agent_runs(id,"userId","issueId","botId","agentId","workspaceId",status,thread_id,"createdAt")
      VALUES($1,$2,$3,$4,$5,$6,'running',$7,now()+interval '1 second')`, [runB, owner, issueA, botB, randomUUID(), workspace, otherThread])

    await pool.query("UPDATE threads SET title='Private first request' WHERE id=$1",[threadA])
    await pool.query("UPDATE agent_runs SET \"titleSource\"='generated', title='Plan for Bot A' WHERE id=$1",[runA])
    await pool.query("UPDATE agent_runs SET \"titleSource\"='generated', title='Review for Bot B' WHERE id=$1",[runB])
    // Filter by botA: returns only issueA with spec_review metadata
    const listA = await store.list(owner, workspace, 'pending', 50, undefined, botA)
    assert.deepEqual(listA.items.map(i => i.id), [issueA])
    assert.equal(listA.items[0].workStatus, 'needs_you')
    assert.equal(listA.items[0].attentionKind, 'spec_review')
    assert.equal(listA.items[0].needsYouKind, 'spec_review')
    assert.equal(listA.items[0].threadId, threadA)
    assert.equal(listA.items[0].title, 'Plan for Bot A')
    assert.equal(listA.items[0].runId, runA)
    assert.equal(listA.items[0].botId, botA)
    assert.equal(listA.items[0].factoryTaskId, taskA)
    assert.equal(listA.items[0].factoryRevision, 3)
    assert.equal(listA.items[0].factoryStage, 'spec')
    assert.deepEqual(await store.pendingCounts(owner, workspace, botA), { count: 1, suggestionCount: 0 })

    // Even a single available Thread must have an explicit task or attempt association.
    await pool.query('UPDATE factory_attempts SET "runId"=NULL WHERE id=$1', [attemptA])
    const links = async () => (await store.list(owner, workspace, 'pending', 50, undefined, botA)).items.map(i => [i.threadId, i.runId])
    assert.deepEqual(await links(), [[null, null]])
    // An issue-only gate cannot choose between two independent Threads on the same Bot.
    const sibling = randomUUID()
    await pool.query('INSERT INTO threads(id,workspace_id,owner_id,bot_id,issue_id) VALUES($1,$2,$3,$4,$5)', [sibling, workspace, owner, botA, issueA])
    await pool.query(`INSERT INTO agent_runs(id,"userId","issueId","botId","agentId","workspaceId",status,thread_id,"createdAt")
      VALUES($1,$2,$3,$4,$5,$6,'running',$7,now()+interval '2 seconds')`, [randomUUID(), owner, issueA, botA, randomUUID(), workspace, sibling])
    assert.deepEqual(await links(), [[null, null]])
    await pool.query('UPDATE factory_attempts SET "runId"=$2 WHERE id=$1', [attemptA, runA])
    assert.deepEqual(await links(), [[threadA, runA]])
    await pool.query('UPDATE bots SET "archivedAt"=now() WHERE id=$1', [botA])
    assert.deepEqual(await links(), [])
    assert.deepEqual(await store.pendingCounts(owner, workspace, botA), { count: 0, suggestionCount: 0 })
    await pool.query('UPDATE bots SET "archivedAt"=NULL WHERE id=$1', [botA])
    await pool.query('UPDATE threads SET issue_id=NULL WHERE id=$1', [threadA])
    assert.deepEqual(await links(), [[null, null]])
    await pool.query('UPDATE threads SET issue_id=$2 WHERE id=$1', [threadA, issueA])

    // Filter by botB via HTTP GET (list + count): returns only botB failed conversation
    const httpListB = await handleInbox(new Request(`https://mikka.test/api/inbox?workspaceId=${workspace}&botId=${botB}`), { id: owner }, store)
    assert.equal(httpListB.status, 200)
    const bodyB = await httpListB.json()
    assert.deepEqual(bodyB.items.map((i: { id: string }) => i.id), [convRun])
    assert.equal(bodyB.items[0].workStatus, 'blocked')
    assert.equal(bodyB.items[0].attentionKind, 'failed')
    assert.equal(bodyB.items[0].threadId, threadConv)
    assert.equal(bodyB.items[0].botId, botB)
    const httpCountB = await handleInbox(new Request(`https://mikka.test/api/inbox?workspaceId=${workspace}&count=1&botId=${botB}`), { id: owner }, store)
    assert.deepEqual(await httpCountB.json(), { count: 1, suggestionCount: 0 })

    // Foreign bot returns 0 items and 0 counts; invalid botId returns 422
    assert.deepEqual((await store.list(owner, workspace, 'pending', 50, undefined, foreignBot)).items, [])
    assert.deepEqual(await store.pendingCounts(owner, workspace, foreignBot), { count: 0, suggestionCount: 0 })
    assert.equal((await handleInbox(new Request(`https://mikka.test/api/inbox?workspaceId=${workspace}&botId=not-a-uuid`), { id: owner }, store)).status, 422)

    // Receipt identity comes from the dismissed attempt. A later task may
    // change Bot, Thread, and revision without changing the issue.
    const dismissed = async (filter?: string) => (await store.list(owner, workspace, 'done', 50, undefined, filter))
      .items.find(row => row.id === issueA && row.completion?.runId === runA)
    await store.command(owner, { workspaceId: workspace, type: 'task', id: issueA, action: 'dismiss' })
    assert.deepEqual((await dismissed(botA))?.actions, ['reopen'])
    const taskB = randomUUID(), attemptB = randomUUID(), sourceB = randomUUID()
    await pool.query(`INSERT INTO coordinator_events(id,"userId","botId","issueId",kind,"dedupeKey",payload,tier)
      VALUES($1,$2,$3,$4,'user_message',$5,'{}','background')`, [sourceB, owner, botB, issueA, `inbox-bot-${sourceB}`])
    await pool.query(`INSERT INTO factory_tasks(id,"userId","workspaceId","botId","issueId","sourceEventId",route,stage,status,revision,"attemptId",reason,"updatedAt")
      VALUES($1,$2,$3,$4,$5,$6,'{}','approval','pending',9,$7,'Report ready',now()+interval '1 second')`, [taskB, owner, workspace, botB, issueA, sourceB, attemptB])
    await pool.query(`INSERT INTO factory_attempts(id,"taskId",stage,ordinal,position,status,"runId",reason)
      VALUES($1,$2,'approval',1,1,'pending',$3,'Report ready')`, [attemptB, taskB, runB])
    const pendingB = (await store.list(owner, workspace, 'pending', 50, undefined, botB)).items.find(row => row.id === issueA)
    assert.equal(pendingB?.title, 'Review for Bot B')
    assert.equal((await dismissed(botA))?.title, 'Plan for Bot A')
    assert.partialDeepStrictEqual(pendingB, { botId: botB, threadId: otherThread, runId: runB, factoryTaskId: taskB })
    assert.partialDeepStrictEqual(await dismissed(botA), {
      runId: runA, threadId: threadA, botId: botA, factoryTaskId: taskA, factoryRevision: null, factoryStage: null,
      pending: false, canReply: false, completion: { runId: runA, action: 'dismissed' },
    })
    assert.deepEqual((await dismissed())?.actions, [])
    assert.equal(await dismissed(botB), undefined)
    await store.command(owner, { workspaceId: workspace, type: 'task', id: issueA, action: 'dismiss' })
    assert.deepEqual((await dismissed())?.actions, [], 'a later dismissal cannot reopen an earlier one')
    const receipts = (await store.list(owner, workspace, 'done', 1, undefined, botA))
    assert.deepEqual(receipts.items.map(row => row.runId), [runA])
    assert.equal(receipts.nextCursor, null, 'the Bot filter is applied before the keyset limit')
    await pool.query('UPDATE threads SET archived_at=now() WHERE id=$1', [threadA])
    assert.equal((await dismissed(botA))?.threadId, null)
    assert.doesNotMatch((await dismissed(botA))!.title,/Plan for Bot A|Private first request|Review for Bot B/)
    await pool.query('UPDATE agent_runs SET "deletedAt"=now() WHERE id=$1', [runA])
    assert.equal(await dismissed(botA), undefined)
    const noLongerAvailable = (await store.list(owner, workspace, 'done', 50)).items
      .find(row => row.id === issueA && row.completion?.runId !== runB)
    assert.partialDeepStrictEqual(noLongerAvailable, {
      botId: null, threadId: null, runId: null, factoryTaskId: null, completion: { runId: null },
    })

    // Done tab with action='answered' projects workStatus='done', attentionKind='answered_question', and needsYouKind=null
    const done = await store.list(owner, workspace, 'done', 50)
    const answered = done.items.find(i => i.completion?.action === 'answered')
    assert.ok(answered)
    assert.equal(answered.workStatus, 'done')
    assert.equal(answered.attentionKind, 'answered_question')
    assert.equal(answered.needsYouKind, null)

    // Privacy / Bot ACL: teammate cannot see or filter by a peer's private Bot on shared task runs
    const privatePeerBot = randomUUID(), sharedIssue = randomUUID(), sharedRun = randomUUID()
    await pool.query('INSERT INTO bots(id,"workspaceId","ownerId",name) VALUES($1,$2,$3,\'Private Bot\')', [privatePeerBot, workspace, owner])
    await pool.query(`INSERT INTO resource_access_policies(kind,id,"workspaceId","ownerId",visibility,provenance)
      VALUES('bot',$1,$2,$3,'private','created')`, [privatePeerBot, workspace, owner])
    await pool.query(`INSERT INTO issues(id,"userId",title,content,status,priority,scope,number,"workspaceId","ownershipState")
      VALUES($1,$2,'Shared task with private bot','{"attrs":{"mikka":{}}}','todo','normal','workspace',903,$3,'bound')`, [sharedIssue, owner, workspace])
    await pool.query(`INSERT INTO resource_access_policies(kind,id,"workspaceId","ownerId",visibility,provenance)
      VALUES('task',$1,$2,$3,'shared','created')`, [sharedIssue, workspace, owner])
    await pool.query(`INSERT INTO agent_runs(id,"userId","issueId","botId","agentId","workspaceId",status,outcome)
      VALUES($1,$2,$3,$4,$5,$6,'waiting_input','needs_input')`, [sharedRun, owner, sharedIssue, privatePeerBot, randomUUID(), workspace])
    const peerItems = (await store.list(peer, workspace, 'pending', 50)).items
    const peerShared = peerItems.find(i => i.id === sharedIssue)
    assert.ok(peerShared)
    assert.equal(peerShared.botId, null, 'private Bot UUID must not leak to teammates via shared runs')
    assert.deepEqual((await store.list(peer, workspace, 'pending', 50, undefined, privatePeerBot)).items, [])
    assert.deepEqual(await store.pendingCounts(peer, workspace, privatePeerBot), { count: 0, suggestionCount: 0 })
    // Once the Bot is discoverable (shared), the teammate sees its botId and can filter by it
    await pool.query(`UPDATE resource_access_policies SET visibility='shared' WHERE kind='bot' AND id=$1`, [privatePeerBot])
    const peerDiscoverable = await store.list(peer, workspace, 'pending', 50, undefined, privatePeerBot)
    assert.deepEqual(peerDiscoverable.items.map(i => i.id), [sharedIssue])
    assert.equal(peerDiscoverable.items[0].botId, privatePeerBot)
    assert.deepEqual(await store.pendingCounts(peer, workspace, privatePeerBot), { count: 1, suggestionCount: 0 })
    await store.command(peer, { workspaceId: workspace, type: 'task', id: sharedIssue, action: 'dismiss' })
    const peerDone = async (filter?: string) => (await store.list(peer, workspace, 'done', 50, undefined, filter))
      .items.find(row => row.id === sharedIssue)
    assert.partialDeepStrictEqual(await peerDone(privatePeerBot), { botId: privatePeerBot, threadId: null, factoryTaskId: null })
    await pool.query(`UPDATE resource_access_policies SET visibility='private' WHERE kind='bot' AND id=$1`, [privatePeerBot])
    assert.equal(await peerDone(privatePeerBot), undefined)
    assert.partialDeepStrictEqual(await peerDone(), { botId: null, threadId: null, runId: null, completion: { runId: null } })
    await pool.query(`UPDATE resource_access_policies SET visibility='private' WHERE kind='task' AND id=$1`, [sharedIssue])
    assert.equal(await peerDone(), undefined)
  })
  await t.test('cancelling a later direct turn keeps earlier dismissals visible without reviving them', async () => {
    const thread = randomUUID(), task = randomUUID(), first = randomUUID(), later = randomUUID()
    const repo = randomUUID(), agent = randomUUID(), attempt = randomUUID(), latest = randomUUID()
    const environmentId = randomUUID()
    const definition = { factoryExecution: { entrypoint: 'thread' }, executionIdentity: { workspaceId: workspace, botId: teamBot },
      projectExecution: { workspaceId: workspace, environment: { id: environmentId } } }
    await pool.query('UPDATE bots SET "environmentId"=$2 WHERE id=$1', [teamBot, environmentId])
    await pool.query('INSERT INTO threads(id,workspace_id,owner_id,bot_id,environment_id) VALUES($1,$2,$3,$4,$5)', [thread, workspace, owner, teamBot, environmentId])
    await pool.query(`INSERT INTO agent_runs(id,"userId","workspaceId","agentId","botId","deviceRepoId",thread_id,"agentDefinition",
      status,outcome,"dispatchKey","dispatchFingerprint")
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,'failed','failed',$9,$10)`,
    [first, owner, workspace, agent, teamBot, repo, thread, definition, `standalone:${randomUUID()}`, 'a'.repeat(64)])
    await pool.query(`INSERT INTO factory_tasks(id,"userId","workspaceId","threadId","botId","attemptId",route,stage,status,reason)
      VALUES($1,$2,$3,$4,$5,$6,$7,'clarify','failed','direct_turn')`, [task, owner, workspace, thread, teamBot, attempt, definition])
    await pool.query(`INSERT INTO factory_attempts(id,"taskId","runId",stage,ordinal,position,status,reason)
      VALUES($1,$2,$3,'clarify',1,1,'failed','first')`, [attempt, task, first])
    const request = { workspaceId: workspace, type: 'conversation' as const, id: first, action: 'dismiss' as const }
    const done = async () => (await store.list(owner, workspace, 'done', 50, undefined, teamBot)).items.find(row => row.id === first)
    const before = await store.pendingCounts(owner, workspace, teamBot)
    await store.command(owner, request)
    const receipt = await done()
    assert.deepEqual(receipt?.actions, ['reopen'])
    await pool.query(`INSERT INTO agent_runs(id,"userId","workspaceId","agentId","botId","deviceRepoId",thread_id,"agentDefinition",
      status,outcome,"continuesRunId") VALUES($1,$2,$3,$4,$5,$6,$7,$8,'failed','failed',$9)`,
    [later, owner, workspace, agent, teamBot, repo, thread, definition, first])
    await pool.query(`INSERT INTO factory_attempts(id,"taskId","runId",stage,ordinal,position,status,reason)
      VALUES($1,$2,$3,'clarify',2,2,'cancelled','stopped')`, [latest, task, later])
    await pool.query(`UPDATE factory_tasks SET "attemptId"=$1,status='cancelled' WHERE id=$2`, [latest, task])
    // The direct task is already cancelled even when the worker reports failure.
    const previous = await done()
    assert.deepEqual(previous?.completion, receipt?.completion)
    assert.deepEqual(previous?.actions, [])
    assert.equal((await store.pendingCounts(owner, workspace, teamBot)).count, before.count - 1)
    assert.ok(!(await list()).items.some(row => row.threadId === thread))
    await assert.rejects(store.command(owner, { ...request, action: 'reopen' }), { code: 'inboxNotFound' })
    await assert.rejects(store.command(owner, { ...request, id: later }), { code: 'inboxNotFound' })
    await pool.query("UPDATE agent_runs SET status='cancelled',outcome=NULL WHERE id=$1", [later])
    assert.deepEqual((await done())?.completion, receipt?.completion)
    await pool.query('UPDATE threads SET archived_at=now() WHERE id=$1', [thread])
    assert.equal(await done(), undefined)
    await pool.query('UPDATE threads SET archived_at=NULL WHERE id=$1', [thread])
    await pool.query("UPDATE factory_tasks SET status='revoked' WHERE id=$1", [task])
    assert.equal(await done(), undefined)
  })
})

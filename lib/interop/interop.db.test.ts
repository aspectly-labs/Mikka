// Agents and Bots read and message each other (decision 2026-11-19-2200),
// against a real PostgreSQL: a Bot, a run, a teammate's token and a service key
// each reach another person's thread, artifact, Bot and Drive only through the
// resource ACL of their own Workspace. Cross-tenant grants never apply.
import assert from 'node:assert/strict'
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { mock, test } from 'node:test'
import { Pool } from 'pg'
import { dbUrl, seedBot, seedUser, seedWorkspace } from '../../tests/support/workspace-admin-db'
import { isolateCoordinatorWakes } from '../../tests/support/coordinator-wake'

mock.module(new URL('../coordinator/decide.ts', import.meta.url).href, { namedExports: { invokeDecision: async () => null } })

test('interop reads, sends and Drive follow the ACL of the caller\'s own Workspace', { skip: !dbUrl, timeout: 120_000 }, async t => {
  const wakes = await isolateCoordinatorWakes(t)
  const pool = new Pool({ connectionString: dbUrl, max: 3 })
  const { pool: appPool } = await import('../db')
  const { workspacePool } = await import('../workspace-db')
  const users: string[] = []
  t.after(async () => {
    await wakes.flush()
    await pool.query('DELETE FROM coordinator_events WHERE "userId"=ANY($1)', [users])
    await pool.query('DELETE FROM drive_volumes WHERE "workspaceId" IN (SELECT "workspaceId" FROM mikka_workspace_members WHERE "userId"=ANY($1))', [users])
    await pool.query('DELETE FROM artifacts WHERE "userId"=ANY($1)', [users])
    await pool.query('DELETE FROM agent_runs WHERE "userId"=ANY($1)', [users])
    await pool.query('DELETE FROM agents WHERE "userId"=ANY($1)', [users])
    await pool.query('DELETE FROM bots WHERE "ownerId"=ANY($1)', [users])
    await pool.query('DELETE FROM issues WHERE "userId"=ANY($1)', [users])
    await Promise.all([pool.end(), appPool.end(), workspacePool.end()])
  })
  const { runInteropTool } = await import('./tools')
  const { botPrincipal, runPrincipal } = await import('./principal')

  const owner = await seedUser(pool, 'interop-owner'), teammate = await seedUser(pool, 'interop-teammate'), outsider = await seedUser(pool, 'interop-outsider')
  users.push(owner, teammate, outsider)
  const team = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }, { userId: teammate, role: 'member' }])
  const other = await seedWorkspace(pool, outsider, [{ userId: outsider, role: 'admin' }])
  const ownerBot = await seedBot(pool, team.id, owner), teammateBot = await seedBot(pool, team.id, teammate), outsiderBot = await seedBot(pool, other.id, outsider)
  const agent = randomUUID(), issue = randomUUID(), thread = randomUUID(), teammateRun = randomUUID(), artifact = randomUUID()
  await pool.query('INSERT INTO agents(id,"userId",harness,name) VALUES($1,$2,\'codex\',\'Interop agent\')', [agent, owner])
  await pool.query(`INSERT INTO issues(id,"userId","workspaceId",title,content,status,priority) VALUES($1,$2,$3,'Interop task','{"type":"doc"}','todo','normal')`, [issue, owner, team.id])
  await pool.query(`INSERT INTO agent_runs(id,"userId","agentId","workspaceId","issueId",status,report) VALUES($1,$2,$3,$4,$5,'succeeded',$6)`,
    [thread, owner, agent, team.id, issue, JSON.stringify({ summary: 'Shipped the parser' })])
  await pool.query('INSERT INTO run_chunks(id,"runId",seq,chunk) VALUES(gen_random_uuid(),$1,1,$2),(gen_random_uuid(),$1,2,$3)', [thread,
    JSON.stringify({ type: 'text-delta', delta: 'Parser ' }), JSON.stringify({ type: 'text-delta', delta: 'done.' })])
  const teammateAgent = randomUUID()
  await pool.query('INSERT INTO agents(id,"userId",harness,name) VALUES($1,$2,\'codex\',\'Teammate agent\')', [teammateAgent, teammate])
  await pool.query(`INSERT INTO agent_runs(id,"userId","agentId","workspaceId",status) VALUES($1,$2,$3,$4,'running')`, [teammateRun, teammate, teammateAgent, team.id])
  await pool.query(`INSERT INTO artifacts(id,"userId","workspaceId","runId","issueId",kind,title,"latestVersion") VALUES($1,$2,$3,$4,$5,'markdown','Design',1)`, [artifact, owner, team.id, thread, issue])
  await pool.query(`INSERT INTO artifact_versions(id,"artifactId",version,"storageKey","inlineContent",sha256,size,"authorName") VALUES($1,$2,1,'inline','# Design',$3,8,'Owner')`,
    [randomUUID(), artifact, createHash('sha256').update('# Design').digest('hex')])
  const grant = (kind: string, id: string, subjectKind: string, subjectId: string, capabilities: string[]) => pool.query(
    `INSERT INTO resource_access_grants("resourceKind","resourceId","subjectKind","subjectId",capabilities) VALUES($1,$2,$3,$4,$5)
     ON CONFLICT DO NOTHING`, [kind, id, subjectKind, subjectId, capabilities])

  const asOwnerBot = await botPrincipal(owner, ownerBot)
  const asTeammateBot = await botPrincipal(teammate, teammateBot)
  const asOutsiderBot = await botPrincipal(outsider, outsiderBot)
  const asTeammate = { kind: 'account' as const, userId: teammate, workspaceId: team.id }
  const notFound = { error: 'interop_not_found' }

  await t.test('private Thread history stays with its owner despite a legacy share or steer grant', async () => {
    const roots = async () => (await runInteropTool(asTeammateBot, 'list_threads', {}) as { threads: { rootRunId: string }[] }).threads.map(row => row.rootRunId)
    assert.deepEqual(await runInteropTool(asTeammateBot, 'read_thread_messages', { runId: thread }), notFound)
    await grant('thread', thread, 'bot', teammateBot, ['canReadContent', 'canSteer'])
    assert.deepEqual(await runInteropTool(asTeammateBot, 'read_thread_messages', { runId: thread }), notFound)
    assert.deepEqual(await runInteropTool(asTeammateBot, 'read_run_diff', { runId: thread }), notFound)
    assert.deepEqual(await runInteropTool(asTeammate, 'read_thread_messages', { runId: thread }), notFound)
    assert.deepEqual(await roots(), [teammateRun])
    const read = await runInteropTool(asOwnerBot, 'read_thread_messages', { runId: thread }) as { rootRunId: string; attempts: { summary: string; agentText: string }[] }
    assert.equal(read.rootRunId, thread)
    assert.equal(read.attempts[0]!.summary, 'Shipped the parser')
    assert.equal(read.attempts[0]!.agentText, 'Parser done.')
    assert.deepEqual(await runInteropTool(asTeammateBot, 'send_to_thread', { runId: thread, text: 'hello', key: 'k1' }), notFound)
    await pool.query(`UPDATE resource_access_grants SET capabilities='{canReadContent}'
      WHERE "resourceKind"='thread' AND "resourceId"=$1 AND "subjectKind"='bot' AND "subjectId"=$2`, [thread, teammateBot])
  })

  await t.test('a grant naming another tenant\'s resource never applies', async () => {
    await grant('thread', thread, 'bot', outsiderBot, ['canReadContent', 'canSteer'])
    await grant('artifact', artifact, 'bot', outsiderBot, ['canReadContent'])
    assert.deepEqual(await runInteropTool(asOutsiderBot, 'read_thread_messages', { runId: thread }), notFound)
    assert.deepEqual(await runInteropTool(asOutsiderBot, 'read_artifact', { artifactId: artifact }), notFound)
    assert.deepEqual(await runInteropTool(asOutsiderBot, 'send_to_thread', { runId: thread, text: 'x', key: 'k2' }), notFound)
    assert.deepEqual(await runInteropTool(asOutsiderBot, 'list_artifacts', {}), { artifacts: [] })
    assert.deepEqual(await runInteropTool(asOutsiderBot, 'drive_list', { scope: 'thread', scopeId: thread }), notFound)
  })

  await t.test('artifacts: a run reads only what its owner or its own grant allows', async () => {
    const asRun = await runPrincipal(teammate, teammateRun)
    assert.deepEqual(await runInteropTool(asRun, 'read_artifact', { artifactId: artifact }), notFound)
    // The thread grant above belongs to the Bot, not to this run.
    await grant('artifact', artifact, 'run', teammateRun, ['canReadContent'])
    // The artifact's thread is private: a grant on the artifact alone does not open it.
    assert.deepEqual(await runInteropTool(asRun, 'read_artifact', { artifactId: artifact }), notFound)
    await grant('thread', thread, 'run', teammateRun, ['canReadContent'])
    const read = await runInteropTool(asRun, 'read_artifact', { artifactId: artifact }) as { content: string; version: number }
    assert.equal(read.content, '# Design')
    assert.equal(read.version, 1)
  })

  await t.test('a removed member\'s Bot reads nothing, whatever it was granted', async () => {
    await pool.query('UPDATE mikka_workspace_members SET status=\'suspended\' WHERE "workspaceId"=$1 AND "userId"=$2', [team.id, teammate])
    try {
      assert.deepEqual(await runInteropTool(asTeammateBot, 'read_thread_messages', { runId: thread }), notFound)
    } finally {
      await pool.query('UPDATE mikka_workspace_members SET status=\'active\' WHERE "workspaceId"=$1 AND "userId"=$2', [team.id, teammate])
    }
  })

  await t.test('own Bot messages wake only its owner and remain idempotent without a grant', async () => {
    const sameOwnerBot = await seedBot(pool, team.id, owner)
    const sender = await botPrincipal(owner, sameOwnerBot)
    const send = { botId: ownerBot, text: 'Please review the parser', key: 'review-1' }
    await grant('bot', ownerBot, 'bot', teammateBot, ['canDiscover', 'canSteer'])
    assert.deepEqual(await runInteropTool(asTeammateBot, 'send_to_bot', send), notFound)
    const first = await runInteropTool(sender, 'send_to_bot', send) as { eventId: string; duplicate: boolean }
    assert.equal(first.duplicate, false)
    const again = await runInteropTool(sender, 'send_to_bot', send) as { eventId: string; duplicate: boolean }
    assert.deepEqual(again, { eventId: first.eventId, duplicate: true })
    const { rows: [event] } = await pool.query('SELECT "userId","botId",kind,tier,payload FROM coordinator_events WHERE id=$1', [first.eventId])
    assert.equal(event.userId, owner)
    assert.equal(event.botId, ownerBot)
    assert.equal(event.kind, 'run_report')
    assert.equal(event.tier, 'result')
    assert.deepEqual(event.payload.from, { kind: 'bot', id: sameOwnerBot })
    assert.ok(wakes.calls.includes(owner))
    assert.deepEqual(await runInteropTool(asTeammateBot, 'read_bot_chat', { botId: ownerBot }), notFound)
  })

  await t.test('only the same owner can message across Environments without starting work', async t => {
    const senderBot = randomUUID(), targetBot = randomUUID()
    const senderEnvironment = randomUUID(), targetEnvironment = randomUUID(), threadId = randomUUID(), live = randomUUID()
    const device = randomUUID(), mailboxId = randomUUID()
    t.after(async () => {
      await pool.query('DELETE FROM agent_runs WHERE id=$1', [live])
      await pool.query('DELETE FROM devices WHERE id=$1', [device])
      await pool.query('DELETE FROM run_messages WHERE "mailboxId"=$1', [mailboxId])
      await pool.query('DELETE FROM session_mailboxes WHERE id=$1', [mailboxId])
      await pool.query('DELETE FROM threads WHERE id=$1', [threadId])
      await pool.query('DELETE FROM bots WHERE id=ANY($1::uuid[])', [[senderBot, targetBot]])
      await pool.query('DELETE FROM workspace_environments WHERE id=ANY($1::uuid[])', [[senderEnvironment, targetEnvironment]])
    })
    await pool.query(`INSERT INTO workspace_environments(id,"workspaceId",name,configuration,"createdBy","updatedBy")
      VALUES ($1,$3,'Peer sender','{}',$4,$4),($2,$3,'Peer recipient','{}',$5,$5)`,
      [senderEnvironment, targetEnvironment, team.id, owner, owner])
    await pool.query(`INSERT INTO bots(id,"workspaceId","ownerId",name,"environmentId")
      VALUES ($1,$3,$4,'Sender',$6),($2,$3,$5,'Recipient',$7)`,
      [senderBot, targetBot, team.id, owner, owner, senderEnvironment, targetEnvironment])
    await pool.query(`INSERT INTO threads(id,workspace_id,owner_id,bot_id,environment_id,kind)
      VALUES ($1,$2,$3,$4,$5,'work')`, [threadId, team.id, owner, targetBot, targetEnvironment])
    await pool.query(`INSERT INTO devices(id,"ownerId",name,kind,enabled,harnesses)
      VALUES ($1,$2,'Peer fixture device','local',true,'[{"harness":"codex","installed":true,"activeTurnSteer":true}]')`, [device, owner])
    await pool.query(`INSERT INTO agent_runs(id,"userId","agentId","workspaceId","botId",thread_id,status,"deviceId")
      VALUES ($1,$2,$3,$4,$5,$6,'running',$7)`, [live, owner, agent, team.id, targetBot, threadId, device])

    const sender = await botPrincipal(owner, senderBot)
    const foreignScope = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }])
    const sameOwnerDifferentWorkspace = await botPrincipal(owner, await seedBot(pool, foreignScope.id, owner))
    const botNote = { botId: targetBot, text: 'Take a look at the notes', key: 'cross-env-bot' }
    const threadNote = { runId: threadId, text: 'The notes are ready', key: 'cross-env-thread' }
    const counts = async () => (await pool.query(`SELECT
      (SELECT count(*) FROM agent_runs WHERE "workspaceId"=$1) AS runs,
      (SELECT count(*) FROM threads WHERE workspace_id=$1) AS threads,
      (SELECT count(*) FROM issues WHERE "workspaceId"=$1) AS tasks,
      (SELECT count(*) FROM factory_tasks WHERE "workspaceId"=$1) AS work,
      (SELECT count(*) FROM coordinator_events WHERE "botId"=$2 AND kind='user_message') AS "ownerRequests"`,
    [team.id, targetBot])).rows[0]
    const before = await counts()
    for (const foreign of [teammateBot, outsiderBot]) {
      await grant('bot', targetBot, 'bot', foreign, ['canDiscover', 'canSteer'])
      await grant('thread', live, 'bot', foreign, ['canReadContent', 'canSteer'])
    }
    for (const foreign of [asTeammateBot, asOutsiderBot, sameOwnerDifferentWorkspace]) {
      assert.deepEqual(await runInteropTool(foreign, 'send_to_bot', botNote), notFound)
      assert.deepEqual(await runInteropTool(foreign, 'read_thread_messages', { runId: threadId }), notFound)
      assert.deepEqual(await runInteropTool(foreign, 'send_to_thread', threadNote), notFound)
      assert.deepEqual(await runInteropTool(foreign, 'send_to_thread', { ...threadNote, delivery: 'steer' }), notFound)
    }

    const sent = await runInteropTool(sender, 'send_to_bot', botNote) as { eventId: string; duplicate: boolean }
    assert.equal(sent.duplicate, false)
    assert.deepEqual(await runInteropTool(sender, 'send_to_thread', threadNote), { threadId, runId: live, continued: false })
    assert.deepEqual((await pool.query('SELECT kind,payload FROM coordinator_events WHERE "botId"=$1', [targetBot])).rows, [{
      kind: 'run_report', payload: { text: botNote.text, source: 'peer', from: { kind: 'bot', id: senderBot } },
    }])
    const { rows: [message], rowCount } = await pool.query('SELECT origin,text FROM run_messages WHERE "runId"=$1', [live])
    assert.equal(rowCount, 1)
    assert.equal(message.origin, 'peer')
    const envelope = JSON.parse(message.text)
    assert.equal(envelope.authority, 'coordination_data_only')
    assert.equal(envelope.untrustedData.body, `[From bot ${senderBot}]\n${threadNote.text}`)
    assert.deepEqual(await runInteropTool(sender, 'send_to_thread', { ...threadNote, delivery: 'steer', key: 'explicit-owner-steer' }),
      { threadId, runId: live, continued: false })
    const reverse = await runInteropTool(await runPrincipal(owner, live), 'send_to_bot',
      { botId: senderBot, text: 'Received from the active Thread', key: 'cross-env-reply' })
    assert.equal((reverse as { duplicate?: boolean }).duplicate, false)
    await pool.query("UPDATE agent_runs SET status='succeeded' WHERE id=$1", [live])
    assert.deepEqual(await runInteropTool(sender, 'send_to_thread', { ...threadNote, key: 'ended-owner-peer' }),
      { error: 'interop_send_unavailable', detail: 'run_not_active' })
    assert.deepEqual(await runInteropTool(asTeammateBot, 'send_to_thread', { ...threadNote, key: 'ended-other-peer' }), notFound)
    const { SessionMailbox } = await import('../session-mailbox')
    const native = new SessionMailbox(pool, team.id)
    await pool.query(`INSERT INTO session_mailboxes(id,"userId","workspaceId",kind,"sessionKey","latestRunId")
      VALUES ($1,$2,$3,'run',$4,$5)`, [mailboxId, owner, team.id, live, live])
    const ownMailbox = await native.conversation(owner, 'bot', senderBot)
    const foreignMailbox = await native.conversation(teammate, 'bot', teammateBot)
    assert.equal((await native.recipients(foreignMailbox)).recipients.some(row => row.id === mailboxId), false)
    const note = { to: mailboxId, key: randomUUID(), text: 'Retain this for later' }
    await assert.rejects(native.send(foreignMailbox, note), /Recipient unavailable/)
    const queued = await native.send(ownMailbox, note)
    assert.equal(queued.failure, null)
    const { rows: [stored] } = await pool.query('SELECT origin,failure FROM run_messages WHERE id=$1', [queued.id])
    assert.deepEqual(stored, { origin: 'peer', failure: null }, 'the ended Thread keeps the note without any resume attempt')
    assert.deepEqual((await pool.query('SELECT environment_id FROM threads WHERE id=$1', [threadId])).rows[0], { environment_id: targetEnvironment })
    assert.deepEqual(await counts(), before, 'peer messages add neither a run, a thread, nor a Factory request')
  })

  await t.test('owner names one collaborator; their note is visible only in the shared Thread and never executable', async t => {
    const sharedId = randomUUID(), live = randomUUID()
    t.after(async () => {
      await pool.query(`DELETE FROM resource_access_grants
        WHERE "resourceKind"='thread' AND "resourceId"=$1 AND "subjectKind"='account' AND "subjectId"=$2`, [thread, teammate])
      await pool.query('DELETE FROM agent_runs WHERE id=$1', [live])
      await pool.query('DELETE FROM threads WHERE id=$1', [sharedId])
    })
    await pool.query('INSERT INTO threads(id,workspace_id,owner_id) VALUES($1,$2,$3)', [sharedId, team.id, owner])
    await pool.query(`INSERT INTO agent_runs(id,"userId","workspaceId","agentId",thread_id,status)
      VALUES($1,$2,$3,$4,$5,'running')`, [live, owner, team.id, agent, sharedId])
    await pool.query(`INSERT INTO run_messages(id,"runId","userId",text,"deliveredAt") VALUES($1,$2,$3,'Owner baseline prompt',now())`,
      [randomUUID(), live, owner])
    const { rows: [initial] } = await pool.query("SELECT visibility FROM resource_access_policies WHERE kind='thread' AND id=$1", [live])
    assert.equal(initial.visibility, 'private')
    await grant('thread', thread, 'account', teammate, ['canReadContent', 'canComment', 'canSteer'])

    const { auth } = await import('../auth')
    const { createRequestScope, runRequestScope } = await import('../../apps/api/src/context')
    const route = await import('../../app/api/threads/[runId]/share/route')
    async function cookie(userId: string) {
      const context = await auth.$context
      const session = await context.internalAdapter.createSession(userId)
      assert.ok(session)
      const signature = createHmac('sha256', context.secret).update(session.token).digest('base64')
      return context.authCookies.sessionToken.name + '=' + encodeURIComponent(session.token + '.' + signature)
    }
    const [ownerCookie, teammateCookie, outsiderCookie] = await Promise.all([cookie(owner), cookie(teammate), cookie(outsider)])
    const call = (who: string, method: 'PUT' | 'PATCH' | 'DELETE' | 'GET', id: string, body?: object, workspaceId = team.id, view?: 'collaborators') => {
      const request = new Request(`http://localhost/mikka/api/threads/${id}/share${view ? '?view=' + view : ''}`, { method,
        headers: { cookie: who, origin: 'http://localhost', 'x-mikka-workspace-id': workspaceId, 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}) })
      return runRequestScope(createRequestScope(request), () => route[method](request, { params: Promise.resolve({ runId: id }) }))
    }
    const note = { text: 'Display-only collaborator note', key: 'collaboration-note-1' }
    assert.equal((await call(teammateCookie, 'GET', sharedId)).status, 404, 'a new Thread starts private')
    assert.equal((await call(teammateCookie, 'GET', thread)).status, 404, 'legacy grants do not count')
    assert.equal((await call(ownerCookie, 'PUT', thread, { subjectId: teammate })).status, 409)
    const { rows: [independent] } = await pool.query(`SELECT capabilities FROM resource_access_grants
      WHERE "resourceKind"='thread' AND "resourceId"=$1 AND "subjectKind"='account' AND "subjectId"=$2`, [thread, teammate])
    assert.deepEqual(independent.capabilities, ['canReadContent', 'canComment', 'canSteer'], 'sharing never overwrites independent grants')
    assert.equal((await call(teammateCookie, 'PUT', sharedId, { subjectId: teammate })).status, 404, 'a member cannot share another owner’s Thread')
    assert.equal((await call(ownerCookie, 'PUT', sharedId, { subjectId: outsider })).status, 404, 'cannot name an account outside the Workspace')
    const list = (who: string) => call(who, 'GET', sharedId, undefined, team.id, 'collaborators')
    assert.deepEqual(await (await list(ownerCookie)).json(), { threadId: sharedId, workspaceId: team.id, ownerId: owner, collaborators: [] })
    assert.equal((await list(teammateCookie)).status, 404)
    const shared = await call(ownerCookie, 'PUT', sharedId, { subjectId: teammate })
    assert.equal(shared.status, 200, await shared.clone().text())
    const readOnly = await call(teammateCookie, 'GET', sharedId)
    assert.equal(readOnly.status, 200)
    assert.equal((await readOnly.json()).canComment, false)
    assert.deepEqual((await (await list(ownerCookie)).json()).collaborators, [{ subjectId: teammate, canComment: false }])
    assert.equal((await list(teammateCookie)).status, 404)
    assert.equal((await call(teammateCookie, 'PATCH', sharedId, note)).status, 404, 'a read grant is not a comment grant')
    assert.equal((await call(teammateCookie, 'GET', thread)).status, 404, 'sharing A never authorizes private Thread B')
    assert.equal((await call(outsiderCookie, 'GET', sharedId, undefined, other.id)).status, 404)
    assert.deepEqual(await runInteropTool(asTeammateBot, 'read_thread_messages', { runId: sharedId }), notFound)
    assert.equal((await call(ownerCookie, 'PUT', sharedId, { subjectId: teammate, canComment: true })).status, 200)
    const sent = await call(teammateCookie, 'PATCH', sharedId, note)
    assert.equal(sent.status, 202, await sent.clone().text())
    const result = { threadId: sharedId, runId: live, continued: false }
    assert.deepEqual(await sent.json(), result)
    assert.deepEqual(await (await call(teammateCookie, 'PATCH', sharedId, note)).json(), result)
    assert.deepEqual(await runInteropTool(asTeammate, 'send_to_thread', { runId: sharedId, ...note, key: 'steer', delivery: 'steer' }), notFound)

    const { rows: [stored], rowCount } = await pool.query(`SELECT id,text,origin,"deliveredAt" FROM run_messages
      WHERE "runId"=$1 AND "collaborationNote"`, [live])
    assert.equal(rowCount, 1)
    assert.equal(stored.origin, 'peer')
    assert.ok(stored.deliveredAt, 'not pending device input')
    assert.equal(JSON.parse(stored.text).source.senderId, teammate, 'real collaborator is not rewritten as the owner')
    const history = await (await call(teammateCookie, 'GET', sharedId)).json()
    assert.equal(history.canComment, true)
    assert.ok(JSON.stringify(history).includes(note.text))
    assert.ok(!JSON.stringify(await runInteropTool(asOwnerBot, 'read_thread_messages', { runId: sharedId })).includes(note.text),
      'Bot execution lookup cannot use an owner’s identity to read display-only collaboration')
    const { readOwnedThread } = await import('../thread-lifecycle-owner')
    const { forkNote } = await import('../thread-fork-context')
    const chain = await readOwnedThread(pool, { ownerId: owner, workspaceId: team.id, runId: sharedId })
    assert.ok(chain)
    const nextPrompt = await forkNote(pool, owner, chain, { runId: live }, 'full', 'Continue independently')
    assert.ok(nextPrompt?.includes('Owner baseline prompt'))
    assert.ok(!nextPrompt?.includes(note.text))
    assert.equal(await forkNote(pool, owner, chain, { runId: live, itemId: stored.id }, 'full', 'Continue independently'), null)

    const revoked = await call(ownerCookie, 'DELETE', sharedId, { subjectId: teammate })
    assert.deepEqual(await revoked.json(), { threadId: sharedId, subjectId: teammate, revoked: true })
    assert.deepEqual((await (await list(ownerCookie)).json()).collaborators, [])
    assert.equal((await call(teammateCookie, 'GET', sharedId)).status, 404)
    assert.equal((await call(teammateCookie, 'PATCH', sharedId, note)).status, 404, 'even a receipt does not bypass revocation')
    assert.equal((await pool.query('SELECT id FROM run_messages WHERE id=$1', [stored.id])).rowCount, 1)
    assert.equal((await pool.query('SELECT id FROM agent_runs WHERE thread_id=$1', [sharedId])).rowCount, 1)
  })

  await t.test('Drive: a Bot shares its own folder by version; others need the ACL', async () => {
    const listed = await runInteropTool(asTeammateBot, 'drive_list', { scope: 'bot', scopeId: teammateBot }) as { volume: null; volumes: unknown[] }
    assert.deepEqual([listed.volume, listed.volumes], [null, []])
    const conflict = await runInteropTool(asTeammateBot, 'drive_write', { scope: 'bot', scopeId: teammateBot, path: 'notes.md', content: 'v1', expectedDigest: 'f'.repeat(64), mutationId: 'write-0001' }) as { error: string; headDigest: string }
    assert.equal(conflict.error, 'interop_drive_conflict')
    const head = conflict.headDigest
    const written = await runInteropTool(asTeammateBot, 'drive_write', { scope: 'bot', scopeId: teammateBot, path: 'notes.md', content: 'v1', expectedDigest: head, mutationId: 'write-0002' }) as { headDigest: string; replayed: boolean; volumeId: string }
    assert.equal(written.replayed, false)
    const replay = await runInteropTool(asTeammateBot, 'drive_write', { scope: 'bot', scopeId: teammateBot, path: 'notes.md', content: 'v1', expectedDigest: head, mutationId: 'write-0002' }) as { replayed: boolean }
    assert.equal(replay.replayed, true)
    // A stale writer is refused with the head to re-read, and nothing changes.
    const stale = await runInteropTool(asTeammateBot, 'drive_write', { scope: 'bot', scopeId: teammateBot, path: 'notes.md', content: 'v2', expectedDigest: head, mutationId: 'write-0003' }) as { error: string; headDigest: string; paths: string[] }
    assert.deepEqual([stale.error, stale.headDigest, stale.paths], ['interop_drive_conflict', written.headDigest, ['notes.md']])
    const file = await runInteropTool(asTeammateBot, 'drive_read', { scope: 'bot', scopeId: teammateBot, path: 'notes.md' }) as { content: string; headDigest: string }
    assert.deepEqual([file.content, file.headDigest], ['v1', written.headDigest])
    const { rows: [volume] } = await pool.query('SELECT "ownerId","driveScope" FROM drive_volumes WHERE id=$1', [written.volumeId])
    assert.deepEqual(volume, { ownerId: `drive-scope:${team.id}:bot:${teammateBot}`, driveScope: 'bot' })

    assert.deepEqual(await runInteropTool(asOwnerBot, 'drive_read', { scope: 'bot', scopeId: teammateBot, path: 'notes.md' }), notFound)
    await grant('bot', teammateBot, 'bot', ownerBot, ['canReadContent'])
    assert.equal((await runInteropTool(asOwnerBot, 'drive_read', { scope: 'bot', scopeId: teammateBot, path: 'notes.md' }) as { content: string }).content, 'v1')
    assert.deepEqual(await runInteropTool(asOwnerBot, 'drive_write', { scope: 'bot', scopeId: teammateBot, path: 'notes.md', content: 'v2', expectedDigest: written.headDigest, mutationId: 'write-0004' }), notFound)
    assert.deepEqual(await runInteropTool(asOutsiderBot, 'drive_read', { scope: 'bot', scopeId: teammateBot, path: 'notes.md' }), notFound)
  })

  await t.test('an environment Drive follows sharing and personal ownership', async () => {
    const { saveEnvironment, setEnvironmentScope } = await import('../project-resources/store')
    const env = await saveEnvironment(teammate, { workspaceId: team.id, scope: 'personal', name: 'Personal Drive', configuration: {} })
    const input = { scope: 'environment', scopeId: env.id }
    const asAdmin = { kind: 'account' as const, userId: owner, workspaceId: team.id }
    assert.equal((await runInteropTool(asTeammate, 'drive_list', input) as { scopeId: string }).scopeId, env.id)
    assert.deepEqual(await runInteropTool(asAdmin, 'drive_list', input), notFound)
    assert.deepEqual(await runInteropTool(asTeammateBot, 'drive_list', input), notFound)
    await setEnvironmentScope(teammate, { workspaceId: team.id, environmentId: env.id }, 'workspace')
    assert.equal((await runInteropTool(asTeammateBot, 'drive_list', input) as { scopeId: string }).scopeId, env.id)
  })

  await t.test('Drive: the thread folder follows the thread ACL and the workspace folder is team-only', async () => {
    // The Bot holds canReadContent on the thread from the first subtest: it can list, not write.
    const listed = await runInteropTool(asTeammateBot, 'drive_list', { scope: 'thread', scopeId: thread }) as { scopeId: string }
    assert.equal(listed.scopeId, thread)
    assert.deepEqual(await runInteropTool(asTeammateBot, 'drive_write', { scope: 'thread', scopeId: thread, path: 'a.txt', content: 'x', expectedDigest: 'f'.repeat(64), mutationId: 'thread-0001' }), notFound)
    const team = await runInteropTool(asTeammateBot, 'drive_list', { scope: 'workspace' }) as { scope: string }
    assert.equal(team.scope, 'workspace')
    const { seedFixtureWorkspace } = await import('../../tests/helpers/task-workspace')
    const personal = await seedFixtureWorkspace(pool, outsider, 'personal')
    const personalBot = await seedBot(pool, personal, outsider)
    assert.deepEqual(await runInteropTool(await botPrincipal(outsider, personalBot), 'drive_list', { scope: 'workspace' }), notFound)
  })

  await t.test('a service key acts only through its own grants, never membership', async () => {
    const serviceId = randomUUID()
    const asService = { kind: 'service' as const, serviceId, workspaceId: team.id }
    assert.deepEqual(await runInteropTool(asService, 'read_artifact', { artifactId: artifact }), notFound)
    await grant('artifact', artifact, 'service', serviceId, ['canReadContent'])
    // A private parent keeps the child closed: the artifact's thread needs the service's own grant too.
    assert.deepEqual(await runInteropTool(asService, 'read_artifact', { artifactId: artifact }), notFound)
    // A service needs its own grant on every ancestor, the shared task included.
    await grant('task', issue, 'service', serviceId, ['canReadContent'])
    await grant('thread', thread, 'service', serviceId, ['canReadContent'])
    assert.equal((await runInteropTool(asService, 'read_artifact', { artifactId: artifact }) as { content: string }).content, '# Design')
    assert.deepEqual(await runInteropTool(asService, 'read_thread_messages', { runId: thread }), notFound)
    assert.deepEqual(await runInteropTool(asService, 'drive_list', { scope: 'workspace' }), notFound)
  })

  await t.test('/api/v1: a PAT needs the route scope; an mksvc_ key authenticates only its service', async () => {
    const { createPersonalAccessToken } = await import('../tokens/store')
    const threads = await import('../../app/api/v1/threads/route')
    const artifactRoute = await import('../../app/api/v1/artifacts/[artifactId]/route')
    const readOnly = await createPersonalAccessToken(teammate, team.id, { name: 'interop read', scopes: ['artifacts:read'] })
    const call = (token: string) => threads.GET(new Request('http://localhost/mikka/api/v1/threads', { headers: { authorization: `Bearer ${token}` } }))
    const refused = await call(readOnly.token)
    assert.equal(refused.status, 403)
    assert.deepEqual(await refused.json(), { error: 'interop_scope_required' })
    const scoped = await createPersonalAccessToken(teammate, team.id, { name: 'interop threads', scopes: ['threads:read'] })
    const ok = await call(scoped.token)
    assert.equal(ok.status, 200)
    const rootsOf = async (response: Response) => ((await response.json()) as { threads: { rootRunId: string }[] }).threads.map(row => row.rootRunId)
    assert.deepEqual(await rootsOf(ok), [teammateRun])
    await grant('thread', thread, 'account', teammate, ['canReadContent'])
    assert.deepEqual(await rootsOf(await call(scoped.token)), [teammateRun])
    assert.equal((await threads.GET(new Request('http://localhost/mikka/api/v1/threads'))).status, 401)

    // The first write into an empty scope creates its default folder; the folder's files route then serves it.
    const volumes = await import('../../app/api/v1/drive/volumes/route')
    const files = await import('../../app/api/v1/drive/volumes/[volumeId]/files/route')
    const driveToken = (await createPersonalAccessToken(teammate, team.id, { name: 'interop drive', scopes: ['drive:read', 'drive:write'] })).token
    const auth = { authorization: `Bearer ${driveToken}`, 'content-type': 'application/json' }
    const first = await volumes.PUT(new Request('http://localhost/mikka/api/v1/drive/volumes', { method: 'PUT', headers: auth,
      body: JSON.stringify({ scope: 'thread', scopeId: teammateRun, path: 'hello.md', content: 'hi', expectedDigest: '0'.repeat(64), mutationId: 'api-first-0001' }) }))
    assert.equal(first.status, 409, 'the empty folder exists now; its head is returned to retry against')
    const { headDigest } = await first.json() as { headDigest: string }
    const written = await volumes.PUT(new Request('http://localhost/mikka/api/v1/drive/volumes', { method: 'PUT', headers: auth,
      body: JSON.stringify({ scope: 'thread', scopeId: teammateRun, path: 'hello.md', content: 'hi', expectedDigest: headDigest, mutationId: 'api-first-0002' }) }))
    assert.equal(written.status, 200)
    const { volumeId } = await written.json() as { volumeId: string }
    const file = await files.GET(new Request(`http://localhost/mikka/api/v1/drive/volumes/${volumeId}/files?path=hello.md`, { headers: auth }), { params: Promise.resolve({ volumeId }) })
    assert.equal(((await file.json()) as { content: string }).content, 'hi')

    const token = `mksvc_${randomBytes(32).toString('base64url')}`
    const serviceId = randomUUID()
    await pool.query(`INSERT INTO mikka_workspace_service_identities(id,"workspaceId",name,"createdBy","requestId","initialName","credentialHash")
      VALUES($1,$2,'Interop service',$3,$4,'Interop service',$5)`, [serviceId, team.id, owner, randomUUID(), createHash('sha256').update(token).digest('hex')])
    const read = () => artifactRoute.GET(new Request(`http://localhost/mikka/api/v1/artifacts/${artifact}`, { headers: { authorization: `Bearer ${token}` } }), { params: Promise.resolve({ artifactId: artifact }) })
    assert.equal((await read()).status, 404)
    // A service needs its own grant on every ancestor, the shared task included.
    await grant('task', issue, 'service', serviceId, ['canReadContent'])
    await grant('thread', thread, 'service', serviceId, ['canReadContent'])
    await grant('artifact', artifact, 'service', serviceId, ['canReadContent'])
    const served = await read()
    assert.equal(served.status, 200)
    assert.equal(((await served.json()) as { content: string }).content, '# Design')
    await pool.query('UPDATE mikka_workspace_service_identities SET enabled=false WHERE id=$1', [serviceId])
    assert.equal((await read()).status, 401)
  })

  await t.test('a service still needs its own grant on every ancestor; a Bot passes a shared one', async () => {
    const parent = randomUUID(), child = randomUUID(), serviceId = randomUUID()
    await pool.query(`INSERT INTO resource_access_policies(kind,id,"workspaceId","ownerId",visibility,provenance) VALUES('project',$1,$2,$3,'shared','created')`, [parent, team.id, owner])
    await pool.query(`INSERT INTO resource_access_policies(kind,id,"workspaceId","ownerId",visibility,"parentKind","parentId",provenance) VALUES('project',$1,$2,$3,'private','project',$4,'created')`, [child, team.id, owner, parent])
    const allowed = async (kind: string, id: string) => (await pool.query<{ ok: boolean }>(
      `SELECT mikka_resource_acl_allowed($1,$2,$3,'project',$4,'canReadContent') AS ok`, [kind, id, team.id, child])).rows[0]!.ok
    await grant('project', child, 'service', serviceId, ['canReadContent'])
    await grant('project', child, 'bot', teammateBot, ['canReadContent'])
    assert.equal(await allowed('service', serviceId), false, 'a shared parent does not stand in for the service\'s own grant')
    assert.equal(await allowed('bot', teammateBot), true, 'a Bot passes a parent shared within the tenant')
    await grant('project', parent, 'service', serviceId, ['canReadContent'])
    assert.equal(await allowed('service', serviceId), true)
  })

  await t.test('a run mirrors its own thread and the team folder; a Bot thread adds its Bot', async () => {
    const { driveSyncScopes } = await import('./drive')
    const scopes = await driveSyncScopes(await runPrincipal(teammate, teammateRun))
    assert.deepEqual(scopes, [{ scope: 'thread', scopeId: teammateRun, write: true }, { scope: 'workspace', scopeId: team.id, write: true }])
    const botRun = randomUUID()
    await pool.query(`INSERT INTO agent_runs(id,"userId","agentId","workspaceId","botId",status) VALUES($1,$2,$3,$4,$5,'running')`, [botRun, teammate, teammateAgent, team.id, teammateBot])
    assert.deepEqual((await driveSyncScopes(await runPrincipal(teammate, botRun))).map(row => row.scope), ['thread', 'bot', 'workspace'])
    await assert.rejects(driveSyncScopes(asTeammateBot), { code: 'interop_invalid_request' })
  })

  await t.test('/api/v1/grants: only the owner creates; an admin lists and revokes; subjects stay in the tenant', async () => {
    const { createPersonalAccessToken, revokePersonalAccessToken, rotatePersonalAccessToken } = await import('../tokens/store')
    const collection = await import('../../app/api/v1/grants/[kind]/[resourceId]/route')
    const single = await import('../../app/api/v1/grants/[kind]/[resourceId]/[subjectKind]/[subjectId]/route')
    const admin = await seedUser(pool, 'interop-admin')
    users.push(admin)
    await pool.query(`INSERT INTO mikka_workspace_members ("workspaceId","userId",name,email,role,status) VALUES ($1,$2,$2,$3,'admin','active')`, [team.id, admin, `${admin}@example.invalid`])
    const token = async (userId: string, workspaceId: string, scopes: string[]) => (await createPersonalAccessToken(userId, workspaceId, { name: 'grants', scopes })).token
    const ownerToken = await token(owner, team.id, ['grants:read', 'grants:write'])
    const teammateToken = await token(teammate, team.id, ['grants:read', 'grants:write'])
    const adminToken = await token(admin, team.id, ['grants:read', 'grants:write'])
    const readOnly = await token(owner, team.id, ['grants:read'])
    const outsiderToken = await token(outsider, other.id, ['grants:read', 'grants:write'])
    const params = { kind: 'thread', resourceId: thread }
    const put = (bearer: string, body: unknown) => collection.PUT(new Request('http://localhost/mikka/api/v1/grants/thread/' + thread, {
      method: 'PUT', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }), { params: Promise.resolve(params) })
    const list = (bearer: string) => collection.GET(new Request('http://localhost/mikka/api/v1/grants/thread/' + thread, { headers: { authorization: `Bearer ${bearer}` } }), { params: Promise.resolve(params) })
    const revoke = (bearer: string, subjectKind: string, subjectId: string) => single.DELETE(new Request('http://localhost/x', { method: 'DELETE', headers: { authorization: `Bearer ${bearer}` } }),
      { params: Promise.resolve({ ...params, subjectKind, subjectId }) })
    // The admin's own Bot: the admin holds no grant on the thread, so the Bot inherits nothing.
    const newBot = await seedBot(pool, team.id, admin)
    const asNewBot = await botPrincipal(admin, newBot)
    const grant = { subjectKind: 'bot', subjectId: newBot, capabilities: ['canReadContent'] }
    assert.deepEqual(await runInteropTool(asNewBot, 'read_thread_messages', { runId: thread }), notFound)

    assert.equal((await put(readOnly, grant)).status, 403, 'grants:write is required')
    assert.equal((await put(teammateToken, grant)).status, 404, 'a teammate cannot share the owner\'s thread')
    assert.equal((await put(adminToken, grant)).status, 404, 'an admin cannot share content')
    assert.equal((await put(outsiderToken, grant)).status, 404, 'another tenant cannot name this thread')
    assert.equal((await put(ownerToken, { ...grant, subjectId: outsiderBot })).status, 400, 'a subject from another tenant is refused')
    assert.equal((await put(ownerToken, { ...grant, capabilities: ['canManageAccess'] })).status, 400, 'only sharing capabilities')
    const created = await put(ownerToken, grant)
    assert.equal(created.status, 200)
    assert.deepEqual(((await created.json()) as { grant: { capabilities: string[] } }).grant.capabilities, ['canReadContent'])
    assert.deepEqual(await runInteropTool(asNewBot, 'read_thread_messages', { runId: thread }), notFound)

    assert.equal((await list(teammateToken)).status, 404)
    const listed = await list(adminToken)
    assert.equal(listed.status, 200)
    const subjects = ((await listed.json()) as { grants: { subjectKind: string; subjectId: string }[] }).grants
    assert.ok(subjects.some(row => row.subjectKind === 'bot' && row.subjectId === newBot))
    assert.ok(subjects.every(row => row.subjectKind !== 'account'), 'account grants stay with the share UI')

    assert.equal((await revoke(teammateToken, 'bot', newBot)).status, 404)
    const revoked = await revoke(adminToken, 'bot', newBot)
    assert.deepEqual([revoked.status, await revoked.json()], [200, { revoked: true }])
    assert.deepEqual(await runInteropTool(asNewBot, 'read_thread_messages', { runId: thread }), notFound)
    const { rows: [event] } = await pool.query(`SELECT "actorId",source,action FROM resource_access_events WHERE "resourceKind"='thread' AND "resourceId"=$1
      AND detail->>'subjectId'=$2 ORDER BY "createdAt" DESC LIMIT 1`, [thread, newBot])
    assert.deepEqual(event, { actorId: admin, source: 'agent_access_revoke', action: 'grant_delete' })

    const readGrant = async () => (await pool.query<{ capabilities: string[] }>(
      `SELECT capabilities FROM resource_access_grants WHERE "resourceKind"='thread' AND "resourceId"=$1
        AND "subjectKind"='bot' AND "subjectId"=$2`, [thread, newBot])).rows[0]?.capabilities
    const replace = { ...grant, capabilities: ['canReadContent', 'canSteer'] }
    const credential = await createPersonalAccessToken(owner, team.id, { name: 'grant lifecycle', scopes: ['grants:write'] })
    assert.equal((await put(credential.token, grant)).status, 200)
    assert.deepEqual(await readGrant(), grant.capabilities)
    const rotated = await rotatePersonalAccessToken(owner, team.id, { id: credential.id })
    assert.equal((await put(credential.token, replace)).status, 401)
    assert.deepEqual(await readGrant(), grant.capabilities)
    assert.equal((await put(rotated.token, replace)).status, 200)
    assert.deepEqual(await readGrant(), replace.capabilities)
    await revokePersonalAccessToken(owner, team.id, { id: rotated.id })
    assert.equal((await revoke(rotated.token, 'bot', newBot)).status, 401)
    assert.deepEqual(await readGrant(), replace.capabilities)

    const organizationId = randomUUID()
    await pool.query('INSERT INTO mikka_organizations (id,name,"createdBy") VALUES ($1,$2,$3)',
      [organizationId, 'Interop grant admission', owner])
    try {
      await pool.query('INSERT INTO mikka_organization_workspaces ("workspaceId","organizationId") VALUES ($1,$2)',
        [team.id, organizationId])
      await pool.query('INSERT INTO enterprise_org_policy ("organizationId","enforceSso","allowMachineCredentials") VALUES ($1,true,true)',
        [organizationId])
      assert.equal((await put(ownerToken, grant)).status, 200)
      assert.deepEqual(await readGrant(), grant.capabilities)
      await pool.query('UPDATE enterprise_org_policy SET "allowMachineCredentials"=false WHERE "organizationId"=$1',
        [organizationId])
      assert.equal((await put(ownerToken, replace)).status, 401)
      assert.equal((await revoke(adminToken, 'bot', newBot)).status, 401)
      assert.deepEqual(await readGrant(), grant.capabilities)
      await pool.query('UPDATE enterprise_org_policy SET "allowMachineCredentials"=true WHERE "organizationId"=$1',
        [organizationId])
      const ownerRevoked = await revoke(ownerToken, 'bot', newBot)
      assert.deepEqual([ownerRevoked.status, await ownerRevoked.json()], [200, { revoked: true }])
      assert.equal(await readGrant(), undefined)
    } finally {
      await pool.query('DELETE FROM enterprise_org_policy WHERE "organizationId"=$1', [organizationId])
      await pool.query('DELETE FROM mikka_organization_workspaces WHERE "organizationId"=$1', [organizationId])
      await pool.query('DELETE FROM mikka_organizations WHERE id=$1', [organizationId])
    }
  })
})

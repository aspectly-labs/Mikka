import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { disposableDatabase } from './helpers/e2e-target.mjs'
import { withActivitySession } from './fixtures/activity-runtime.mjs'
import { seedCoordinator } from './support/coordinator-bot'

const enabled = disposableDatabase()
if (process.env.REQUIRE_DB === '1' && !enabled) throw new Error('Task intake requires a disposable loopback database')

test('Bot chat rejects form commands before writing and accepts a natural request as runless Factory triage', { skip: !enabled }, async () => {
  const { pool } = await import('../lib/db')
  const { seedUser } = await import('./support/workspace-admin-db')
  const { acceptEveMessage, commitEveIngress } = await import('../lib/eve/submission')
  const user = await seedUser(pool, 'Bot intake')
  try {
    const { botId, workspaceId } = await seedCoordinator(user)
    const scope = { ownerId: user, workspaceId, botId, surface: 'web' as const }
    const requestId = randomUUID(), text = 'Check the release notes'
    const context = { expectedWorkspaceId: workspaceId }
    const request = () => new Request('http://localhost/agent', { headers: { 'x-mikka-submission-id': requestId } })
    const taskCommand = { version: 1, intent: 'create_and_dispatch', description: text }
    for (const extra of [{ taskCommand }, { confirmTaskAccess: true }, { retryOf: 1, retryLatest: true, taskCommand }]) {
      await assert.rejects(acceptEveMessage(scope, text, { ...context, ...extra }, request()), /validationGeneric/)
    }
    assert.equal((await pool.query('SELECT 1 FROM coordinator_events WHERE "userId"=$1', [user])).rowCount, 0)
    const first = request(), second = request()
    const [accepted, replay] = await Promise.all([acceptEveMessage(scope, text, context, first), acceptEveMessage(scope, text, context, second)])
    assert.equal(accepted.eventId, replay.eventId)
    assert.deepEqual(accepted.context, [])
    await Promise.all([commitEveIngress(first), commitEveIngress(second)])
    assert.equal((await acceptEveMessage(scope, text, context, request())).eventId, accepted.eventId)
    await assert.rejects(acceptEveMessage(scope, text + '!', context, request()), /submissionConflict/)
    await assert.rejects(acceptEveMessage(scope, text, { expectedWorkspaceId: randomUUID() }, request()), /workspaceAccessDenied/)
    const events = await pool.query('SELECT "issueId",payload FROM coordinator_events WHERE "userId"=$1', [user])
    assert.deepEqual(events.rows, [{ issueId: null, payload: { text, source: 'person', submissionId: requestId, expectedModelId: null } }])
    assert.equal((await pool.query('SELECT 1 FROM coordinator_messages WHERE "userId"=$1', [user])).rowCount, 1)
    assert.deepEqual((await pool.query(`SELECT th.kind,t."issueId",t.stage,t.status,a."runId",a.id
      FROM factory_tasks t JOIN threads th ON th.id=t."threadId" JOIN factory_attempts a ON a."taskId"=t.id
      WHERE t."userId"=$1`, [user])).rows, [
      { kind: 'bot_home', issueId: null, stage: 'clarify', status: 'running', runId: null, id: accepted.eventId },
    ])
    for (const table of ['issues', 'task_creation_receipts', 'agent_runs']) {
      assert.equal((await pool.query(`SELECT 1 FROM ${table} WHERE "userId"=$1`, [user])).rowCount, 0, table)
    }
  } finally {
    await pool.query('DELETE FROM "user" WHERE id=$1', [user])
  }
})

test('a host automation binds one task and reuses its delivered execution receipt', { skip: !enabled }, async () => {
  const { db, pool } = await import('../lib/db')
  const { seedUser } = await import('./support/workspace-admin-db')
  const { recordPersonalSubmission } = await import('../lib/coordinator-submission')
  const { createIssueFromRequest } = await import('../lib/coordinator/issue-create')
  const { markEventAccepted } = await import('../lib/eve/submission')
  const user = await seedUser(pool, 'Automation intake')
  try {
    const { botId, workspaceId } = await seedCoordinator(user)
    const scope = { ownerId: user, workspaceId, botId, surface: 'web' as const }
    const requestId = randomUUID(), description = 'Check the release notes'
    const schedule = { scheduleId: randomUUID(), occurrenceId: requestId, event: true as const, evidence: '<github_event>Release requested</github_event>' }
    const create = async () => {
      const { eventId } = await recordPersonalSubmission(db, user, description, {
        botId, submissionId: requestId, schedule, taskCommand: { version: 1, intent: 'create_and_dispatch', description },
      })
      const { issueId } = await createIssueFromRequest(user, { sourceEventId: eventId, title: description })
      return { eventId, taskId: issueId }
    }
    const [receipt, ...replays] = await Promise.all(Array.from({ length: 4 }, create))
    for (const replay of replays) assert.deepEqual(replay, receipt)
    const { eventId } = receipt
    await markEventAccepted(scope, eventId)
    assert.deepEqual(await create(), receipt)
    assert.deepEqual((await pool.query('SELECT "taskId" FROM task_creation_receipts WHERE "userId"=$1 AND "requestId"=$2', [user, requestId])).rows, [{ taskId: receipt.taskId }])
    assert.deepEqual((await pool.query('SELECT content FROM issues WHERE id=$1', [receipt.taskId])).rows[0].content.content,
      [{ type: 'paragraph', content: [{ type: 'text', text: description }] }])
    assert.equal((await pool.query('SELECT 1 FROM coordinator_messages WHERE "userId"=$1', [user])).rowCount, 1)
    const { actAs } = await import('../lib/acting-user')
    const { tokenWorkspace } = await import('../lib/tokens/principal')
    const tools = await import('../workflows/coordinator/steps')
    const asOwner = <T,>(run: () => Promise<T>) => actAs({ id: user, [tokenWorkspace]: workspaceId }, run)
    const regenerated = await asOwner(() => tools.createIssue(user, { title: 'Regenerated model title' }, randomUUID(), undefined, botId, eventId))
    assert.equal('id' in regenerated && regenerated.id, receipt.taskId)
    const route = { sourceEventId: eventId, title: 'Another generated title', body: 'Generated details', rationale: 'Scheduled check', needsSpec: false,
      missingInformation: [], missingPermissions: [] }
    const { registerSession } = await import('../lib/eve/scope')
    const { withAuthorizedBotTool } = await import('../lib/eve/authorize-delegation')
    const sessionId = 'wrun_' + randomUUID(), turnId = randomUUID()
    await registerSession(scope, sessionId)
    await pool.query('INSERT INTO eve_turn_sources(session_id,turn_id,source_event_id) VALUES($1,$2,$3)', [sessionId, turnId, eventId])
    const call = { sessionId, turnId, sourceEventId: eventId, name: 'intake_factory_request', input: route }
    const authorize = () => withAuthorizedBotTool(scope, call, () => asOwner(() => tools.intakeFactoryRequest(user, route, undefined, botId)))
    // An event field alone cannot substitute for the scheduler's own receipt.
    await assert.rejects(authorize(), { code: 'factorySourceMismatch' })
    const definition = { task: { kind: 'dispatch_task', prompt: description } }
    await pool.query(`INSERT INTO user_schedules(id,owner_id,workspace_id,bot_id,source_event_id,request_id,definition,request_definition,status)
      VALUES($1,$2,$3,$4,$5,($1::uuid)::text,$6,$6,'active')`, [schedule.scheduleId, user, workspaceId, botId, eventId, definition])
    await pool.query(`INSERT INTO schedule_occurrences(id,schedule_id,version,due_at,definition,status,execution_decision,operation_id,attempts,
      next_retry_at,finished_at,result) VALUES($1,$2,1,now(),$3,'succeeded','execute',$4,1,now(),now(),$5)`,
    [requestId, schedule.scheduleId, definition, randomUUID(), { eventId, id: receipt.taskId, requestedBy: user }])
    await assert.rejects(withAuthorizedBotTool(scope, { ...call, name: 'dispatch_run', input: { issueId: randomUUID() } },
      async () => assert.fail('an automation cannot dispatch another issue')), { code: 'factorySourceMismatch' })
    const factory = await Promise.all([authorize(), authorize()])
    for (const result of factory) assert.ok(result !== null && typeof result === 'object' && !('error' in result), JSON.stringify(result))
    assert.equal((await pool.query('select count(*)::int n from issues where "userId"=$1', [user])).rows[0].n, 1)
    assert.deepEqual((await pool.query('select "issueId" from factory_tasks where "userId"=$1', [user])).rows, [{ issueId: receipt.taskId }])
    const { requestedTaskSelection } = await import('../lib/factory/profile-request')
    const selection = await requestedTaskSelection(pool, { ...scope, issueId: receipt.taskId }, eventId)
    assert.equal(selection.dispatch?.creation, true)
    const { seedAgent, seedWorkRun } = await import('./support/workspace-admin-db')
    const agentId = await seedAgent(pool, user)
    const runId = await seedWorkRun(pool, { userId: user, agentId, workspaceId, botId, issueId: receipt.taskId, status: 'done' })
    const { rows: [boundFactory] } = await pool.query('select id from factory_tasks where "userId"=$1 and "issueId"=$2', [user, receipt.taskId])
    const { factoryEventId } = await import('../lib/factory/event-id')
    const command = selection.dispatch!
    await pool.query('insert into factory_events ("taskId","eventId",request,result) values ($1,$2,$3,$4)', [boundFactory.id,
      factoryEventId('host-dispatch', `${user}:${command.key}`), { key: command.key, sourceEventId: eventId, command }, { runId }])
    const { dispatchToTask } = await import('../lib/thread-dispatch')
    const again = () => dispatchToTask(user, receipt.taskId, { command: selection.dispatch, note: 'Regenerated tool note',
      start: async () => { throw new Error('must not run again') } })
    const repeats = await Promise.all([again(), again()])
    const runs = await pool.query('select thread_id from agent_runs where "issueId"=$1', [receipt.taskId])
    assert.equal(runs.rowCount, 1)
    assert.ok(runs.rows[0].thread_id)
    for (const replay of repeats) assert.deepEqual(replay, { thread: 'existing', runId, threadId: runs.rows[0].thread_id })
    await pool.query('delete from agent_runs where "userId"=$1', [user])
    await assert.rejects(again(), { code: 'runNotFound' })
    await pool.query(`UPDATE factory_tasks SET status='revoked' WHERE id=$1`, [boundFactory.id])
    await assert.rejects(again(), { code: 'factoryStopped' })
    await pool.query('delete from factory_tasks where "userId"=$1', [user])
    // Deletion retains the command tombstone even if the owning user event cascades.
    await pool.query('delete from issues where id=$1', [receipt.taskId])
    await assert.rejects(create(), /submissionConflict|issueNotFound|factoryNotFound/)
    assert.equal((await pool.query('SELECT 1 FROM task_creation_receipts WHERE "userId"=$1 AND "requestId"=$2', [user, requestId])).rowCount, 1)
    assert.equal((await pool.query('SELECT 1 FROM issues WHERE "userId"=$1', [user])).rowCount, 0)
  } finally {
    await pool.query('DELETE FROM "user" WHERE id=$1', [user])
  }
})

test('Project UUID is checked before commit and survives duplicate names, rename, retries and a subsequent move', { skip: !enabled }, async () => {
  const { db, pool } = await import('../lib/db')
  const { recordPersonalSubmission } = await import('../lib/coordinator-submission')
  const { createIssueFromRequest } = await import('../lib/coordinator/issue-create')
  const { moveIssueToProject } = await import('../app/actions/projects')
  const { seedUser, seedProject } = await import('./support/workspace-admin-db')
  const user = await seedUser(pool, 'Project-task-owner'), other = await seedUser(pool, 'Unrelated-project-owner')
  try {
    const { workspaceId, botId } = await seedCoordinator(user)
    const first = await seedProject(pool, user, []), target = await seedProject(pool, user, []), foreign = await seedProject(pool, other, [])
    const run = <T,>(operation: () => Promise<T>) => withActivitySession(user, operation, workspaceId)
    async function source(projectId: string) {
      const description = 'Project task'
      const { eventId } = await recordPersonalSubmission(db, user, description, {
        botId, submissionId: randomUUID(), humanSessionId: 'verified-fixture',
        taskCommand: { version: 1, intent: 'create_and_dispatch', description, projectId },
      })
      return () => run(() => createIssueFromRequest(user, { sourceEventId: eventId, title: description }))
    }
    await assert.rejects((await source(foreign))(), /projectMoveFailed/)
    assert.equal((await pool.query('select 1 from issues where "userId"=$1', [user])).rowCount, 0)
    assert.equal((await pool.query('select 1 from task_creation_receipts where "userId"=$1', [user])).rowCount, 0)
    await pool.query('update workspace_projects set name=$2 where id=$1', [target, 'Renamed target'])
    const create = await source(target)
    const receipt = await create()
    const taskId = receipt.issueId
    const relation = async () => (await pool.query('select "projectId" from workspace_project_tasks where "issueId"=$1', [taskId])).rows[0]?.projectId
    assert.equal(await relation(), target)
    assert.deepEqual(await create(), receipt)
    await pool.query('delete from workspace_project_tasks where "issueId"=$1', [taskId])
    assert.deepEqual(await create(), receipt, 'a lost Workspace commit is repairable from the original APP binding')
    assert.equal(await relation(), target)
    const revision = (await pool.query('select revision from issues where id=$1', [taskId])).rows[0].revision
    assert.ok('issue' in await run(() => moveIssueToProject({ workspaceId, projectId: first, issueId: taskId, revision })))
    assert.deepEqual(await create(), receipt)
    assert.equal(await relation(), first)
    assert.equal((await pool.query('select 1 from agent_runs where "issueId"=$1', [taskId])).rowCount, 0)
  } finally {
    await pool.query('delete from issues where "userId"=any($1::text[])', [[user, other]])
    await pool.query('delete from "user" where id=any($1::text[])', [[user, other]])
  }
})

test('tracker submissions and Team attachment are inert until a separate Bot assignment', { skip: !enabled }, async () => {
  const { pool } = await import('../lib/db')
  const { saveIssue, promoteIssueToTeam } = await import('../app/actions/issues')
  const { desktopActionSchemas } = await import('../lib/desktop-rpc/schemas')
  const { getIssueTeam } = await import('../app/actions/team-relations')
  const { getIssuePropertyOptions, updateIssueMetadata } = await import('../app/actions/issue-metadata')
  const { seedUser, seedWorkspace, seedBot, seedTeam } = await import('./support/workspace-admin-db')
  const owner = await seedUser(pool, 'Tracker owner'), teammate = await seedUser(pool, 'Teammate'), outsider = await seedUser(pool, 'Other owner')
  try {
    const workspace = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }, { userId: teammate, role: 'member' }])
    const foreign = await seedWorkspace(pool, outsider, [{ userId: outsider, role: 'admin' }])
    const { id: teamId } = await seedTeam(pool, workspace.id, owner), { id: otherTeam } = await seedTeam(pool, foreign.id, outsider)
    const bot = await seedBot(pool, workspace.id, owner, 'Captain'), otherBot = await seedBot(pool, workspace.id, owner, 'Second')
    const teammateBot = await seedBot(pool, workspace.id, teammate, 'Not yours')
    const run = <T,>(operation: () => Promise<T>) => withActivitySession(owner, operation, workspace.id)
    const delegate = { id: bot, name: 'Captain', kind: 'bot', image: null }
    const schema = desktopActionSchemas['issues.saveIssue']
    const input = {
      workspaceId: workspace.id, title: 'Release notes', status: 'todo', priority: 'high',
      content: { type: 'doc', attrs: { mikka: { delegate }, orvilo: { delegate } } },
    }
    assert.deepEqual(schema.parse([input]), [input])
    const created = await run(() => saveIssue(input))
    assert.ok('issue' in created && created.issue.identifier)
    const { issue } = created
    assert.equal(issue.workspaceId, workspace.id)
    assert.equal(issue.metadata.delegate, null)
    assert.equal(issue.metadata.assignee, null)
    assert.equal(issue.linearSyncBlocked, true)
    assert.equal(issue.linearSyncPolicy, 'disabled')
    const promote = { requestId: randomUUID(), issueId: issue.id, teamId, revision: issue.revision, expectedTeamId: null }
    assert.equal((await run(() => promoteIssueToTeam({ ...promote, teamId: otherTeam }))).error, 'teamIssueAccessDenied')
    assert.equal(await run(() => getIssueTeam(issue.id)), null)
    const attached = await run(() => promoteIssueToTeam(promote))
    assert.ok('issue' in attached && attached.issue && attached.issue.revision > issue.revision)
    assert.equal(attached.issue.id, issue.id)
    assert.equal(attached.issue.userId, owner)
    assert.equal(attached.issue.workspaceId, workspace.id)
    const replay = await run(() => promoteIssueToTeam(promote))
    assert.ok('issue' in replay && replay.issue)
    assert.equal(replay.issue.revision, attached.issue.revision)
    assert.equal(await run(() => getIssueTeam(issue.id)), teamId)
    const edit = { ...input, id: issue.id, revision: attached.issue.revision, priority: 'low' }
    assert.deepEqual(schema.parse([edit]), [edit])
    const saved = await run(() => saveIssue(edit))
    assert.ok('issue' in saved)
    assert.equal(saved.issue.revision, attached.issue.revision + 1)
    assert.equal(saved.issue.priority, 'low')
    assert.equal(saved.issue.metadata.delegate, null)
    assert.equal((await run(() => saveIssue(edit))).error, 'issueStale')
    for (const table of ['coordinator_events', 'agent_runs', 'factory_tasks', 'task_creation_receipts']) {
      assert.equal((await pool.query(`SELECT 1 FROM ${table} WHERE "userId"=$1`, [owner])).rowCount, 0, table)
    }
    assert.equal((await pool.query('SELECT 1 FROM threads WHERE owner_id=$1', [owner])).rowCount, 0)
    const options = await run(() => getIssuePropertyOptions(issue.id))
    assert.deepEqual(new Set(options.members.map(person => person.id)), new Set([owner, teammate]))
    const update = async (patch: Parameters<typeof updateIssueMetadata>[0]['patch']) => {
      const { revision } = (await pool.query('SELECT revision FROM issues WHERE id=$1', [issue.id])).rows[0]
      return run(() => updateIssueMetadata({ id: issue.id, revision, patch }))
    }
    const wakes = async () => (await pool.query(`SELECT "userId","botId",payload FROM coordinator_events WHERE kind='issue_assigned' AND "issueId"=$1 ORDER BY "createdAt"`, [issue.id])).rows
    assert.ok((await update({ delegate: { kind: 'bot', id: teammateBot } })).error)
    assert.ok((await update({ assignee: { kind: 'member', id: outsider } })).error)
    assert.deepEqual(await wakes(), [])
    assert.ok('issue' in await update({ assignee: { kind: 'member', id: teammate } }))
    assert.deepEqual(await wakes(), [])
    const assigned = await update({ delegate: { kind: 'bot', id: bot }, dueDate: '2026-11-21' })
    assert.ok('issue' in assigned && assigned.issue)
    assert.deepEqual(assigned.issue.metadata.delegate, delegate)
    assert.equal(assigned.issue.metadata.delegateSelection, 'manual')
    assert.equal(assigned.issue.metadata.assignee?.id, teammate)
    assert.equal(assigned.issue.metadata.dueDate, '2026-11-21')
    assert.deepEqual(await wakes(), [{ userId: owner, botId: bot, payload: { title: issue.title, identifier: issue.identifier, actorName: 'Synthetic' } }])
    for (const id of [otherBot, otherBot]) assert.ok('issue' in await update({ delegate: { kind: 'bot', id } }))
    assert.deepEqual((await wakes()).map(event => event.botId), [bot, otherBot])
    assert.equal((await pool.query('SELECT 1 FROM agent_runs WHERE "issueId"=$1', [issue.id])).rowCount, 0)
  } finally {
    await pool.query('DELETE FROM issues WHERE "userId"=ANY($1::text[])', [[owner, teammate, outsider]])
    await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [[owner, teammate, outsider]])
  }
})

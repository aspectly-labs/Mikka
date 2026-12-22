import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { RUN_CHAIN_MAX_DEPTH } from '../lib/threads/history-sql'
import test, { mock } from 'node:test'
import { dbUrl, seedAgent, seedIssue, seedRun, seedUser, seedWorkspace } from './support/workspace-admin-db'

let principal: { id: string; workspaceId?: string } | null = null
mock.module('@/lib/auth', { namedExports: { auth: { api: { getSession: async () => principal ? {
  user: { id: principal.id, name: principal.id, email: `${principal.id}@example.invalid` },
  session: { id: 'settings-device-activity-fixture' },
  ...(principal.workspaceId ? { tokenWorkspaceId: principal.workspaceId } : {}),
} : null } } } })

test('settings device and contribution HTTP reads preserve owner, tenant and role boundaries on PG17', { skip: !dbUrl }, async t => {
  const [{ pool }, { workspacePool }, detail, activity] = await Promise.all([
    import('../lib/db'), import('../lib/workspace-db'),
    import('../app/api/devices/[deviceId]/detail/route'),
    import('../app/api/workspaces/[workspaceId]/activity/route'),
  ])
  pool.options.max = 1
  workspacePool.options.max = 1
  const fixtureUsers: string[] = [], fixtureWorkspaces: string[] = []
  t.after(async () => {
    principal = null
    try {
      await pool.query('DELETE FROM agent_runs WHERE "userId"=ANY($1::text[])', [fixtureUsers])
      await pool.query('DELETE FROM threads WHERE workspace_id=ANY($1::uuid[])', [fixtureWorkspaces])
      await pool.query('DELETE FROM agents WHERE "userId"=ANY($1::text[])', [fixtureUsers])
      await pool.query('DELETE FROM devices WHERE "ownerId"=ANY($1::text[])', [fixtureUsers])
      await pool.query('DELETE FROM issue_versions WHERE "userId"=ANY($1::text[])', [fixtureUsers])
      await pool.query('DELETE FROM issues WHERE "userId"=ANY($1::text[])', [fixtureUsers])
      await pool.query('DELETE FROM resource_access_policies WHERE "workspaceId"=ANY($1::uuid[])', [fixtureWorkspaces])
      await workspacePool.query('DELETE FROM workspace_projects WHERE "workspaceId"=ANY($1::uuid[])', [fixtureWorkspaces])
      await workspacePool.query('DELETE FROM mikka_workspaces WHERE id=ANY($1::uuid[])', [fixtureWorkspaces])
      await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [fixtureUsers])
    } finally { await Promise.all([pool.end(), workspacePool.end()]) }
  })
  const owner = await seedUser(pool, 'settings-device-owner')
  const member = await seedUser(pool, 'settings-device-member')
  const outsider = await seedUser(pool, 'settings-device-outsider')
  fixtureUsers.push(owner, member, outsider)
  const workspace = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }, { userId: member, role: 'member' }])
  const foreign = await seedWorkspace(pool, outsider, [{ userId: outsider, role: 'admin' }])
  fixtureWorkspaces.push(workspace.id, foreign.id)
  const source = randomUUID()
  await pool.query(`INSERT INTO devices(id,"ownerId",name,hostname,platform,arch,"maxConcurrentRuns","sessionOpenedAt")
    VALUES($1,$2,'Source','owner-host','linux','x64',3,now())`,
  [source, owner])
  const agent = await seedAgent(pool, owner)
  const issue = await seedIssue(pool, owner, workspace.id, { registered: true })
  const run = await seedRun(pool, { userId: owner, agentId: agent, workspaceId: workspace.id, issueId: issue, status: 'running' })
  const retry = await seedRun(pool, { userId: owner, agentId: agent, workspaceId: workspace.id, issueId: issue })
  await pool.query(`UPDATE agent_runs SET "deviceId"=$1,"createdAt"='2026-11-19T12:00:00Z' WHERE id=ANY($2::uuid[])`, [source, [run, retry]])
  await pool.query('UPDATE agent_runs SET "retryOf"=$2 WHERE id=$1', [retry, run])
  await pool.query(`INSERT INTO run_checkpoints("runId","userId","baseCommit",patch,files,"takenAt")
    VALUES($1,$2,$3,$4,2,'2026-11-19T13:00:00Z')`, [run, owner, 'a'.repeat(40), Buffer.from('private-checkpoint-patch')])
  await pool.query(`INSERT INTO thread_machines("runId","workspaceId","ownerId","snapshotId","operationId",state,"deviceId","snapshotState","filesystemSnapshotId","snapshotTakenAt")
    VALUES($1,$2,$3,'private-template-id',$4,'paused',$5,'ready','private-snapshot-id','2026-11-19T13:00:00Z')`,
  [run, workspace.id, owner, randomUUID(), source])
  const directory = randomUUID(), hiddenDirectory = randomUUID(), environment = randomUUID()
  for (const [id, userId] of [[directory, owner], [hiddenDirectory, member]]) {
    await pool.query(`INSERT INTO workspace_projects(id,"userId","workspaceId",name,summary,description,status,priority,lead,team,"startDate","targetDate","issueIds",revision)
      VALUES($1,$2,$3,'Directory','','','planned','none','','','','','[]',1)`, [id, userId, workspace.id])
    await pool.query(`INSERT INTO resource_access_policies(kind,id,"workspaceId","ownerId",visibility,provenance)
      VALUES('project',$1,$2,$3,'private','created')`, [id, workspace.id, userId])
    await pool.query(`INSERT INTO device_project_checkouts("ownerId","workspaceId","projectId","deviceId",root,"updatedAt")
      VALUES($1,$2,$3,$4,$5,'2026-11-19T13:00:00Z')`, [owner, workspace.id, id, source, id === directory ? '/work/visible' : '/work/access-removed'])
  }
  await pool.query(`INSERT INTO workspace_environments(id,"workspaceId",name,configuration,"createdBy","updatedBy")
    VALUES($1,$2,'Runtime','{}',$3,$3)`, [environment, workspace.id, owner])
  await pool.query(`INSERT INTO workspace_project_environments("projectId","workspaceId","environmentId") VALUES($1,$2,$3)`, [directory, workspace.id, environment])
  const foreignAgent = await seedAgent(pool, outsider)
  const foreignRun = await seedRun(pool, { userId: outsider, agentId: foreignAgent, workspaceId: foreign.id })
  await pool.query(`UPDATE agent_runs SET "createdAt"='2026-11-19T12:00:00Z' WHERE id=$1`, [foreignRun])

  const deviceContext = (deviceId = source) => ({ params: Promise.resolve({ deviceId }) })
  const deviceRequest = (action: string, workspaceId = workspace.id) => new Request(`https://mikka.test/api/devices/${source}/${action}?workspaceId=${workspaceId}`)
  const readActivity = (query = '?from=2026-11-19&to=2026-11-19', workspaceId = workspace.id) => activity.GET(
    new Request(`https://mikka.test/api/workspaces/${workspaceId}/activity${query}`), { params: Promise.resolve({ workspaceId }) })
  await t.test('missing session and nonowners cannot read device details or checkpoints', async () => {
    for (const id of [null, member, outsider]) {
      principal = id ? { id } : null
      const response = await detail.GET(deviceRequest('detail'), deviceContext())
      assert.equal(response.status, id === member ? 404 : 403)
      assert.ok(!(await response.text()).includes('owner-host'))
    }
    principal = { id: owner }
    assert.equal((await detail.GET(deviceRequest('detail', foreign.id), deviceContext())).status, 403)
    principal = { id: owner, workspaceId: foreign.id }
    assert.equal((await detail.GET(deviceRequest('detail'), deviceContext())).status, 403)
  })

  await t.test('owner detail returns persisted status and safe checkpoints without provider identifiers or patch data', async () => {
    principal = { id: owner }
    const response = await detail.GET(deviceRequest('detail'), deviceContext())
    assert.equal(response.status, 200)
    const value = await response.json()
    assert.equal(value.device.online, true)
    assert.deepEqual(value.scheduling, { enabled: true, maxConcurrentRuns: 3, activeRuns: 1, availableSlots: 2 })
    assert.equal(value.hardware.hostname, 'owner-host')
    assert.deepEqual(value.directories, [{ environmentIds: [environment], root: '/work/visible', updatedAt: '2026-11-19T13:00:00.000Z' }])
    assert.deepEqual(value.checkpoints, [{ runId: run, kind: 'repository', baseCommit: 'a'.repeat(40), files: 2,
      capturedAt: '2026-11-19T13:00:00.000Z', available: true, unavailableReason: null }])
    assert.deepEqual(value.cloudCheckpoints, [{ runId: run, state: 'ready', capturedAt: '2026-11-19T13:00:00.000Z', available: true }])
    assert.equal(value.migration.available, false)
    assert.equal(value.migration.reason, 'machine_migration_not_supported')
    for (const secret of ['private-checkpoint-patch', 'private-template-id', 'private-snapshot-id']) assert.ok(!JSON.stringify(value).includes(secret))
    await pool.query(`UPDATE workspace_projects SET "archivedAt"=now() WHERE id=$1`, [directory])
    await pool.query(`UPDATE devices SET "sessionClosedAt"=now() WHERE id=$1`, [source])
    const offline = await (await detail.GET(deviceRequest('detail'), deviceContext())).json()
    assert.equal(offline.device.online, false)
    assert.equal(offline.scheduling.availableSlots, 0)
    assert.deepEqual(offline.directories, [])
  })

  await t.test('calendar counts transitions once and groups retry attempts under the thread root', async () => {
    const metadata = (state: string, key: string) => JSON.stringify({ type: 'doc', attrs: { [key]: { assignee: { kind: 'member', id: member, name: 'Member', image: null },
      pullRequests: state === 'open' ? {} : [{ url: 'https://github.com/example/repo/pull/1', state }] } } })
    for (const [revision, status, prState, at] of [[1, 'todo', 'open', '2026-11-18T12:00:00Z'],
      [2, 'done', 'merged', '2026-11-19T14:00:00Z'], [3, 'done', 'merged', '2026-11-19T15:00:00Z']] as const) {
      await pool.query(`INSERT INTO issue_versions(id,"issueId","userId",revision,title,content,status,priority,actor_type,actor_id,"createdAt")
        VALUES($1,$2,$3,$4,'Fixture',$5::jsonb,$6,'normal','user',$7,$8)`,
      [randomUUID(), issue, owner, revision, metadata(prState, revision < 3 ? 'orvilo' : 'mikka'), status, owner, at])
    }
    principal = { id: owner }
    const response = await readActivity()
    assert.equal(response.status, 200)
    const value = await response.json()
    assert.deepEqual(value.contributions.sort((a: { memberId: string }, b: { memberId: string }) => a.memberId.localeCompare(b.memberId)), [
      { day: '2026-11-19', memberId: owner, completedTasks: 0, mergedPullRequests: 0, threads: 1 },
      { day: '2026-11-19', memberId: member, completedTasks: 1, mergedPullRequests: 1, threads: 0 },
    ].sort((a, b) => a.memberId.localeCompare(b.memberId)))
    assert.equal(value.mergedPullRequests, 0, 'a manually linked PR does not count as Mikka-published')
    assert.equal(value.mergedPullRequestsAll, 0)
    assert.deepEqual(value.previous, { mergedPullRequests: 0, mergedPullRequestsAll: 0 })
    assert.deepEqual(value.threadCosts, { available: false, reason: 'thread_cost_ledger_pending', items: null })
    assert.equal(value.dateSource, 'recorded_events')
    assert.ok(!JSON.stringify(value).includes('https://github.com'))
    const groupReply = await seedRun(pool, { userId: owner, agentId: agent, workspaceId: workspace.id, issueId: null })
    await pool.query(`UPDATE agent_runs SET kind='group_chat',"createdAt"='2026-11-19T16:00:00Z' WHERE id=$1`, [groupReply])
    const nextDayRetry = await seedRun(pool, { userId: owner, agentId: agent, workspaceId: workspace.id, issueId: issue })
    await pool.query(`UPDATE agent_runs SET "retryOf"=$2,"createdAt"='2026-11-20T12:00:00Z' WHERE id=$1`, [nextDayRetry, run])
    const ownerMetadata = JSON.stringify({ type: 'doc', attrs: { mikka: {
      assignee: { kind: 'member', id: owner, name: 'Owner', image: null }, pullRequests: [] } } })
    for (const [revision, status, at] of [[4, 'todo', '2026-11-19T16:00:00Z'], [5, 'done', '2026-11-19T17:00:00Z']] as const) {
      await pool.query(`INSERT INTO issue_versions(id,"issueId","userId",revision,title,content,status,priority,actor_type,actor_id,"createdAt")
        VALUES($1,$2,$3,$4,'Fixture',$5::jsonb,$6,'normal','user',$7,$8)`,
      [randomUUID(), issue, owner, revision, ownerMetadata, status, owner, at])
    }
    assert.deepEqual((await (await readActivity()).json()).contributions.sort((a: { memberId: string }, b: { memberId: string }) => a.memberId.localeCompare(b.memberId)), [
      { day: '2026-11-19', memberId: owner, completedTasks: 0, mergedPullRequests: 0, threads: 1 },
      { day: '2026-11-19', memberId: member, completedTasks: 1, mergedPullRequests: 1, threads: 0 },
    ].sort((a, b) => a.memberId.localeCompare(b.memberId)))
    await workspacePool.query(`UPDATE mikka_workspace_members SET status='suspended' WHERE "workspaceId"=$1 AND "userId"=$2`, [workspace.id, member])
    try {
      assert.deepEqual((await (await readActivity()).json()).contributions, [
        { day: '2026-11-19', memberId: owner, completedTasks: 1, mergedPullRequests: 0, threads: 1 },
      ])
    } finally {
      await workspacePool.query(`UPDATE mikka_workspace_members SET status='active' WHERE "workspaceId"=$1 AND "userId"=$2`, [workspace.id, member])
    }
    assert.deepEqual((await (await readActivity('?from=2026-11-20&to=2026-11-20')).json()).contributions, [])
    assert.equal((await readActivity('?from=2026-11-31')).status, 400)
    assert.equal((await readActivity('?groupBy=invalid')).status, 400)
  })

  await t.test('counts duplicate eligible roots once for their persisted Work Thread across calendar intervals', async () => {
    const sharedAttemptThread = randomUUID(), independentThread = randomUUID()
    for (const [id, issueId] of [[sharedAttemptThread, null], [independentThread, issue]] as const) {
      await pool.query(`INSERT INTO threads(id,workspace_id,owner_id,kind,issue_id,created_at,updated_at)
        VALUES($1,$2,$3,'work',$4,'2026-11-21T10:00:00Z','2026-11-21T10:00:00Z')`, [id, workspace.id, owner, issueId])
    }
    // These have a real canonical binding but deliberately no legacy retry/continue edge.
    for (const [id, at] of [
      [sharedAttemptThread, '2026-11-21T12:00:00Z'],
      [sharedAttemptThread, '2026-11-21T12:00:00Z'],
      [independentThread, '2026-11-21T14:00:00Z'],
      [sharedAttemptThread, '2026-11-24T12:00:00Z'],
    ] as const) {
      const attempt = await seedRun(pool, { userId: owner, agentId: agent, workspaceId: workspace.id,
        issueId: id === independentThread ? issue : null })
      await pool.query('UPDATE agent_runs SET thread_id=$1,"createdAt"=$2 WHERE id=$3', [id, at, attempt])
    }
    principal = { id: owner }
    const first = await readActivity('?from=2026-11-21&to=2026-11-21')
    const later = await readActivity('?from=2026-11-24&to=2026-11-24')
    assert.equal(first.status, 200)
    assert.equal(later.status, 200)
    assert.deepEqual([(await first.json()).contributions, (await later.json()).contributions], [
      [{ day: '2026-11-21', memberId: owner, completedTasks: 0, mergedPullRequests: 0, threads: 2 }],
      [],
    ], 'known duplicate root events collapse at the earliest qualifying root, without consuming a different Thread')
  })

  const countsByDay = async (days: string[]) => {
    principal = { id: owner }
    return Promise.all(days.map(async day => {
      const response = await readActivity(`?from=${day}&to=${day}`)
      assert.equal(response.status, 200)
      const body = await response.json() as { contributions: { memberId: string; threads: number }[] }
      return body.contributions.map(row => [row.memberId, row.threads])
    }))
  }
  const calendarThread = async (issueId: string, at: string) => {
    const id = randomUUID()
    await pool.query(`INSERT INTO threads(id,workspace_id,owner_id,issue_id,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,$5)`, [id, workspace.id, owner, issueId, at])
    return id
  }
  const calendarAttempt = async (issueId: string, at: string, threadId: string | null, parent = null as string | null) => {
    const attempt = await seedRun(pool, { userId: owner, agentId: agent, workspaceId: workspace.id, issueId })
    await pool.query('UPDATE agent_runs SET "createdAt"=$1,thread_id=$2,"continuesRunId"=$3 WHERE id=$4', [at, threadId, parent, attempt])
    return attempt
  }

  await t.test('uses the earliest qualifying root across changed Task visibility', async () => {
    const priorTask = await seedIssue(pool, member, workspace.id, { registered: true })
    await pool.query("UPDATE resource_access_policies SET visibility='private' WHERE kind='task' AND id=$1", [priorTask])
    const thread = await calendarThread(issue, '2026-12-01T09:00:00Z')
    await calendarAttempt(priorTask, '2026-12-01T10:00:00Z', thread)
    await calendarAttempt(issue, '2026-12-02T10:00:00Z', thread)
    await calendarAttempt(issue, '2026-12-05T10:00:00Z', thread)
    assert.deepEqual(await countsByDay(['2026-12-01', '2026-12-02', '2026-12-05']),
      [[], [[owner, 1]], []], 'a prior root without an authorized Task cannot hide the first qualifying root')
  })

  await t.test('does not coalesce root credits without an owned visible Work Thread', async () => {
    const deniedTask = await seedIssue(pool, member, workspace.id, { registered: true })
    await pool.query("UPDATE resource_access_policies SET visibility='private' WHERE kind='task' AND id=$1", [deniedTask])
    const hidden = await calendarThread(deniedTask, '2026-12-03T09:00:00Z')
    const otherOwner = await calendarThread(issue, '2026-12-04T09:00:00Z')
    await pool.query('UPDATE threads SET owner_id=$1 WHERE id=$2', [member, otherOwner])
    for (const [thread, day] of [[hidden, '2026-12-03'], [otherOwner, '2026-12-04']] as const) {
      await calendarAttempt(issue, `${day}T10:00:00Z`, thread)
      await calendarAttempt(issue, `${day}T11:00:00Z`, thread)
    }
    assert.deepEqual(await countsByDay(['2026-12-03', '2026-12-04']), [[[owner, 2]], [[owner, 2]]],
      'a binding that the reader cannot identify as this owner’s visible Work Thread cannot suppress qualifying roots')
  })

  await t.test('keeps legacy partial Thread bindings and split roots on existing calendar eligibility', async () => {
    const bound = await calendarThread(issue, '2026-12-07T09:00:00Z')
    const legacy = await calendarAttempt(issue, '2026-12-07T10:00:00Z', null)
    const firstBound = await calendarAttempt(issue, '2026-12-09T10:00:00Z', bound, legacy)
    await calendarAttempt(issue, '2026-12-10T10:00:00Z', bound, firstBound)

    const split = await calendarThread(issue, '2026-12-12T09:00:00Z')
    const splitLegacy = await calendarAttempt(issue, '2026-12-12T10:00:00Z', null)
    await calendarAttempt(issue, '2026-12-14T10:00:00Z', split, splitLegacy)
    await calendarAttempt(issue, '2026-12-15T10:00:00Z', split)
    assert.deepEqual(await countsByDay(['2026-12-07', '2026-12-09', '2026-12-10', '2026-12-12', '2026-12-14', '2026-12-15']),
      [[[owner, 1]], [], [], [[owner, 1]], [], [[owner, 1]]],
      'a transitional continuation is not a root; an independent rooted binding keeps its own recorded day')
  })

  await t.test('keeps the existing root credit across unbound retries before the first bound attempt', async () => {
    const thread = await calendarThread(issue, '2026-12-16T09:00:00Z')
    const root = await calendarAttempt(issue, '2026-12-16T10:00:00Z', null)
    const retry = await calendarAttempt(issue, '2026-12-18T10:00:00Z', null)
    await pool.query('UPDATE agent_runs SET "retryOf"=$1 WHERE id=$2', [root, retry])
    const firstBound = await calendarAttempt(issue, '2026-12-21T10:00:00Z', thread, retry)
    await calendarAttempt(issue, '2026-12-22T10:00:00Z', thread, firstBound)

    assert.deepEqual(await countsByDay(['2026-12-16', '2026-12-18', '2026-12-21', '2026-12-22']),
      [[[owner, 1]], [], [], []], 'the credit for an established root is not moved to a later execution')
  })

  await t.test('counts the single Factory question root when recorded recovery parents converge', async () => {
    const thread = await calendarThread(issue, '2026-12-23T09:00:00Z')
    const root = await calendarAttempt(issue, '2026-12-23T10:00:00Z', null)
    const failedAnswer = await calendarAttempt(issue, '2026-12-24T10:00:00Z', null)
    const recovered = await calendarAttempt(issue, '2026-12-25T10:00:00Z', thread, failedAnswer)
    const question = { questionId: randomUUID(), originRunId: root, originSessionId: 'activity-question-fixture',
      followUp: 'Continue the existing Task', requireSessionResume: true }
    // Match persisted Factory recovery: the origin session points to root, while
    // continuesRunId names the failed answer that the new attempt recovers.
    await pool.query(`UPDATE agent_runs SET "questionContinuation"=$1,
      status=CASE WHEN id=$3 THEN 'failed' ELSE status END WHERE id=ANY($2::uuid[])`,
    [JSON.stringify(question), [failedAnswer, recovered], failedAnswer])

    const { readOwnedThread } = await import('../lib/thread-lifecycle-owner')
    const canonical = await readOwnedThread(pool, { ownerId: owner, workspaceId: workspace.id, runId: thread })
    assert.deepEqual([canonical?.rootRunId, canonical?.threadId, canonical?.latestRunId], [root, thread, recovered])
    assert.deepEqual(await countsByDay(['2026-12-23', '2026-12-24', '2026-12-25']),
      [[[owner, 1]], [], []], 'two durable parents that reach the same root are still one Work Thread')
  })

  await t.test('keeps two different legacy roots separate when a bound attempt names both', async () => {
    const thread = await calendarThread(issue, '2026-12-26T09:00:00Z')
    const left = await calendarAttempt(issue, '2026-12-26T10:00:00Z', null)
    const right = await calendarAttempt(issue, '2026-12-27T10:00:00Z', null)
    const later = await calendarAttempt(issue, '2026-12-28T10:00:00Z', thread, left)
    await pool.query('UPDATE agent_runs SET "retryOf"=$1 WHERE id=$2', [right, later])
    assert.deepEqual(await countsByDay(['2026-12-26', '2026-12-27', '2026-12-28']),
      [[[owner, 1]], [[owner, 1]], []], 'an ambiguous binding never changes either legacy root or creates a third event')
  })

  await t.test('preserves legacy root eligibility at and beyond the history depth cap', async () => {
    const thread = await calendarThread(issue, '2026-11-25T09:00:00Z')
    const root = await calendarAttempt(issue, '2026-11-25T10:00:00Z', null)
    let parent = root
    for (let hop = 1; hop < RUN_CHAIN_MAX_DEPTH; hop++) {
      parent = await calendarAttempt(issue, '2026-11-26T10:00:00Z', null, parent)
    }
    const firstBound = await calendarAttempt(issue, '2026-11-27T10:00:00Z', thread, parent)
    assert.deepEqual(await countsByDay(['2026-11-25', '2026-11-27']), [[[owner, 1]], []])

    const beyond = await calendarAttempt(issue, '2026-11-28T10:00:00Z', thread, firstBound)
    assert.deepEqual(await countsByDay(['2026-11-25', '2026-11-27', '2026-11-28']),
      [[[owner, 1]], [], []], 'the existing calendar root predicate does not make longer continuations new threads')

    await pool.query('DELETE FROM agent_runs WHERE id=$1', [beyond])
    const older = await calendarAttempt(issue, '2026-11-23T18:00:00Z', null)
    await pool.query('UPDATE agent_runs SET "retryOf"=$1 WHERE id=$2', [older, root])
    assert.deepEqual(await countsByDay(['2026-11-23', '2026-11-25', '2026-11-27']),
      [[[owner, 1]], [], []], 'an older recorded root still owns the eligible contribution beyond the hop limit')
  })

  await t.test('does not consolidate a legacy link that crosses Task scope', async () => {
    const otherTask = await seedIssue(pool, owner, workspace.id, { registered: true })
    const legacy = await calendarAttempt(otherTask, '2026-12-11T10:00:00Z', null)
    const thread = await calendarThread(issue, '2026-12-13T09:00:00Z')
    await calendarAttempt(issue, '2026-12-13T10:00:00Z', thread, legacy)
    assert.deepEqual(await countsByDay(['2026-12-11', '2026-12-13']), [[[owner, 1]], [[owner, 1]]])
  })

  await t.test('revoked task access also removes checkpoint metadata for the original run owner', async () => {
    principal = { id: owner }
    await pool.query(`UPDATE resource_access_policies SET "ownerId"=$2,visibility='private' WHERE kind='task' AND id=$1`, [issue, member])
    try {
      const value = await (await detail.GET(deviceRequest('detail'), deviceContext())).json()
      assert.deepEqual(value.checkpoints, [])
      assert.deepEqual(value.cloudCheckpoints, [])
    } finally {
      await pool.query('UPDATE resource_access_policies SET "ownerId"=$2 WHERE kind=\'task\' AND id=$1', [issue, owner])
    }
  })

  await t.test('ordinary members, outsiders, suspended administrators and other workspace tokens cannot read the administrator calendar', async () => {
    for (const id of [null, member, outsider]) {
      principal = id ? { id } : null
      assert.equal((await readActivity()).status, 403)
    }
    principal = { id: owner, workspaceId: foreign.id }
    assert.equal((await readActivity()).status, 403)
    principal = { id: owner }
    await pool.query(`UPDATE mikka_workspace_members SET status='suspended' WHERE "workspaceId"=$1 AND "userId"=$2`, [workspace.id, owner])
    assert.equal((await readActivity()).status, 403)
    assert.equal((await detail.GET(deviceRequest('detail'), deviceContext())).status, 403)
  })
})

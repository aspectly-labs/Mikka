// Bot settings aligned with Capy's Captain (drizzle/20261120044916_bot_settings.sql) against a real PostgreSQL:
// Environment binding and the retired repository's backfill, alias, defaults, effort, access, followers and transfer.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { dbUrl, seedBot, seedUser, seedWorkspace } from './support/workspace-admin-db'

test('bot settings', { skip: !dbUrl }, async t => {
  const { Pool } = await import('pg')
  const pool = new Pool({ connectionString: dbUrl, max: 2 })
  const { ActionFailureError } = await import('../lib/action-error')
  const { createOwnedBot } = await import('../lib/bot-create')
  const { updateOwnedBot } = await import('../lib/bot-update')
  const store = await import('../lib/bot-settings-store')
  const { AgentProfileStore } = await import('../lib/factory/agent-profile-store')
  const { createWorkspaceWorker, getWorkspaceWorker, listWorkspaceWorkers, updateWorkspaceWorker } = await import('../lib/factory/worker-service')
  const profiles = new AgentProfileStore(pool)
  const access = await import('../lib/bot-access')
  const { botRepository } = await import('../lib/bot-environment')
  const { backfillBotEnvironments, MIGRATION_ACTOR } = await import('../scripts/bot-environment-backfill.mjs')
  const { pool: appPool } = await import('../lib/db')
  const { workspacePool } = await import('../lib/workspace-db')
  t.after(async () => { await Promise.all([pool.end(), appPool.end(), workspacePool.end()]) })
  const rejects = (promise: Promise<unknown>, code: string) => assert.rejects(promise, (error: unknown) => error instanceof ActionFailureError && error.code === code)
  const environment = async (workspaceId: string, name: string, repositoryKeys: string[], archived = false) => {
    const id = randomUUID()
    await pool.query(`insert into workspace_environments(id,"workspaceId",name,configuration,"createdBy","updatedBy","archivedAt") values($1,$2,$3,$4,'fixture','fixture',$5)`,
      [id, workspaceId, name, JSON.stringify({ runtime: 'any', harness: 'any', variables: {}, secretIds: [], repositoryKeys }), archived ? new Date() : null])
    return id
  }
  const row = async (id: string) => (await pool.query('select * from bots where id=$1', [id])).rows[0]
  const waitForBotWrite = async (pid: number) => {
    const until = Date.now() + 5_000
    while (!(await pool.query('SELECT 1 FROM pg_stat_activity WHERE $1::integer = ANY(pg_blocking_pids(pid))', [pid])).rowCount) {
      assert.ok(Date.now() < until, 'the conditional update must be waiting for the row')
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  }

  const owner = await seedUser(pool, 'owner'), member = await seedUser(pool, 'member'), outsider = await seedUser(pool, 'outsider')
  const ws = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }, { userId: member, role: 'member' }])
  const other = await seedWorkspace(pool, outsider, [{ userId: outsider, role: 'admin' }])
  const me = { ownerId: owner, workspaceId: ws.id }
  const actor = { userId: owner, workspaceId: ws.id }
  const defaultEnv = await environment(ws.id, 'Default', ['v2/github.com/acme/web'])
  const apiEnv = await environment(ws.id, 'API', ['v2/github.com/acme/api', 'v2/github.com/acme/shared'])
  const archivedEnv = await environment(ws.id, 'Old', [], true)
  const foreignEnv = await environment(other.id, 'Theirs', [])

  await t.test('Bot creation commits inherited and explicit visibility and rejects disallowed private work', async () => {
    const { writeSettings } = await import('../lib/settings/store')
    const settings = { userId: owner, workspaceId: ws.id }
    const look = { environmentId: defaultEnv, color: 'encre', shape: 'cercle' }
    const set = (values: Record<string, boolean | string | null>) => writeSettings(settings, 'workspace', { values })
    await set({ newWorkVisibility: 'shared' })
    try {
      const inherited = await createOwnedBot(me, { ...look, name: 'Inherited visibility' })
      const explicit = await createOwnedBot(me, { ...look, name: 'Explicit privacy', visibility: 'private' })
      assert.equal((await access.botAccess(actor, inherited.id)).visibility, 'shared')
      assert.equal((await access.botAccess(actor, explicit.id)).visibility, 'private')
      await set({ allowPrivateNewWork: false })
      await rejects(access.setBotVisibility(actor, inherited.id, 'private'), 'privateWorkNotAllowed')
      assert.equal((await access.botAccess(actor, inherited.id)).visibility, 'shared')
      assert.equal((await access.setBotVisibility(actor, explicit.id, 'private')).visibility, 'private')
      await assert.rejects(createOwnedBot(me, { ...look, name: 'Denied privacy', visibility: 'private' }))
      assert.equal((await pool.query('SELECT id FROM bots WHERE "workspaceId"=$1 AND name=$2', [ws.id, 'Denied privacy'])).rowCount, 0)
    } finally {
      await pool.query('DELETE FROM bots WHERE "workspaceId"=$1 AND name=ANY($2::text[])', [ws.id, ['Inherited visibility', 'Explicit privacy']])
      await set({ newWorkVisibility: null, allowPrivateNewWork: null })
    }
  })

  await t.test('the computer tool creates an ordinary bound Bot and replays only its own request', async () => {
    const { ComputerStore } = await import('../lib/computer/store')
    const store = new ComputerStore(pool), id = randomUUID()
    const result = await store.createBot(actor, 'Computer work', { id, environmentId: defaultEnv })
    assert.equal(result.id, id)
    assert.equal((await row(id)).environmentId, defaultEnv)
    assert.deepEqual(await store.createBot(actor, 'Computer work', { id, environmentId: defaultEnv }), result)
    await assert.rejects(store.createBot(actor, 'Changed name', { id, environmentId: defaultEnv }), { status: 409 })
    await assert.rejects(store.createBot(actor, 'Computer work', { id, environmentId: apiEnv }), { status: 409 })
    await assert.rejects(store.createBot({ userId: outsider, workspaceId: other.id }, 'Computer work', { id, environmentId: foreignEnv }))
  })

  await t.test('a new Bot binds an Environment and never writes the retired repository', async () => {
    const sharedKey = 'v2/github.com/acme/shared'
    const another = await environment(ws.id, 'Other shared checkout', [sharedKey])
    const input = { name: 'Ambiguous', shape: 'cercle', repository: 'acme/shared' }
    await rejects(createOwnedBot(me, input), 'botEnvironmentUnavailable')
    await rejects(createOwnedBot(me, { name: 'Missing', shape: 'cercle' }), 'botEnvironmentUnavailable')
    const plain = await createOwnedBot(me, { name: 'Plain', shape: 'cercle', environmentId: another })
    assert.equal((await row(plain.id)).environmentId, another)
    assert.equal((await row(plain.id)).repository, null)
    assert.equal(plain.factoryName, 'Plain')
    const picked = await createOwnedBot(me, { name: 'Picked', color: 'encre', shape: 'cercle', environmentId: apiEnv })
    assert.equal((await row(picked.id)).environmentId, apiEnv)
    assert.equal(await botRepository({ workspaceId: ws.id, environmentId: apiEnv }), 'v2/github.com/acme/api')
    await rejects(botRepository({ workspaceId: ws.id, environmentId: archivedEnv }), 'botEnvironmentUnavailable')
    await rejects(botRepository({ workspaceId: ws.id, environmentId: null }), 'botEnvironmentUnavailable')
    await rejects(createOwnedBot(me, { name: 'Archived', color: 'encre', shape: 'cercle', environmentId: archivedEnv }), 'botEnvironmentUnavailable')
    await rejects(createOwnedBot(me, { name: 'Foreign', color: 'encre', shape: 'cercle', environmentId: foreignEnv }), 'botEnvironmentUnavailable')
    assert.equal((await pool.query('select count(*)::int as n from bots where name in ($1,$2) and "workspaceId"=$3', ['Archived', 'Foreign', ws.id])).rows[0].n, 0)
  })

  await t.test('only first-use onboarding creates a paired empty Environment, once under concurrent requests', async () => {
    const { ensureCoordinatorBot } = await import('../lib/computer/auto-runtime')
    const empty = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }, { userId: member, role: 'member' }])
    const who = { userId: owner, workspaceId: empty.id }
    await rejects(ensureCoordinatorBot(pool, { userId: member, workspaceId: empty.id }), 'botNotFound')
    await rejects(createOwnedBot({ ownerId: member, workspaceId: empty.id }, { name: 'First', shape: 'cercle' }), 'botEnvironmentUnavailable')
    await rejects(createOwnedBot({ ownerId: member, workspaceId: empty.id },
      { name: 'Denied seed', shape: 'cercle', visibility: 'private', subscribers: [owner] }, { seed: true }), 'botSubscriberNoAccess')
    const { withWorkspaceConnection } = await import('../lib/workspace-db')
    const { COMMIT_EXECUTOR } = await import('../lib/db/commit-effects')
    await withWorkspaceConnection(async () => {
      const client = Reflect.get(workspacePool, COMMIT_EXECUTOR) as import('pg').PoolClient
      const query = client.query
      const failure = new Error('workspace commit failed')
      const fault = t.mock.method(client, 'query', (...args: unknown[]) => {
        const statement = typeof args[0] === 'string' ? args[0] : (args[0] as { text: string }).text
        if (/^commit$/i.test(statement)) throw failure
        return Reflect.apply(query, client, args)
      })
      try { await assert.rejects(ensureCoordinatorBot(pool, who), (error: unknown) => error === failure || error instanceof Error && error.cause === failure) }
      finally { fault.mock.restore() }
    })
    const count = async () => (await pool.query(`select
      (select count(*)::int from workspace_environments where "workspaceId"=$1) as environments,
      (select count(*)::int from bots where "workspaceId"=$1) as bots`, [empty.id])).rows[0]
    assert.deepEqual(await count(), { environments: 0, bots: 0 })
    const { db, withDatabaseTransaction } = await import('../lib/db')
    await assert.rejects(db.transaction(tx => withDatabaseTransaction(tx, async () => {
      await ensureCoordinatorBot(pool, who)
      throw new Error('app rolled back')
    })), /app rolled back/)
    assert.deepEqual(await count(), { environments: 1, bots: 0 })
    const [first, second] = await Promise.all([ensureCoordinatorBot(pool, who), ensureCoordinatorBot(pool, who)])
    assert.equal(first, second)
    assert.equal(await ensureCoordinatorBot(pool, who), first)
    const made = (await row(first)).environmentId
    assert.ok(made)
    assert.deepEqual((await pool.query(`select id,"createdBy",configuration->'repositoryKeys' as keys from workspace_environments where "workspaceId"=$1`, [empty.id])).rows, [{ id: made, createdBy: owner, keys: [] }])
    assert.equal((await pool.query(`select count(*)::int as n from workspace_resource_events where "resourceId"=$1 and kind='environment.saved'`, [made])).rows[0].n, 1)
  })

  await t.test('binding an Environment needs the binder to reach it', async () => {
    // The outsider owns a Bot in another workspace and is not a member of this one.
    const theirs = await seedBot(pool, other.id, outsider, 'Outsider bot')
    await rejects(updateOwnedBot({ ownerId: outsider, workspaceId: other.id }, { botId: theirs, environmentId: defaultEnv }), 'botEnvironmentUnavailable')
    await pool.query(`update mikka_workspace_members set status='suspended' where "workspaceId"=$1 and "userId"=$2`, [ws.id, member])
    const memberBot = await seedBot(pool, ws.id, member, 'Suspended member bot')
    await rejects(updateOwnedBot({ ownerId: member, workspaceId: ws.id }, { botId: memberBot, environmentId: apiEnv }), 'botEnvironmentUnavailable')
    await pool.query(`update mikka_workspace_members set status='active' where "workspaceId"=$1 and "userId"=$2`, [ws.id, member])
    await updateOwnedBot({ ownerId: member, workspaceId: ws.id }, { botId: memberBot, environmentId: apiEnv })
    assert.equal((await row(memberBot)).environmentId, apiEnv)
  })

  await t.test('alias: lowercase, unique in the workspace, cleared with null', async () => {
    const a = await createOwnedBot(me, { environmentId: defaultEnv, name: 'Alias A', color: 'encre', shape: 'cercle', alias: 'Release' })
    assert.equal((await row(a.id)).alias, 'release')
    const b = await seedBot(pool, ws.id, member, 'Alias B')
    await rejects(updateOwnedBot({ ownerId: member, workspaceId: ws.id }, { botId: b, alias: 'RELEASE' }), 'botAliasTaken')
    await rejects(updateOwnedBot({ ownerId: member, workspaceId: ws.id }, { botId: b, alias: 'no spaces' }), 'botAliasInvalid')
    const elsewhere = await seedBot(pool, other.id, outsider, 'Elsewhere')
    await updateOwnedBot({ ownerId: outsider, workspaceId: other.id }, { botId: elsewhere, alias: 'release' })
    assert.equal((await row(elsewhere)).alias, 'release', 'another workspace may reuse it')
    await updateOwnedBot(me, { botId: a.id, alias: null })
    await updateOwnedBot({ ownerId: member, workspaceId: ws.id }, { botId: b, alias: 'release' })
    assert.equal((await row(b)).alias, 'release')
  })

  await t.test('Tasks run on, default Agent and profile belong to the owner', async () => {
    const bot = await seedBot(pool, ws.id, owner, 'Captain')
    await updateOwnedBot(me, { botId: bot, environmentId: defaultEnv })
    const device = randomUUID(), theirs = randomUUID()
    await pool.query(`insert into devices (id,"ownerId",name,kind,enabled) values ($1,$2,'mine','local',true),($3,$4,'theirs','local',true)`, [device, owner, theirs, member])
    await updateOwnedBot(me, { botId: bot, crewTarget: { kind: 'device', deviceId: device }, defaultAgent: 'codex', runsOn: { kind: 'device', deviceId: device, checkout: 'worktree' } })
    const { ownedBotRepository } = await import('../lib/bot-environment')
    assert.equal(await ownedBotRepository(me.ownerId, me.workspaceId, bot), 'v2/github.com/acme/web')
    assert.equal(await ownedBotRepository(member, me.workspaceId, bot), null)
    assert.partialDeepStrictEqual(await store.readOwnedBotSettings(pool, me, bot), {
      crewTarget: { kind: 'device', deviceId: device }, defaultAgent: 'codex', defaultProfileId: null, defaultPlannerId: null,
    })
    await rejects(updateOwnedBot(me, { botId: bot, crewTarget: { kind: 'device', deviceId: theirs } }), 'botTargetUnavailable')
    await rejects(updateOwnedBot(me, { botId: bot, runsOn: { kind: 'device', deviceId: theirs, checkout: 'linked' } }), 'botTargetUnavailable')
    // A disabled or removed computer is not one a Bot can name, nor is one whose owner is no longer a member here.
    const off = randomUUID(), gone = randomUUID()
    await pool.query(`insert into devices (id,"ownerId",name,kind,enabled,"removedAt") values ($1,$3,'off','local',false,null),($2,$3,'gone','local',true,now())`, [off, gone, owner])
    await rejects(updateOwnedBot(me, { botId: bot, crewTarget: { kind: 'device', deviceId: off } }), 'botTargetUnavailable')
    await rejects(updateOwnedBot(me, { botId: bot, crewTarget: { kind: 'device', deviceId: gone } }), 'botTargetUnavailable')
    const leftBot = await seedBot(pool, other.id, owner, 'Left workspace bot')
    await pool.query(`update mikka_workspace_members set status='suspended' where "workspaceId"=$1 and "userId"=$2`, [other.id, owner])
    await rejects(updateOwnedBot({ ownerId: owner, workspaceId: other.id }, { botId: leftBot, crewTarget: { kind: 'device', deviceId: device } }), 'botTargetUnavailable')
    await pool.query(`update mikka_workspace_members set status='active' where "workspaceId"=$1 and "userId"=$2`, [other.id, owner])
    await rejects(updateOwnedBot(me, { botId: bot, defaultProfileId: randomUUID() }), 'botTargetUnavailable')
    await rejects(updateOwnedBot(me, { botId: bot, defaultAgent: 'cursor' as 'codex' }), 'validationGeneric')
    await rejects(updateOwnedBot({ ownerId: member, workspaceId: ws.id }, { botId: bot, defaultAgent: 'claude_code' }), 'botNotFound')
    await updateOwnedBot(me, { botId: bot, crewTarget: { kind: 'cloud', provider: 'cloudflare' } })
    assert.deepEqual((await row(bot)).crewTarget, { kind: 'cloud', provider: 'cloudflare' })
    await updateOwnedBot(me, { botId: bot, crewTarget: null, defaultAgent: null, runsOn: null })
    assert.equal(await ownedBotRepository(me.ownerId, me.workspaceId, bot), 'v2/github.com/acme/web')
    assert.partialDeepStrictEqual(await store.readOwnedBotSettings(pool, me, bot), {
      crewTarget: null, defaultAgent: null, defaultProfileId: null, defaultPlannerId: null,
    })
  })

  await t.test('Worker roles survive partial edits and legacy profile writes, with independent versions and idempotency', async () => {
    const input = { name: 'Design', capabilityRole: 'analyst', instructions: 'Write acceptance criteria', skills: ['systematic-debugging'], requestId: randomUUID() }
    const planner = await createWorkspaceWorker(profiles, me, input)
    assert.equal((await createWorkspaceWorker(profiles, me, input)).id, planner.id)
    await assert.rejects(createWorkspaceWorker(profiles, me, { ...input, capabilityRole: 'implementer' }), { code: 'agentProfileRequestConflict' })
    const edit = (patch: object) => updateWorkspaceWorker(profiles, me, planner.id, { name: 'Plan', version: 1, ...patch })
    await assert.rejects(edit({ capabilityRole: 'implementer' }), { code: 'agentProfilePinConflict' })
    await assert.rejects(edit({ stageIds: ['implement'] }), { code: 'agentProfilePinConflict' })
    const saved = await edit({})
    assert.equal(saved.version, 2)
    assert.equal(saved.capabilityRole, 'analyst')
    assert.deepEqual(saved.stageIds, ['spec'])
    assert.deepEqual(saved.skills, input.skills)
    assert.equal(saved.instructions, input.instructions)
    await assert.rejects(edit({ enabled: false }), { code: 'agentProfileVersionConflict' })
    const legacy = { name: 'Legacy', roles: ['implementer'], harness: 'codex', effort: 'high', skills: input.skills }
    const changed = await profiles.update(me, planner.id, 2, legacy)
    assert.deepEqual(changed.roles, ['planner'])
    assert.equal(changed.harness, 'auto')
    assert.deepEqual(changed.model, { mode: 'inherit' })
    assert.equal(changed.effort, undefined)
    assert.deepEqual((await profiles.history(me, planner.id)).map(record => record.definition.roles), [['planner'], ['planner'], ['planner']])
    const other = await profiles.create(me, { name: 'Legacy creator', roles: ['planner'] })
    await profiles.update(me, other.id, 1, { name: 'Legacy editor', roles: ['planner'] })
    assert.equal((await getWorkspaceWorker(profiles, me, other.id)).capabilityRole, 'implementer')
    await assert.rejects(edit({ version: 3, skills: ['unknown-skill'] }), { code: 'agentProfileSkillUnavailable' })
    await profiles.archive(me, planner.id, 3)
    await assert.rejects(edit({ version: 4 }), { code: 'agentProfileArchived' })
  })

  await t.test('each Bot stores independent Planner and Implementer defaults by Worker ID', async () => {
    const { GET, PATCH } = await import('../app/api/bots/[botId]/route')
    const { inRequest, threadActionSession } = await import('./support/thread-action-request')
    const { assignedTaskWorker } = await import('../lib/coordinator/task-worker')
    const { setOwnedBotArchived } = await import('../lib/bot-lifecycle')
    const create = (capabilityRole: 'analyst' | 'implementer', scope = me) =>
      createWorkspaceWorker(profiles, scope, { name: 'Same name', capabilityRole })
    const [planner, analyst, writer, editor] = await Promise.all([create('analyst'), create('analyst'), create('implementer'), create('implementer')])
    const workers = [planner, analyst, writer, editor]
    const { seedWorkerAssignments } = await import('./support/worker-routing')
    await seedWorkerAssignments(pool, me, {
      place: 'cloud', harness: 'codex', model: 'gpt-5', source: { kind: 'subscription', connectionId: randomUUID() },
    }, ['implementer', ...workers.map(worker => worker.id)])
    assert.equal(new Set(workers.map(worker => worker.id)).size, 4)
    const listed = new Map((await listWorkspaceWorkers(profiles, me)).map(worker => [worker.id, worker]))
    for (const [i, worker] of workers.entries()) {
      assert.equal(listed.get(worker.id)?.capabilityRole, i < 2 ? 'analyst' : 'implementer')
      assert.deepEqual(listed.get(worker.id)?.stageIds, i < 2 ? ['spec'] : ['implement'])
    }
    const first = await createOwnedBot(me, { name: 'Drafts', shape: 'cercle', environmentId: defaultEnv })
    const second = await createOwnedBot(me, { name: 'Reviews', shape: 'cercle', environmentId: apiEnv, defaultPlannerId: analyst.id, defaultProfileId: editor.id })
    const session = await threadActionSession(owner, ws.id)
    const detail = async (botId: string, patch?: { defaultProfileId?: string | null; defaultPlannerId?: string | null }, status = 200) => {
      const request = new Request(`${session.headers.origin}/api/bots/${botId}?workspaceId=${ws.id}`, {
        method: patch ? 'PATCH' : 'GET', headers: { ...session.headers, 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      })
      const response = await inRequest(request, () => (patch ? PATCH : GET)(request, { params: Promise.resolve({ botId }) }))
      const body = await response.json()
      assert.equal(response.status, status, JSON.stringify(body))
      if (status === 200) assert.equal(body.id, botId)
      else assert.deepEqual(body, { error: status === 404 ? 'botNotFound' : 'botTargetUnavailable' })
      return [body.defaultPlannerId, body.defaultProfileId]
    }
    const dispatched = async (botId: string, profileId?: string) =>
      (await assignedTaskWorker(pool, { ...me, botId }, 'execute', profileId)).profileId
    assert.deepEqual(await detail(first.id), [null, null])
    assert.deepEqual(await detail(first.id, { defaultPlannerId: planner.id, defaultProfileId: writer.id }), [planner.id, writer.id])
    assert.deepEqual(await detail(second.id), [analyst.id, editor.id])
    assert.equal((await assignedTaskWorker(pool, { ...me, botId: first.id }, 'spec')).profileId, planner.id)
    assert.equal((await assignedTaskWorker(pool, { ...me, botId: second.id }, 'spec')).profileId, analyst.id)
    assert.equal(await dispatched(first.id), writer.id)
    assert.equal(await dispatched(second.id), editor.id)
    assert.equal(await dispatched(first.id, editor.id), editor.id)
    assert.equal(await dispatched(second.id, 'default'), 'default')

    const disabled = await profiles.create(me, { name: 'Disabled', enabled: false })
    const retired = await profiles.create(me, { name: 'Retired' })
    await profiles.archive(me, retired.id, retired.version)
    const teammate = await profiles.create({ ...me, ownerId: member }, { name: 'Teammate' })
    const elsewhere = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }])
    const external = await profiles.create({ ...me, workspaceId: elsewhere.id }, { name: 'Elsewhere' })
    for (const profile of [planner, disabled, retired, teammate, external]) await detail(first.id, { defaultProfileId: profile.id }, 400)
    for (const profile of [writer, await create('analyst', { ...me, ownerId: member }), await create('analyst', { ...me, workspaceId: elsewhere.id })])
      await detail(first.id, { defaultPlannerId: profile.id, defaultProfileId: editor.id }, 400)
    await rejects(updateOwnedBot({ ...me, ownerId: member }, { botId: first.id, defaultProfileId: teammate.id }), 'botNotFound')
    await rejects(updateOwnedBot({ ...me, workspaceId: elsewhere.id }, { botId: first.id, defaultProfileId: external.id }), 'botNotFound')
    assert.deepEqual(await detail(first.id), [planner.id, writer.id])

    await setOwnedBotArchived(me, first.id, true)
    for (const patch of [{ defaultProfileId: editor.id }, { defaultProfileId: null }, { defaultProfileId: disabled.id },
      { defaultPlannerId: analyst.id }, { defaultPlannerId: null }]) await detail(first.id, patch, 404)
    await setOwnedBotArchived(me, first.id, false)
    assert.deepEqual(await detail(first.id, { defaultProfileId: null }), [planner.id, null])
    assert.equal(await dispatched(first.id), undefined)
    assert.equal(await dispatched(first.id, writer.id), writer.id)
    await profiles.update(me, planner.id, 1, { name: 'Inactive', enabled: false })
    await detail(second.id, { defaultPlannerId: planner.id }, 400)
    await profiles.archive(me, planner.id, 2)
    await detail(second.id, { defaultPlannerId: planner.id }, 400)
    assert.deepEqual(await detail(first.id), [planner.id, null])
    assert.deepEqual(await detail(first.id, { defaultPlannerId: null }), [null, null])
    assert.deepEqual(await detail(second.id), [analyst.id, editor.id])
  })

  await t.test('a profile assignment waiting on a concurrent Bot archive cannot change the restored Bot', async () => {
    const { archiveBotInScope } = await import('../lib/tenant-data/bot-ownership')
    const profile = await profiles.create(me, { name: 'Pending assignment' })
    const planner = await createWorkspaceWorker(profiles, me, { name: 'Plan', capabilityRole: 'analyst' })
    const bot = await createOwnedBot(me, { name: 'Concurrent archive', shape: 'cercle', environmentId: defaultEnv })
    const writer = await pool.connect()
    try {
      await writer.query('BEGIN')
      const { rows: [{ pid }] } = await writer.query('SELECT pg_backend_pid() AS pid')
      await archiveBotInScope(writer, me, bot.id, true)
      const change = rejects(updateOwnedBot(me, { botId: bot.id, defaultProfileId: profile.id, defaultPlannerId: planner.id }), 'botNotFound')
      await waitForBotWrite(pid)
      // Disabling or archiving either Worker must wait for the assignment to finish.
      for (const id of [profile.id, planner.id]) await assert.rejects(
        pool.query('SELECT id FROM factory_agent_profiles WHERE id=$1 FOR UPDATE NOWAIT', [id]), { code: '55P03' })
      await writer.query('COMMIT')
      await change
    } finally { await writer.query('ROLLBACK'); writer.release() }
    await archiveBotInScope(pool, me, bot.id, false)
    const restored = await row(bot.id)
    assert.deepEqual([restored.defaultPlannerId, restored.defaultProfileId], [null, null])
  })

  await t.test('effort sits beside the model choice and keeps it', async () => {
    const bot = await seedBot(pool, ws.id, owner, 'Effort')
    await pool.query(`insert into bot_model_choices("ownerId","workspaceId","botKey","creditsModel") values($1,$2,$3,'openai/gpt')`, [owner, ws.id, bot])
    await store.setBotModelEffort(me, bot, 'high')
    const [choice] = (await pool.query('select "creditsModel",effort from bot_model_choices where "botKey"=$1', [bot])).rows
    assert.deepEqual(choice, { creditsModel: 'openai/gpt', effort: 'high' })
    assert.equal((await store.readOwnedBotSettings(pool, me, bot))?.effort, 'high')
    await store.setBotModelEffort(me, bot, null)
    assert.equal((await store.readOwnedBotSettings(pool, me, bot))?.effort, null)
    await rejects(store.setBotModelEffort(me, bot, 'extreme'), 'validationGeneric')
    await rejects(store.setBotModelEffort({ ownerId: member, workspaceId: ws.id }, bot, 'low'), 'botNotFound')
    assert.equal(await store.readOwnedBotSettings(pool, { ownerId: member, workspaceId: ws.id }, bot), null)
  })

  await t.test('a mixed subscriber batch cannot partially replace existing followers', async () => {
    const denied = await seedUser(pool, 'denied')
    const team = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' },
      { userId: member, role: 'member' }, { userId: outsider, role: 'member' }, { userId: denied, role: 'member' }])
    const bot = await seedBot(pool, team.id, owner)
    const admin = { userId: owner, workspaceId: team.id }
    await pool.query(`INSERT INTO resource_access_grants("resourceKind","resourceId","subjectKind","subjectId",capabilities)
      SELECT 'bot',$1,'account',unnest($2::text[]),'{canDiscover}'`, [bot, [member, outsider]])
    const original = await access.setBotSubscribers(admin, bot, [member, owner, member, outsider])
    assert.deepEqual(original.subscribers, [member, outsider].sort())
    await rejects(access.setBotSubscribers(admin, bot, [member, denied]), 'botSubscriberNoAccess')
    assert.deepEqual(await access.botAccess(admin, bot), original)
  })

  await t.test('access, followers and the Coordinator', async () => {
    const bot = (await createOwnedBot(me, { environmentId: defaultEnv, name: 'Shared', color: 'encre', shape: 'cercle' })).id
    const memberActor = { userId: member, workspaceId: ws.id }
    await rejects(access.followBot(memberActor, bot, true), 'botNotFound')
    await rejects(access.setBotSubscribers(actor, bot, [member]), 'botSubscriberNoAccess')
    assert.equal((await access.setBotVisibility(actor, bot, 'shared')).visibility, 'shared')
    assert.deepEqual(await access.followBot(memberActor, bot, true), { subscribed: true })
    assert.deepEqual((await access.botAccess(memberActor, bot)).subscribers, [member])
    assert.deepEqual((await access.followedBots(memberActor)).map(item => item.id), [bot])
    await rejects(access.setBotSubscribers(actor, bot, [outsider]), 'workspaceAccessDenied')
    await rejects(access.setBotVisibility(memberActor, bot, 'private'), 'botNotFound')
    // Private again: followers who can no longer find it go.
    assert.deepEqual((await access.setBotVisibility(actor, bot, 'private')).subscribers, [])
    await rejects(createOwnedBot(me, { environmentId: defaultEnv, name: 'Early follower', color: 'encre', shape: 'cercle', subscribers: [member] }), 'botSubscriberNoAccess')
    const created = await createOwnedBot(me, { environmentId: defaultEnv, name: 'Born shared', color: 'encre', shape: 'cercle', visibility: 'shared', subscribers: [member] })
    assert.deepEqual(await access.botAccess(actor, created.id), { visibility: 'shared', ownerId: owner, subscribers: [member] })
    // The sidebar's row menu reads each Bot's access and Environment from the owner's list (Share ›, Move to ›).
    const { listOwnerBots } = await import('../lib/coordinator/coordinator-bot')
    const listed = await listOwnerBots(owner, ws.id)
    assert.equal(listed.find(item => item.id === created.id)?.visibility, 'shared')
    assert.equal(listed.find(item => item.id === bot)?.visibility, 'private')
    assert.equal(listed.find(item => item.id === created.id)?.environmentId, defaultEnv)
    assert.deepEqual((await access.followedBots(memberActor)).map(item => item.id), [created.id], 'the follower\'s sidebar lists it')
    const personal = { id: randomUUID() }
    await pool.query(`insert into mikka_workspaces (id,"userId",name,slug,kind) values ($1,$2,'Solo',$3,'personal')`, [personal.id, member, `ws-${personal.id.slice(0, 8)}`])
    await pool.query(`insert into mikka_workspace_members ("workspaceId","userId",name,email,role,status) values ($1,$2,$2,$3,'admin','active')`, [personal.id, member, `${member}@example.invalid`])
    await rejects(createOwnedBot({ ownerId: member, workspaceId: personal.id }, { name: 'Solo', environmentId: await environment(personal.id, 'Solo', []), color: 'encre', shape: 'cercle', visibility: 'shared' }), 'botShareUnavailable')
    // listOwnerBots above made the owner's Coordinator here.
    const coordinator = listed.find(item => item.coordinator)!.id
    assert.equal((await access.setBotVisibility(actor, coordinator, 'shared')).visibility, 'shared')
    assert.deepEqual(await access.followBot(memberActor, coordinator, true), { subscribed: true })
    await rejects(access.setBotVisibility(memberActor, coordinator, 'private'), 'botNotFound')
  })

  await t.test('transfer hands the Bot and its access policy to another member', async () => {
    const planner = await createWorkspaceWorker(profiles, me, { name: 'Scoped plan', capabilityRole: 'analyst' })
    const worker = await createWorkspaceWorker(profiles, me, { name: 'Scoped implementation' })
    const bot = (await createOwnedBot(me, { environmentId: defaultEnv, name: 'Handed', color: 'encre', shape: 'cercle', visibility: 'shared', subscribers: [member],
      defaultPlannerId: planner.id, defaultProfileId: worker.id })).id
    await rejects(access.transferBotOwnership(actor, bot, outsider), 'workspaceAccessDenied')
    assert.deepEqual(await access.transferBotOwnership(actor, bot, member), { id: bot, ownerId: member })
    const transferred = await row(bot)
    assert.deepEqual([transferred.ownerId, transferred.defaultPlannerId, transferred.defaultProfileId], [member, null, null])
    const policy = (await pool.query(`select "ownerId",visibility from resource_access_policies where kind='bot' and id=$1`, [bot])).rows[0]
    assert.deepEqual(policy, { ownerId: member, visibility: 'shared' })
    assert.deepEqual((await access.botAccess(actor, bot)).subscribers, [], 'the new owner no longer follows their own Bot')
    await rejects(access.transferBotOwnership(actor, bot, owner), 'validationGeneric')
    await rejects(updateOwnedBot(me, { botId: bot, alias: 'mine' }), 'botNotFound')
  })

  await t.test('a Slack thread started with bot=<alias> keeps its Bot, while the Bot is still the owner\'s', async () => {
    const threads = await import('../lib/slack/thread-bots')
    const bot = await seedBot(pool, ws.id, owner, 'Slack routed')
    const thread = { linkId: randomUUID(), channelId: 'C123', threadTs: '1700000000.000100' }
    assert.equal(await threads.slackThreadBot(pool, thread, owner, ws.id), null)
    await threads.rememberSlackThreadBot(pool, thread, owner, bot)
    assert.equal(await threads.slackThreadBot(pool, thread, owner, ws.id), bot)
    assert.equal(await threads.slackThreadBot(pool, { ...thread, threadTs: '1700000000.000200' }, owner, ws.id), null, 'another thread')
    assert.equal(await threads.slackThreadBot(pool, thread, owner, other.id), null, 'another workspace')
    assert.equal(await threads.slackThreadBot(pool, thread, member, ws.id), null, 'another person')
    const moved = await seedBot(pool, ws.id, owner, 'Slack moved')
    await threads.rememberSlackThreadBot(pool, thread, owner, moved)
    assert.equal(await threads.slackThreadBot(pool, thread, owner, ws.id), moved, 'a later alias moves the thread')
    await pool.query('update bots set "archivedAt"=now() where id=$1', [moved])
    assert.equal(await threads.slackThreadBot(pool, thread, owner, ws.id), null, 'an archived Bot no longer answers')
  })

  await t.test('the backfill binds a listing Environment or makes the Bot its own, never changing a shared one', async () => {
    const fresh = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }])
    const listed = await seedBot(pool, ws.id, owner, 'Legacy listed')
    const unlisted = await seedBot(pool, ws.id, owner, 'Legacy unlisted')
    const invalid = await seedBot(pool, ws.id, owner, 'Legacy invalid')
    const lonely = await seedBot(pool, fresh.id, owner, 'Legacy lonely')
    const chosen = await seedBot(pool, ws.id, owner, 'Legacy chosen')
    await pool.query(`update bots set repository=$2,"environmentId"=null where id=$1`, [listed, 'Acme/API'])
    await pool.query(`update bots set repository=$2,"environmentId"=null where id=$1`, [unlisted, 'acme/new-repo'])
    await pool.query(`update bots set repository=$2,"environmentId"=null where id=$1`, [invalid, 'not a repository'])
    await pool.query(`update bots set repository=$2,"environmentId"=null where id=$1`, [lonely, 'acme/solo'])
    await pool.query(`update bots set repository=$2,"environmentId"=$3 where id=$1`, [chosen, 'acme/other', apiEnv])
    const sharedBefore = (await pool.query(`select configuration,revision,"updatedBy" from workspace_environments where id=$1`, [defaultEnv])).rows[0]
    const first = await backfillBotEnvironments(pool, pool, { batch: 2 })
    assert.ok(first.bound >= 3 && first.created >= 2 && first.skipped >= 1, JSON.stringify(first))
    assert.equal((await row(listed)).environmentId, apiEnv, 'the Environment that already lists it')
    const own = (await row(unlisted)).environmentId
    assert.ok(own && own !== defaultEnv && own !== apiEnv, 'an unlisted repository gets an Environment of its own')
    assert.deepEqual((await pool.query(`select name,configuration->'repositoryKeys' as keys,"createdBy" from workspace_environments where id=$1`, [own])).rows[0],
      { name: 'Legacy unlisted', keys: ['v2/github.com/acme/new-repo'], createdBy: MIGRATION_ACTOR })
    assert.deepEqual((await pool.query(`select "actorId",kind,detail->>'botId' as bot from workspace_resource_events where "resourceId"=$1`, [own])).rows,
      [{ actorId: MIGRATION_ACTOR, kind: 'environment.saved', bot: unlisted }], 'it leaves the same resource event saveEnvironment does')
    assert.equal((await pool.query(`select count(*)::int as n from workspace_environment_setup_versions where "environmentId"=$1`, [own])).rows[0].n, 1)
    assert.deepEqual((await pool.query(`select configuration,revision,"updatedBy" from workspace_environments where id=$1`, [defaultEnv])).rows[0], sharedBefore, 'the shared default is untouched')
    assert.equal((await row(invalid)).environmentId, null, 'a value that is no repository stays for a person to fix')
    const made = (await row(lonely)).environmentId
    assert.deepEqual((await pool.query(`select name,configuration->'repositoryKeys' as keys from workspace_environments where id=$1`, [made])).rows[0], { name: 'Legacy lonely', keys: ['v2/github.com/acme/solo'] })
    assert.equal((await row(chosen)).environmentId, apiEnv, 'a Bot that already has an Environment keeps it')
    assert.equal((await row(listed)).repository, 'Acme/API', 'the retired column stays for rollback')
    const again = await backfillBotEnvironments(pool, pool)
    assert.equal(again.bound + again.created, 0, 'a second deploy changes nothing')
    assert.equal((await pool.query(`select count(*)::int as n from workspace_environments where "workspaceId"=$1`, [fresh.id])).rows[0].n, 1)
  })

  await t.test('first, renamed and later Bots keep one Environment; concurrent legacy binds cannot overwrite it', async () => {
    // Creating a standard Bot with explicit environmentId: null fails closed.
    await rejects(createOwnedBot(me, { name: 'NullEnvBot', color: 'encre', shape: 'cercle', environmentId: null }), 'botEnvironmentUnavailable')

    // Once bound to defaultEnv, a standard Bot cannot switch to apiEnv or detach to null,
    // while idempotent re-save of defaultEnv succeeds.
    const bound = await createOwnedBot(me, { name: 'RigidBot', color: 'encre', shape: 'cercle', environmentId: defaultEnv })
    await rejects(updateOwnedBot(me, { botId: bound.id, environmentId: apiEnv }), 'botEnvironmentUnavailable')
    await rejects(updateOwnedBot(me, { botId: bound.id, environmentId: null }), 'botEnvironmentUnavailable')
    await updateOwnedBot(me, { botId: bound.id, environmentId: defaultEnv })
    assert.equal((await row(bound.id)).environmentId, defaultEnv)

    const { coordinatorBot } = await import('../lib/coordinator/coordinator-bot')
    const first = (await coordinatorBot(owner, ws.id)).botId
    const firstEnv = (await row(first)).environmentId
    assert.ok(firstEnv)
    await updateOwnedBot(me, { botId: first, name: 'Renamed first Bot', environmentId: firstEnv })
    await rejects(updateOwnedBot(me, { botId: first, environmentId: firstEnv === defaultEnv ? apiEnv : defaultEnv }), 'botEnvironmentUnavailable')
    await rejects(updateOwnedBot(me, { botId: first, environmentId: null }), 'botEnvironmentUnavailable')
    assert.equal((await row(first)).environmentId, firstEnv)

    const legacy = await seedBot(pool, ws.id, owner, 'First binding')
    const attempts = await Promise.allSettled([defaultEnv, apiEnv].map(environmentId => updateOwnedBot(me, { botId: legacy, environmentId })))
    assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1)
    const rejected = attempts.find(result => result.status === 'rejected')
    assert.ok(rejected?.reason instanceof ActionFailureError && rejected.reason.code === 'botEnvironmentUnavailable')
    assert.equal((await row(legacy)).environmentId, attempts[0].status === 'fulfilled' ? defaultEnv : apiEnv)
  })
  await t.test('a Bot deleted during its first bind is not an Environment conflict', async () => {
    const id = await seedBot(pool, ws.id, owner, 'Deleted during binding')
    const writer = await pool.connect()
    try {
      await writer.query('BEGIN')
      const {rows: [{pid}]} = await writer.query('SELECT pg_backend_pid() AS pid')
      await writer.query('DELETE FROM bots WHERE id=$1', [id])
      const change = rejects(updateOwnedBot(me, {botId: id, environmentId: apiEnv}), 'botNotFound')
      await waitForBotWrite(pid)
      await writer.query('COMMIT')
      await change
    } finally { await writer.query('ROLLBACK'); writer.release() }
  })

  await t.test('RPC createBot honors Idempotency-Key replay and rejects changed environmentId or name', async () => {
    const { createBot } = await import('../app/actions/bots')
    const { deriveScopedBotRequestUuid } = await import('../lib/bot-idempotency')
    const { inRequest, threadActionSession } = await import('./support/thread-action-request')
    const rpcOwner = await seedUser(pool, 'rpc-owner')
    await pool.query(
      'insert into mikka_workspace_members ("workspaceId","userId",name,email,role,status) values ($1,$2,$3,$4,\'member\',\'active\')',
      [ws.id, rpcOwner, 'rpc-owner', `${rpcOwner}@example.invalid`],
    )
    const ownerSession = await threadActionSession(rpcOwner, ws.id)
    const key = `bot-rpc-idem-${randomUUID()}`
    const runWithKey = (idempotencyKey: string, input: Parameters<typeof createBot>[0]) =>
      inRequest(
        new Request(ownerSession.headers.origin, { headers: { ...ownerSession.headers, 'Idempotency-Key': idempotencyKey } }),
        () => createBot(input, ws.id),
      )

    await rejects(runWithKey('   ', { name: 'Blank key', shape: 'cercle', environmentId: defaultEnv }), 'validationGeneric')
    const created = await runWithKey(key, { name: 'Idempotent RPC Bot', color: 'encre', shape: 'cercle', environmentId: defaultEnv })
    assert.equal(created.id, deriveScopedBotRequestUuid(rpcOwner, ws.id, key))
    assert.equal((await row(created.id)).environmentId, defaultEnv)

    const replayed = await runWithKey(key, { name: 'Idempotent RPC Bot', color: 'encre', shape: 'cercle', environmentId: defaultEnv })
    assert.deepEqual(replayed, created)
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM bots WHERE "workspaceId"=$1 AND name=$2', [ws.id, 'Idempotent RPC Bot'])).rows[0].n, 1)

    await rejects(runWithKey(key, { name: 'Idempotent RPC Bot', color: 'encre', shape: 'cercle', environmentId: apiEnv }), 'submissionConflict')
    await rejects(runWithKey(key, { name: 'Changed RPC Bot', color: 'encre', shape: 'cercle', environmentId: defaultEnv }), 'submissionConflict')
    assert.equal((await row(created.id)).environmentId, defaultEnv)

    // Same Idempotency-Key in another workspace derives a distinct scoped UUID.
    const outsiderSession = await threadActionSession(outsider, other.id)
    const otherCreated = await inRequest(
      new Request(outsiderSession.headers.origin, { headers: { ...outsiderSession.headers, 'Idempotency-Key': key } }),
      () => createBot({ name: 'Idempotent RPC Bot', color: 'encre', shape: 'cercle', environmentId: foreignEnv }, other.id),
    )
    assert.notEqual(otherCreated.id, created.id)
    assert.equal((await row(otherCreated.id)).environmentId, foreignEnv)
  })

})

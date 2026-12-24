// Deleting a workspace, alone or with the account of the last person in it,
// kills the sandboxes of its Bot computers and thread machines before their
// rows go. Most matrix rows replace E2B at threadMachineProvider.kill (the owner-key seam);
// the orphan inventory regression uses the pinned SDK against the loopback HTTP fake.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { Pool } from 'pg'
import { Sandbox } from 'e2b'
import { startExternalServices } from '../../tests/fakes/external-services.mjs'
import { LOCAL_E2B_KEY } from '../../tests/fakes/e2b.mjs'
import { dbUrl, seedAgent, seedRun, seedUser, seedWorkspace } from '../../tests/support/workspace-admin-db'

test('workspace and account deletion kill their machines\' sandboxes and retry a failed kill', { skip: !dbUrl }, async t => {
  const database = new Pool({ connectionString: dbUrl, max: 5 })
  const machines = await import('./thread-machines')
  const general = await import('../workspace-admin/general')
  const jobs = await import('../account/deletion-jobs')
  const { pool: appPool } = await import('../db')
  const { workspacePool } = await import('../workspace-db')
  const realKill = machines.threadMachineProvider.kill
  t.after(async () => { machines.threadMachineProvider.kill = realKill; await Promise.all([database.end(), appPool.end(), workspacePool.end()]) })

  const kills: Array<{ ownerId: string; sandboxId: string; rowPresent: boolean }> = []
  let failing = new Set<string>()
  const gone = new Set<string>()
  machines.threadMachineProvider.kill = async (sandboxId: string, ownerId: string, use: { teardown?: boolean } = {}) => {
    // A deleted workspace's sandbox goes on the key that created it, a personal key on Cloud included (e2bTeardownAccount).
    assert.equal(use.teardown, true, 'deletion kills use the teardown key')
    const rows = await database.query('SELECT 1 FROM cloud_machines WHERE "sandboxId"=$1 UNION ALL SELECT 1 FROM thread_machines WHERE "sandboxId"=$1', [sandboxId])
    kills.push({ ownerId, sandboxId, rowPresent: Boolean(rows.rowCount) })
    if (failing.has(sandboxId)) throw new Error('fixture provider unavailable')
    if (gone.has(sandboxId)) throw Object.assign(new Error('fixture sandbox not found'), { status: 404 })
  }
  const device = async (ownerId: string, workspaceId: string) => {
    const id = randomUUID()
    await database.query('INSERT INTO devices(id,"ownerId",name,kind) VALUES($1,$2,\'Cloud\',\'cloud\')', [id, ownerId])
    await database.query('INSERT INTO device_tokens(id,"userId",name,"tokenHash","boundDeviceId","boundWorkspaceId","expiresAt") VALUES($1,$2,\'fixture\',$3,$4,$5,now()+interval \'1 day\')', [randomUUID(), ownerId, randomUUID(), id, workspaceId])
    return id
  }
  /** A Bot computer with a running run on it, and a thread machine with its own run. */
  const seedMachines = async (ownerId: string, workspaceId: string) => {
    const agent = await seedAgent(database, ownerId)
    const computerDevice = await device(ownerId, workspaceId), computer = `fixture-computer-${randomUUID()}`
    await database.query('INSERT INTO cloud_machines("workspaceId","ownerId","deviceId","sandboxId","operationId",state,"runtimeReady") VALUES($1,$2,$3,$4,$5,\'running\',true)', [workspaceId, ownerId, computerDevice, computer, randomUUID()])
    const botRun = await seedRun(database, { userId: ownerId, agentId: agent, workspaceId, status: 'running' })
    await database.query('UPDATE agent_runs SET "deviceId"=$2 WHERE id=$1', [botRun, computerDevice])
    const threadDevice = await device(ownerId, workspaceId), thread = `fixture-thread-${randomUUID()}`
    const threadRun = await seedRun(database, { userId: ownerId, agentId: agent, workspaceId, status: 'running' })
    await database.query('INSERT INTO thread_machines("runId","workspaceId","ownerId","sandboxId","snapshotId","operationId",state,"deviceId") VALUES($1,$2,$3,$4,\'snapshot-fixture\',$5,\'running\',$6)', [threadRun, workspaceId, ownerId, thread, randomUUID(), threadDevice])
    return { computer, thread, devices: [computerDevice, threadDevice], runs: [botRun, threadRun] }
  }
  const fenced = async (seeded: Awaited<ReturnType<typeof seedMachines>>) => {
    const tokens = (await database.query('SELECT "revokedAt" FROM device_tokens WHERE "boundDeviceId"=ANY($1::uuid[])', [seeded.devices])).rows
    const devices = (await database.query('SELECT "removedAt" FROM devices WHERE id=ANY($1::uuid[])', [seeded.devices])).rows
    const runs = (await database.query('SELECT status FROM agent_runs WHERE id=ANY($1::uuid[])', [seeded.runs])).rows
    return tokens.every(row => row.revokedAt) && devices.every(row => row.removedAt) && runs.every(row => row.status === 'stopped')
  }
  const retries = async (sandboxIds: string[]) => (await database.query<{ sandboxId: string }>('SELECT "sandboxId" FROM sandbox_kill_retries WHERE "sandboxId"=ANY($1::text[]) ORDER BY 1', [sandboxIds])).rows.map(row => row.sandboxId)

  await t.test('删除工作区 kills every member\'s Bot computer and thread machine first; a failed kill is retried by the cron sweep', async () => {
    kills.length = 0
    const admin = await seedUser(database, 'teardown-admin'), member = await seedUser(database, 'teardown-member')
    const name = `Doomed ${randomUUID().slice(0, 6)}`
    const ws = await seedWorkspace(database, admin, [{ userId: admin, role: 'admin' }, { userId: member, role: 'member' }], name)
    const other = await seedWorkspace(database, admin, [{ userId: admin, role: 'admin' }, { userId: member, role: 'member' }])
    const own = await seedMachines(admin, ws.id), theirs = await seedMachines(member, ws.id), kept = await seedMachines(member, other.id)
    failing = new Set([theirs.thread])

    await general.deleteWorkspaceData(admin, ws.id, name)

    assert.deepEqual(kills.map(row => row.sandboxId).sort(), [own.computer, own.thread, theirs.computer, theirs.thread].sort(), 'only the deleted workspace\'s sandboxes are killed')
    assert.ok(kills.every(row => row.rowPresent), 'each kill happens while its machine row still exists')
    assert.deepEqual(Object.fromEntries(kills.map(row => [row.sandboxId, row.ownerId])), { [own.computer]: admin, [own.thread]: admin, [theirs.computer]: member, [theirs.thread]: member }, 'each sandbox is killed on its owner\'s key')
    assert.equal((await database.query('SELECT count(*)::int n FROM mikka_workspaces WHERE id=$1', [ws.id])).rows[0].n, 0, 'a failed kill does not stop the deletion')
    assert.equal((await database.query('SELECT count(*)::int n FROM cloud_machines WHERE "workspaceId"=$1', [ws.id])).rows[0].n, 0)
    assert.equal((await database.query('SELECT count(*)::int n FROM thread_machines WHERE "workspaceId"=$1', [ws.id])).rows[0].n, 0)
    assert.ok(await fenced(own) && await fenced(theirs), 'runs stop, worker credentials are revoked and devices removed')
    assert.equal(await fenced(kept), false, 'the other workspace keeps its machines running')
    assert.equal((await database.query('SELECT count(*)::int n FROM device_tokens WHERE "boundDeviceId"=ANY($1::uuid[]) AND "revokedAt" IS NULL', [kept.devices])).rows[0].n, 2)
    assert.deepEqual(await retries([own.computer, own.thread, theirs.computer, theirs.thread]), [theirs.thread], 'only the failed kill waits for a retry')
    const [waiting] = (await database.query('SELECT *,"nextAttemptAt">now() later FROM sandbox_kill_retries WHERE "sandboxId"=$1', [theirs.thread])).rows
    assert.deepEqual(Object.keys(waiting).filter(key => key !== 'later').sort(), ['attempts', 'createdAt', 'lastAttemptAt', 'lastError', 'nextAttemptAt', 'ownerId', 'sandboxId'], 'the retry row holds no key or credential')
    assert.equal(waiting.lastError, 'Error', 'the reason is kept as an error name and code, never provider text')
    assert.equal(waiting.attempts, 1)
    assert.equal(waiting.later, true, 'the next try waits')

    const { retrySandboxKills } = await import('./workspace-teardown')
    kills.length = 0
    assert.deepEqual(await retrySandboxKills(database), { killed: 0, pending: 0 }, 'the cron sweep leaves it until its wait is over')
    assert.equal(kills.length, 0)
    assert.deepEqual(await retrySandboxKills(database, { ownerId: member }), { killed: 0, pending: 1 }, 'still failing: the row stays')
    const [twice] = (await database.query('SELECT attempts,"nextAttemptAt"-"lastAttemptAt" wait FROM sandbox_kill_retries WHERE "sandboxId"=$1', [theirs.thread])).rows
    assert.equal(twice.attempts, 2)
    assert.equal(twice.wait.minutes, 2, 'each failure doubles the wait')
    await database.query('UPDATE sandbox_kill_retries SET "nextAttemptAt"=now()-interval \'1 second\' WHERE "sandboxId"=$1', [theirs.thread])
    kills.length = 0
    assert.deepEqual(await retrySandboxKills(database), { killed: 0, pending: 1 }, 'a due retry is tried by the cron sweep')
    assert.deepEqual(kills.map(row => row.sandboxId), [theirs.thread])
    kills.length = 0
    failing = new Set()
    assert.deepEqual(await retrySandboxKills(database, { ownerId: member }), { killed: 1, pending: 0 })
    assert.deepEqual(kills.map(row => [row.ownerId, row.sandboxId]), [[member, theirs.thread]])
    assert.deepEqual(await retries([theirs.thread]), [])
    // A sandbox E2B no longer has counts as killed.
    const missing = `fixture-gone-${randomUUID()}`
    gone.add(missing)
    await database.query('INSERT INTO sandbox_kill_retries("sandboxId","ownerId") VALUES($1,$2)', [missing, member])
    assert.deepEqual(await retrySandboxKills(database, { ownerId: member }), { killed: 1, pending: 0 })
    assert.deepEqual(await retries([missing]), [])
  })

  await t.test('account deletion kills the machines left in its solo workspaces, never a shared workspace\'s, and retries a failed kill', async () => {
    kills.length = 0
    const subject = await seedUser(database, 'teardown-subject'), former = await seedUser(database, 'teardown-former'), peer = await seedUser(database, 'teardown-peer')
    // A member removed earlier left their Bot computer and thread machine behind (removeMember keeps them).
    const solo = await seedWorkspace(database, subject, [{ userId: subject, role: 'admin' }])
    const shared = await seedWorkspace(database, peer, [{ userId: peer, role: 'admin' }, { userId: subject, role: 'member' }])
    const left = await seedMachines(former, solo.id), peers = await seedMachines(peer, shared.id)
    // A kill an earlier workspace deletion could not finish, on the subject's own key.
    const ownPending = `fixture-own-pending-${randomUUID()}`
    await database.query('INSERT INTO sandbox_kill_retries("sandboxId","ownerId") VALUES($1,$2)', [ownPending, subject])
    failing = new Set([left.computer, ownPending])
    const ended: string[] = []
    const { cleanupAccountRuntimes } = await import('../account/runtime-cleanup')
    const options = {
      mainPool: database, workspacePool: database,
      // The person's own machines are cleaned by the existing owner-scoped step; its provider calls are fixtures here.
      externalCleanup: (owner: string, target: Pool) => cleanupAccountRuntimes(owner, target, async (_db, _actor, runId) => { ended.push(runId) }, async () => []),
    }
    const requested = await jobs.requestAccountDeletion(subject, `${subject}@example.invalid`, randomUUID(), options)
    assert.ok(requested.ok)
    if (!requested.ok) return

    const blocked = await jobs.resumeAccountDeletion(requested.id, options)
    assert.equal(blocked.stage, 'external_pending', 'a kill only the subject\'s key can do holds the deletion while that key exists')
    assert.deepEqual(blocked.blockedReasons, ['cloud_sandbox_kill_pending'])
    assert.deepEqual(kills.map(row => row.sandboxId), [ownPending])
    failing = new Set([left.computer])
    kills.length = 0

    const done = await jobs.resumeAccountDeletion(requested.id, options)
    assert.equal(done.stage, 'completed', 'a failed kill in a solo workspace does not stop the deletion')
    assert.deepEqual(kills.map(row => row.sandboxId).sort(), [ownPending, left.computer, left.thread].sort(), 'the shared workspace\'s machines are not killed')
    assert.ok(kills.filter(row => row.sandboxId !== ownPending).every(row => row.rowPresent && row.ownerId === former))
    assert.ok(await fenced(left))
    assert.equal(await fenced(peers), false)
    assert.equal((await database.query('SELECT count(*)::int n FROM cloud_machines WHERE "workspaceId"=$1', [solo.id])).rows[0].n, 0)
    assert.equal((await database.query('SELECT count(*)::int n FROM cloud_machines WHERE "workspaceId"=$1', [shared.id])).rows[0].n, 1)
    assert.deepEqual(await retries([left.computer, left.thread, ownPending]), [left.computer])

    const { retrySandboxKills } = await import('./workspace-teardown')
    failing = new Set()
    assert.deepEqual(await retrySandboxKills(database, { ownerId: former }), { killed: 1, pending: 0 })
    assert.deepEqual(await retries([left.computer]), [])
  })

  await t.test('the orphan report lists sandboxes the instance account keeps that no machine knows, and stuck kills, and kills nothing', async () => {
    kills.length = 0
    const { reportOrphanSandboxes, STUCK_KILL_ATTEMPTS } = await import('./orphan-sandboxes')
    const owner = await seedUser(database, 'orphan-owner')
    const ws = await seedWorkspace(database, owner, [{ userId: owner, role: 'admin' }])
    const live = await seedMachines(owner, ws.id)
    const now = Date.now(), old = new Date(now - 2 * 3600_000).toISOString(), young = new Date(now - 60_000).toISOString()
    const orphan = `fixture-orphan-${randomUUID()}`, stuck = `fixture-stuck-${randomUUID()}`
    await database.query('INSERT INTO sandbox_kill_retries("sandboxId","ownerId",attempts) VALUES($1,$2,$3)', [stuck, owner, STUCK_KILL_ATTEMPTS])
    const pages = [
      { items: [
        { sandboxID: live.thread, state: 'paused', startedAt: old, metadata: { application: 'mikka-thread' } },
        { sandboxID: orphan, state: 'paused', startedAt: old, metadata: { application: 'mikka-thread' } },
      ], next: 'page-2' },
      { items: [
        { sandboxID: live.computer, state: 'running', startedAt: old, metadata: { application: 'mikka' } },
        { sandboxID: `fixture-new-${randomUUID()}`, state: 'running', startedAt: young, metadata: { application: 'mikka' } },
        { sandboxID: `fixture-other-${randomUUID()}`, state: 'running', startedAt: old, metadata: { application: 'someone-else' } },
      ], next: null },
    ]
    const asked: Array<string | undefined> = []
    const list = async (apiKey: string, nextToken?: string) => { assert.equal(apiKey, 'fixture-instance-key'); asked.push(nextToken); return pages[asked.length - 1] }
    assert.equal(await reportOrphanSandboxes(database, { env: { MIKKA_EDITION: 'community', E2B_API_KEY: 'fixture-instance-key' }, list, now }), null, 'only Cloud has an instance account to list')
    const report = await reportOrphanSandboxes(database, { env: { MIKKA_EDITION: 'cloud', E2B_API_KEY: 'fixture-instance-key' }, list, now })
    assert.deepEqual(asked, [undefined, 'page-2'], 'every page is read')
    assert.deepEqual(report?.orphans, [orphan], 'known machines, sandboxes too new to be recorded and other applications are not orphans')
    assert.deepEqual(report?.retired, [], 'an inventory-only thread sandbox has no ownership proof to kill on')
    assert.ok(report?.stuck.includes(stuck))
    assert.equal(kills.length, 0, 'an orphan without a verified superseded operation remains report-only')
    assert.deepEqual(await retries([stuck]), [stuck])
    await database.query('DELETE FROM sandbox_kill_retries WHERE "sandboxId"=$1', [stuck])
  })

  await t.test('the orphan report kills a thread sandbox whose operation was superseded', async () => {
    kills.length = 0
    const { reportOrphanSandboxes } = await import('./orphan-sandboxes')
    const owner = await seedUser(database, 'orphan-thread-owner')
    const ws = await seedWorkspace(database, owner, [{ userId: owner, role: 'admin' }])
    const live = await seedMachines(owner, ws.id)
    const runId = live.runs[1]
    const currentOperation = (await database.query<{ operationId: string }>('SELECT "operationId" FROM thread_machines WHERE "runId"=$1', [runId])).rows[0].operationId
    const supersededOperation = randomUUID(), orphan = `fixture-rotated-${randomUUID()}`, adopting = `fixture-adopting-${randomUUID()}`
    assert.notEqual(supersededOperation, currentOperation)
    await database.query('INSERT INTO e2b_resource_accounts(kind,id,"ownerId",scope) VALUES ($1,$2,$3,$4)', ['operation', supersededOperation, owner, 'team:fixture-team'])
    await database.query('UPDATE thread_machines SET "sandboxId"=NULL WHERE "runId"=$1', [runId])
    const old = new Date(Date.now() - 2 * 3600_000).toISOString()
    const list = async () => ({ items: [
      { sandboxID: orphan, state: 'paused', startedAt: old, metadata: { application: 'mikka-thread', workspaceId: ws.id, runId, operationId: supersededOperation } },
      { sandboxID: adopting, state: 'paused', startedAt: old, metadata: { application: 'mikka-thread', workspaceId: ws.id, runId, operationId: currentOperation } },
    ], next: null })
    const saved = { edition: process.env.MIKKA_EDITION, key: process.env.E2B_API_KEY, team: process.env.E2B_TEAM_ID }
    process.env.MIKKA_EDITION = 'cloud'; process.env.E2B_API_KEY = 'fixture-instance-key'; process.env.E2B_TEAM_ID = 'fixture-team'
    let report: Awaited<ReturnType<typeof reportOrphanSandboxes>>
    try {
      report = await reportOrphanSandboxes(database, { env: { MIKKA_EDITION: 'cloud', E2B_API_KEY: 'fixture-instance-key' }, list, now: Date.now() })
    } finally {
      for (const [name, value] of [['MIKKA_EDITION',saved.edition],['E2B_API_KEY',saved.key],['E2B_TEAM_ID',saved.team]] as const) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value
      }
    }
    assert.deepEqual(report?.retired, [orphan], 'the current empty operation is left for lifecycle adoption')
    assert.deepEqual(kills.map(row => [row.ownerId, row.sandboxId]), [[owner, orphan]])
    assert.equal((await database.query('SELECT 1 FROM sandbox_kill_retries WHERE "sandboxId"=$1', [orphan])).rowCount, 0, 'an acknowledged kill leaves no retry')
    assert.equal((await database.query('SELECT 1 FROM e2b_resource_accounts WHERE kind=$1 AND id=$2 AND "ownerId"=$3 AND scope=$4', ['sandbox', orphan, owner, 'team:fixture-team'])).rowCount, 1,
      'the cleanup records the verified account before any later retry')
  })

  await t.test('the orphan report kills a verified in-flight create after its workspace rows are gone', async () => {
    kills.length = 0
    const { reportOrphanSandboxes } = await import('./orphan-sandboxes')
    const owner = await seedUser(database, 'orphan-deleted-workspace-owner')
    const name = `Doomed ${randomUUID().slice(0, 6)}`
    const ws = await seedWorkspace(database, owner, [{ userId: owner, role: 'admin' }], name)
    const live = await seedMachines(owner, ws.id)
    const runId = live.runs[1]
    const operationId = (await database.query<{ operationId: string }>('SELECT "operationId" FROM thread_machines WHERE "runId"=$1', [runId])).rows[0].operationId
    await database.query('INSERT INTO e2b_resource_accounts(kind,id,"ownerId",scope) VALUES ($1,$2,$3,$4)', ['operation', operationId, owner, 'team:fixture-team'])
    await database.query('UPDATE thread_machines SET "sandboxId"=NULL WHERE "runId"=$1', [runId])

    await general.deleteWorkspaceData(owner, ws.id, name)
    assert.equal((await database.query('SELECT 1 FROM agent_runs WHERE id=$1', [runId])).rowCount, 0, 'the deletion removes the run custody row')
    assert.equal((await database.query('SELECT 1 FROM thread_machines WHERE "runId"=$1', [runId])).rowCount, 0, 'the deletion removes the machine custody row')
    assert.equal((await database.query('SELECT 1 FROM e2b_resource_accounts WHERE kind=$1 AND id=$2', ['operation', operationId])).rowCount, 1, 'the owner-keyed operation receipt survives')

    kills.length = 0
    const lost = `fixture-lost-create-${randomUUID()}`
    const old = new Date(Date.now() - 2 * 3600_000).toISOString()
    const list = async () => ({ items: [
      { sandboxID: lost, state: 'running', startedAt: old, metadata: { application: 'mikka-thread', workspaceId: ws.id, runId, operationId } },
    ], next: null })
    const saved = { edition: process.env.MIKKA_EDITION, key: process.env.E2B_API_KEY, team: process.env.E2B_TEAM_ID }
    process.env.MIKKA_EDITION = 'cloud'; process.env.E2B_API_KEY = 'fixture-instance-key'; process.env.E2B_TEAM_ID = 'fixture-team'
    let report: Awaited<ReturnType<typeof reportOrphanSandboxes>>
    try {
      report = await reportOrphanSandboxes(database, { env: { MIKKA_EDITION: 'cloud', E2B_API_KEY: 'fixture-instance-key' }, list, now: Date.now() })
    } finally {
      for (const [name, value] of [['MIKKA_EDITION',saved.edition],['E2B_API_KEY',saved.key],['E2B_TEAM_ID',saved.team]] as const) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value
      }
    }
    assert.deepEqual(report?.retired, [lost], 'the surviving operation receipt is enough to custody a workspace-deleted create')
    assert.deepEqual(kills.map(row => [row.ownerId, row.sandboxId]), [[owner, lost]])
    assert.equal((await database.query('SELECT 1 FROM sandbox_kill_retries WHERE "sandboxId"=$1', [lost])).rowCount, 0, 'an acknowledged kill leaves no retry')
    assert.equal((await database.query('SELECT 1 FROM e2b_resource_accounts WHERE kind=$1 AND id=$2 AND "ownerId"=$3 AND scope=$4', ['sandbox', lost, owner, 'team:fixture-team'])).rowCount, 1)
  })

  await t.test('the production orphan scan uses the pinned SDK inventory and HTTP teardown kill', async () => {
    const { reportOrphanSandboxes } = await import('./orphan-sandboxes')
    const owner = await seedUser(database, 'orphan-http-owner')
    const name = `Doomed ${randomUUID().slice(0, 6)}`
    const ws = await seedWorkspace(database, owner, [{ userId: owner, role: 'admin' }], name)
    const live = await seedMachines(owner, ws.id)
    const runId = live.runs[1]
    const operationId = (await database.query<{ operationId: string }>('SELECT "operationId" FROM thread_machines WHERE "runId"=$1', [runId])).rows[0].operationId
    await database.query('INSERT INTO e2b_resource_accounts(kind,id,"ownerId",scope) VALUES ($1,$2,$3,$4)', ['operation', operationId, owner, 'team:fixture-team'])
    await database.query('UPDATE thread_machines SET "sandboxId"=NULL WHERE "runId"=$1', [runId])

    const services = await startExternalServices()
    const names = ['MIKKA_EDITION','E2B_API_KEY','E2B_API_URL','E2B_SANDBOX_URL','E2B_HTTP_VERSION','E2B_TEAM_ID','HTTPS_PROXY','https_proxy'] as const
    const saved = Object.fromEntries(names.map(key => [key, process.env[key]]))
    Object.assign(process.env, {
      MIKKA_EDITION: 'cloud', E2B_API_KEY: LOCAL_E2B_KEY, E2B_API_URL: services.e2bOptions.apiUrl,
      E2B_SANDBOX_URL: services.e2bOptions.sandboxUrl, E2B_HTTP_VERSION: '1.1', E2B_TEAM_ID: 'fixture-team', HTTPS_PROXY: '', https_proxy: '',
    })
    try {
      const created = await Sandbox.create('desktop', {
        ...services.e2bOptions,
        timeoutMs: 3_600_000,
        metadata: { application: 'mikka-thread', workspaceId: ws.id, runId, operationId },
      })
      await general.deleteWorkspaceData(owner, ws.id, name)
      assert.equal((await database.query('SELECT 1 FROM agent_runs WHERE id=$1', [runId])).rowCount, 0)
      assert.equal((await database.query('SELECT 1 FROM thread_machines WHERE "runId"=$1', [runId])).rowCount, 0)

      const mockedKill = machines.threadMachineProvider.kill
      machines.threadMachineProvider.kill = realKill
      let report: Awaited<ReturnType<typeof reportOrphanSandboxes>>
      try {
        report = await reportOrphanSandboxes(database, { now: Date.now() + 31 * 60_000 })
      } finally {
        machines.threadMachineProvider.kill = mockedKill
      }
      assert.deepEqual(report?.retired, [created.sandboxId])
      assert.equal(services.e2b.sandboxes.get(created.sandboxId)?.state, 'killed', 'the real SDK DELETE reached the HTTP provider boundary')
      assert.equal((await database.query('SELECT 1 FROM sandbox_kill_retries WHERE "sandboxId"=$1', [created.sandboxId])).rowCount, 0)
      assert.ok(services.e2b.requests.some(request => request.method === 'GET' && request.path === '/e2b/api/v2/sandboxes' && request.query.limit === '100'),
        'inventory used the real SDK control-plane serialization')
      assert.ok(services.e2b.requests.some(request => request.method === 'DELETE' && request.path === `/e2b/api/sandboxes/${created.sandboxId}`),
        'teardown used the real SDK kill serialization')
    } finally {
      for (const key of names) {
        const value = saved[key]
        if (value === undefined) delete process.env[key]; else process.env[key] = value
      }
      await services.close()
    }
  })

  await t.test('the orphan scan completes pagination and non-actionable rows do not consume its cleanup budget', async () => {
    kills.length = 0
    const { reportOrphanSandboxes } = await import('./orphan-sandboxes')
    const owner = await seedUser(database, 'orphan-pagination-owner')
    const ws = await seedWorkspace(database, owner, [{ userId: owner, role: 'admin' }])
    const live = await seedMachines(owner, ws.id)
    const runId = live.runs[1]
    const supersededOperation = randomUUID(), orphan = `fixture-page-21-${randomUUID()}`
    await database.query('INSERT INTO e2b_resource_accounts(kind,id,"ownerId",scope) VALUES ($1,$2,$3,$4)', ['operation', supersededOperation, owner, 'team:fixture-team'])
    const now = Date.now(), old = new Date(now - 2 * 3600_000).toISOString()
    const malformed = Array.from({ length: 50 }, (_, index) => ({
      sandboxID: `fixture-malformed-${index}-${randomUUID()}`, state: 'running', startedAt: old,
      metadata: { application: 'mikka-thread', workspaceId: ws.id, runId, operationId: 'not-a-uuid' },
    }))
    const pages = [
      { items: malformed, next: 'page-02' },
      ...Array.from({ length: 19 }, (_, index) => ({
        items: [{ sandboxID: `fixture-unrelated-${index}-${randomUUID()}`, state: 'running', startedAt: old, metadata: { application: 'someone-else' } }],
        next: `page-${String(index + 3).padStart(2, '0')}`,
      })),
      { items: [
        { sandboxID: orphan, state: 'running', startedAt: old, metadata: { application: 'mikka-thread', workspaceId: ws.id, runId, operationId: supersededOperation } },
      ], next: null },
    ]
    const asked: Array<string | undefined> = []
    const list = async (_apiKey: string, nextToken?: string) => { asked.push(nextToken); return pages[asked.length - 1] }
    const saved = { edition: process.env.MIKKA_EDITION, key: process.env.E2B_API_KEY, team: process.env.E2B_TEAM_ID }
    process.env.MIKKA_EDITION = 'cloud'; process.env.E2B_API_KEY = 'fixture-instance-key'; process.env.E2B_TEAM_ID = 'fixture-team'
    let report: Awaited<ReturnType<typeof reportOrphanSandboxes>>
    try {
      report = await reportOrphanSandboxes(database, { env: { MIKKA_EDITION: 'cloud', E2B_API_KEY: 'fixture-instance-key' }, list, now })
    } finally {
      for (const [name, value] of [['MIKKA_EDITION',saved.edition],['E2B_API_KEY',saved.key],['E2B_TEAM_ID',saved.team]] as const) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value
      }
    }
    assert.equal(asked.length, 21, 'the scan follows every provider cursor rather than stopping at the twentieth page')
    assert.deepEqual(report?.retired, [orphan], 'malformed rows do not consume the automatic cleanup budget')
    assert.deepEqual(kills.map(row => [row.ownerId, row.sandboxId]), [[owner, orphan]])
  })
})

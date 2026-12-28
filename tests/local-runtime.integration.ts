import { seedFixtureWorkspace } from './helpers/task-workspace'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { disposableDatabase } from './helpers/e2e-target.mjs'

// This suite must run after tracked migrations in a disposable loopback *_e2e
// database, never against a shared or Preview/production application DB.
const url = process.env.E2E_DATABASE_URL
if (!disposableDatabase() || process.env.MIKKA_DATABASE_URL !== url || process.env.DATABASE_URL !== url) {
  throw new Error('Local runtime integration requires a migrated loopback *_e2e database')
}

test('device identity convergence, repository URL deduplication and history preservation', async () => {
  const { Pool } = await import('pg')
  const { readFile } = await import('node:fs/promises')
  const { ensureDeviceAgents } = await import('../lib/device-agents')
  const { readAgents } = await import('../app/actions/_internal/agents-auth')
  const { ensureDeviceRepository, readRepositorySettings } = await import('../lib/device-repositories')
  const { runBotArtifactAuthors, runBotName } = await import('../lib/run-bot-name')
  const { enrichActivityActors } = await import('../lib/activity-actor-server')
  const { db, pool: applicationPool } = await import('../lib/db')
  const { agentRuns, agents } = await import('../lib/db/schema')
  const { eq } = await import('drizzle-orm')
  const pool = new Pool({ connectionString: url, max: 12 })
  const owner = `local-runtime-${randomUUID()}`
  const first = randomUUID(), second = randomUUID(), issue = randomUUID(), run = randomUUID(), queuedIdentityRun = randomUUID()
  const infos = [{ harness: 'claude_code' as const, installed: true, version: 'test' }, { harness: 'codex' as const, installed: true, version: 'test' }]
  try {
    // The E2E table bootstrap omits indexes; restore their tracked SQL so
    // ON CONFLICT and uniqueness assertions use the deployed constraints.
    await pool.query(await readFile(new URL('../drizzle/0001_agents_devices.sql', import.meta.url), 'utf8'))
    for (const id of [first, second]) await pool.query(`INSERT INTO devices (id,"ownerId",name,kind,harnesses,"protocolVersion") VALUES ($1,$2,'Disposable local computer','local',$3,3)`, [id, owner, JSON.stringify(infos)])
    await Promise.all(Array.from({ length: 16 }, () => ensureDeviceAgents(pool, owner, first, infos)))
    await ensureDeviceAgents(pool, owner, second, infos)
    const rows = (await pool.query(`SELECT id,name,"deviceId",harness FROM agents WHERE "userId"=$1 ORDER BY name`, [owner])).rows
    assert.equal(rows.length, 4)
    assert.equal(new Set(rows.map(row => row.name)).size, 4)
    const choices = await readAgents(owner)
    assert.deepEqual(
      new Set(choices.map(({ id, deviceId, harness, name }) => [id, deviceId, harness, name])),
      new Set(rows.map(({ id, deviceId, harness }) => [id, deviceId, harness, harness === 'codex' ? 'Codex' : 'Claude Code'])),
    )
    const codex = rows.find(row => row.deviceId === first && row.harness === 'codex')!

    // Hold the exact reconciliation lock. An ordinary unchanged heartbeat
    // must still finish: it does not enter the locked transaction path.
    const blocker = await pool.connect()
    try {
      await blocker.query('BEGIN')
      await blocker.query("SELECT pg_advisory_xact_lock(hashtextextended('device-agents:' || $1,0))", [first])
      await Promise.race([
        ensureDeviceAgents(pool, owner, first, infos),
        new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error('Unchanged heartbeat waited for identity lock')), 5_000); timer.unref() }),
      ])
    } finally { await blocker.query('ROLLBACK'); blocker.release() }

    const variants = ['example/local-runtime', 'https://github.com/example/local-runtime.git', 'git@github.com:example/local-runtime.git']
    const records = await Promise.all(Array.from({ length: 12 }, (_, i) => ensureDeviceRepository(owner, first, variants[i % variants.length]!)))
    assert.equal(new Set(records.map(row => row.id)).size, 1)
    assert.equal(records[0]!.repoPath, 'v2/github.com/example/local-runtime')
    assert.equal(records[0]!.baseBranch, null)
    const other = await ensureDeviceRepository(owner, second, variants[0]!)
    assert.notEqual(other.id, records[0]!.id)
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM repository_settings WHERE "userId"=$1', [owner])).rows[0].n, 0)

    const legacy = randomUUID()
    await pool.query('INSERT INTO device_repos (id,"deviceId","userId","repoPath","remoteUrl","baseBranch") VALUES ($1,$2,$3,$4,$5,$6)', [legacy, first, owner, '/personal/checkout', 'git@github.com:example/legacy.git', 'release'])
    const migrated = await ensureDeviceRepository(owner, first, 'example/legacy')
    assert.equal(migrated.id, legacy)
    assert.equal(migrated.repoPath, 'v2/github.com/example/legacy')
    assert.equal(migrated.remoteUrl, 'git@github.com:example/legacy.git', 'legacy endpoint is never replaced by an alias')
    assert.equal(migrated.baseBranch, 'release')

    await pool.query(`INSERT INTO issues (id,"userId","workspaceId",title,content,status,priority) VALUES ($1,$2,$3,'Disposable local task','{"type":"doc","content":[]}','todo','normal')`, [issue, owner, await seedFixtureWorkspace(pool, owner)])
    await pool.query(`INSERT INTO agent_runs (id,"userId","issueId","agentId","deviceId","deviceRepoId","baseBranch") VALUES ($1,$2,$3,$4,$5,$6,NULL)`, [run, owner, issue, codex.id, first, records[0]!.id])
    const aURL = 'https://git.example.com:8443/Team/Repo.git'
    const bURL = 'https://git.example.com:9443/team/repo.git'
    const a = await ensureDeviceRepository(owner, first, aURL)
    await pool.query(`INSERT INTO agent_runs (id,"userId","issueId","agentId","deviceId","deviceRepoId",status) VALUES ($1,$2,$3,$4,$5,$6,'queued')`, [queuedIdentityRun, owner, issue, codex.id, first, a.id])
    const b = await ensureDeviceRepository(owner, first, bURL)
    assert.notEqual(a.id, b.id)
    assert.notEqual(a.repoPath, b.repoPath)
    assert.equal((await ensureDeviceRepository(owner, first, 'https://GIT.example.com:8443/Team/Repo.git')).remoteUrl, aURL, 'equivalent aliases cannot replace a queued endpoint')
    const queued = (await pool.query('SELECT d."remoteUrl" FROM agent_runs r JOIN device_repos d ON d.id=r."deviceRepoId" WHERE r.id=$1', [queuedIdentityRun])).rows[0]
    assert.equal(queued.remoteUrl, aURL, 'registering B cannot retarget queued A')
    const push = { approved: true, remote: 'origin', approvedByUserId: owner, approvedAt: new Date().toISOString() }
    await pool.query('INSERT INTO repository_settings ("userId","remoteKey",push) VALUES ($1,$2,$3)', [owner, 'git.example.com/team/repo', push])
    assert.equal(await readRepositorySettings(owner, aURL), null, 'unversioned ambiguous approval is not adopted')
    assert.equal(await readRepositorySettings(owner, bURL), null)
    await pool.query('INSERT INTO repository_settings ("userId","remoteKey",push) VALUES ($1,$2,$3)', [owner, a.repoPath, push])
    assert.equal((await readRepositorySettings(owner, aURL))?.push?.approved, true)
    assert.equal(await readRepositorySettings(owner, bURL), null, 'B cannot borrow A approval')
    assert.equal(await readRepositorySettings(owner, 'ssh://git.example.com/team/repo.git'), null, 'an invalid legacy endpoint cannot break device repo listing')
    assert.equal(await readRepositorySettings(owner, 'git.example.com:team/repo.git'), null)
    assert.equal((await readRepositorySettings(owner, aURL))?.push?.approved, true, 'healthy repository settings remain readable after invalid legacy entries')
    const [display] = await db.select({ name: runBotName, authors: runBotArtifactAuthors }).from(agentRuns).innerJoin(agents, eq(agentRuns.agentId, agents.id)).where(eq(agentRuns.id, run))
    assert.equal(display?.name, 'Coordinator')
    assert.deepEqual(display?.authors, ['Coordinator'], 'historical artifact attribution hides the device identity')
    const [activity] = await enrichActivityActors([{ actorType: 'agent' as const, actorId: codex.id }], owner)
    // R-78: a run's activity names its Agent; the device identity stays hidden.
    assert.equal(activity.actor?.name, 'Codex')
    assert.equal(activity.actor?.id, codex.id, 'display names do not replace the technical actor ID')
    assert.equal((await pool.query('SELECT name FROM agents WHERE id=$1', [codex.id])).rows[0].name, `codex ${first}`, 'read projections never rename stored execution identities')
    await pool.query('UPDATE devices SET harnesses=$1 WHERE id=$2', [JSON.stringify([infos[0]]), first])
    await ensureDeviceAgents(pool, owner, first, [infos[0]!])
    assert.equal((await pool.query('SELECT "deviceId" FROM agents WHERE id=$1', [codex.id])).rows[0].deviceId, null)
    assert.equal((await pool.query('SELECT "agentId" FROM agent_runs WHERE id=$1', [run])).rows[0].agentId, codex.id)
    await pool.query('UPDATE devices SET harnesses=$1 WHERE id=$2', [JSON.stringify(infos), first])
    await ensureDeviceAgents(pool, owner, first, infos)
    assert.equal((await pool.query('SELECT "deviceId" FROM agents WHERE id=$1', [codex.id])).rows[0].deviceId, first)
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM agents WHERE "userId"=$1', [owner])).rows[0].n, 4)
  } finally {
    await pool.query('DELETE FROM agent_runs WHERE id=ANY($1::uuid[])', [[run, queuedIdentityRun]])
    await pool.query('DELETE FROM repository_settings WHERE "userId"=$1', [owner])
    await pool.query('DELETE FROM issues WHERE id=$1', [issue])
    await pool.query('DELETE FROM agents WHERE "userId"=$1', [owner])
    await pool.query('DELETE FROM device_repos WHERE "userId"=$1', [owner])
    await pool.query('DELETE FROM devices WHERE "ownerId"=$1', [owner])
    await pool.end()
    await applicationPool.end()
  }
})

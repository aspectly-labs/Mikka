// Agents and Bots read and message each other (decision 2026-11-19-2200),
// against a real PostgreSQL: a Bot, a run, a teammate's token and a service key
// each reach another person's thread, artifact, Bot and Drive only through the
// resource ACL of their own Workspace. Cross-tenant grants never apply.
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mock, test } from 'node:test'
import { Pool } from 'pg'
import { conflictPath, createDriveMirror } from '@mikka/daemon/run-drive'
import { MCP_DRIVE_LIMITS } from '@mikka/protocol/task-mcp'
import { measured } from '../../tests/helpers/read-metrics'
import { createThread } from '../threads/store'
import { dbUrl, seedBot, seedBoundBot, seedUser, seedWorkRun, seedWorkspace } from '../../tests/support/workspace-admin-db'
import { isolateCoordinatorWakes } from '../../tests/support/coordinator-wake'

mock.module(new URL('../coordinator/decide.ts', import.meta.url).href, { namedExports: { invokeDecision: async () => null } })

test('interop reads, sends and Drive follow the ACL of the caller\'s own Workspace', { skip: !dbUrl }, async t => {
  const wakes = await isolateCoordinatorWakes(t)
  const pool = new Pool({ connectionString: dbUrl, max: 3 })
  const { pool: appPool, db } = await import('../db')
  const { workspacePool } = await import('../workspace-db')
  const users: string[] = []
  t.after(async () => {
    await wakes.flush()
    await pool.query('DELETE FROM coordinator_events WHERE "userId"=ANY($1)', [users])
    await pool.query('DELETE FROM drive_volumes WHERE "workspaceId" IN (SELECT "workspaceId" FROM mikka_workspace_members WHERE "userId"=ANY($1))', [users])
    await pool.query('DELETE FROM artifacts WHERE "userId"=ANY($1)', [users])
    await pool.query('DELETE FROM agent_runs WHERE "userId"=ANY($1)', [users])
    await pool.query('DELETE FROM threads WHERE owner_id=ANY($1)', [users])
    await pool.query('DELETE FROM agents WHERE "userId"=ANY($1)', [users])
    await pool.query('DELETE FROM bots WHERE "ownerId"=ANY($1)', [users])
    await pool.query('DELETE FROM workspace_environments WHERE "createdBy"=ANY($1)', [users])
    await pool.query('DELETE FROM issues WHERE "userId"=ANY($1)', [users])
    await Promise.all([pool.end(), appPool.end(), workspacePool.end()])
  })
  const { runInteropTool } = await import('./tools')
  const { botPrincipal, runPrincipal } = await import('./principal')

  const owner = await seedUser(pool, 'interop-owner'), teammate = await seedUser(pool, 'interop-teammate'), outsider = await seedUser(pool, 'interop-outsider')
  users.push(owner, teammate, outsider)
  const team = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }, { userId: teammate, role: 'member' }])
  const other = await seedWorkspace(pool, outsider, [{ userId: outsider, role: 'admin' }])
  const ownerBot = await seedBot(pool, team.id, owner), teammateBot = await seedBoundBot(pool, team.id, teammate), outsiderBot = await seedBot(pool, other.id, outsider)
  const agent = randomUUID(), issue = randomUUID(), thread = randomUUID(), artifact = randomUUID()
  await pool.query('INSERT INTO agents(id,"userId",harness,name) VALUES($1,$2,\'codex\',\'Interop agent\')', [agent, owner])
  await pool.query(`INSERT INTO issues(id,"userId","workspaceId",title,content,status,priority) VALUES($1,$2,$3,'Interop task','{"type":"doc"}','todo','normal')`, [issue, owner, team.id])
  const owned = await createThread(db, { workspaceId: team.id, ownerId: owner, issueId: issue })
  await pool.query(`INSERT INTO agent_runs(id,"userId","agentId","workspaceId","issueId",status,report,thread_id) VALUES($1,$2,$3,$4,$5,'succeeded',$6,$7)`,
    [thread, owner, agent, team.id, issue, JSON.stringify({ summary: 'Shipped the parser' }), owned.id])
  await pool.query('INSERT INTO run_chunks(id,"runId",seq,chunk) VALUES(gen_random_uuid(),$1,1,$2),(gen_random_uuid(),$1,2,$3)', [thread,
    JSON.stringify({ type: 'text-delta', delta: 'Parser ' }), JSON.stringify({ type: 'text-delta', delta: 'done.' })])
  const teammateAgent = randomUUID()
  await pool.query('INSERT INTO agents(id,"userId",harness,name) VALUES($1,$2,\'codex\',\'Teammate agent\')', [teammateAgent, teammate])
  const teammateRun = await seedWorkRun(pool, { userId: teammate, agentId: teammateAgent, workspaceId: team.id, status: 'running' })
  await pool.query(`INSERT INTO artifacts(id,"userId","workspaceId","runId","issueId",kind,title,"latestVersion") VALUES($1,$2,$3,$4,$5,'markdown','Design',1)`, [artifact, owner, team.id, thread, issue])
  await pool.query(`INSERT INTO artifact_versions(id,"artifactId",version,"storageKey","inlineContent",sha256,size,"authorName") VALUES($1,$2,1,'inline','# Design',$3,8,'Owner')`,
    [randomUUID(), artifact, createHash('sha256').update('# Design').digest('hex')])
  const grant = (kind: string, id: string, subjectKind: string, subjectId: string, capabilities: string[]) => pool.query(
    `INSERT INTO resource_access_grants("resourceKind","resourceId","subjectKind","subjectId",capabilities) VALUES($1,$2,$3,$4,$5)
     ON CONFLICT DO NOTHING`, [kind, id, subjectKind, subjectId, capabilities])

  const asTeammateBot = await botPrincipal(teammate, teammateBot)
  const asOutsiderBot = await botPrincipal(outsider, outsiderBot)
  const asTeammate = { kind: 'account' as const, userId: teammate, workspaceId: team.id }
  const notFound = { error: 'interop_not_found' }

  await t.test('a private thread is refused until the Bot or its owner holds a grant', async () => {
    assert.deepEqual(await runInteropTool(asTeammateBot, 'read_thread_messages', { runId: thread }), notFound)
    assert.deepEqual(await runInteropTool(asTeammate, 'read_thread_messages', { runId: thread }), notFound)
    const roots = async () => (await runInteropTool(asTeammateBot, 'list_threads', {}) as { threads: { rootRunId: string }[] }).threads.map(row => row.rootRunId)
    // The Bot's owner's own thread is listed; the owner's private one is not.
    assert.deepEqual(await roots(), [teammateRun])
    await grant('thread', thread, 'bot', teammateBot, ['canReadContent'])
    const read = await runInteropTool(asTeammateBot, 'read_thread_messages', { runId: thread }) as { rootRunId: string; attempts: { summary: string; agentText: string }[] }
    assert.equal(read.rootRunId, thread)
    assert.equal(read.attempts[0]!.summary, 'Shipped the parser')
    assert.equal(read.attempts[0]!.agentText, 'Parser done.')
    assert.deepEqual((await roots()).sort(), [thread, teammateRun].sort())
    // A Bot's grant is the Bot's own: its owner reading directly is still refused.
    assert.deepEqual(await runInteropTool(asTeammate, 'read_thread_messages', { runId: thread }), notFound)
    // canReadContent never lets the Bot steer the thread.
    assert.deepEqual(await runInteropTool(asTeammateBot, 'send_to_thread', { runId: thread, text: 'hello', key: 'k1' }), notFound)
  })

  await t.test('a grant naming another tenant\'s resource never applies', async () => {
    await grant('thread', thread, 'bot', outsiderBot, ['canReadContent', 'canSteer'])
    await grant('artifact', artifact, 'bot', outsiderBot, ['canReadContent'])
    assert.deepEqual(await runInteropTool(asOutsiderBot, 'read_thread_messages', { runId: thread }), notFound)
    assert.deepEqual(await runInteropTool(asOutsiderBot, 'read_artifact', { artifactId: artifact }), notFound)
    assert.deepEqual(await runInteropTool(asOutsiderBot, 'send_to_thread', { runId: thread, text: 'x', key: 'k2' }), notFound)
    assert.deepEqual(await runInteropTool(asOutsiderBot, 'list_threads', {}), { threads: [] })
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

  await t.test('send_to_bot needs canSteer, wakes the Bot owner once and is idempotent', async () => {
    const send = { botId: ownerBot, text: 'Please review the parser', key: 'review-1' }
    assert.deepEqual(await runInteropTool(asTeammateBot, 'send_to_bot', send), notFound)
    await grant('bot', ownerBot, 'bot', teammateBot, ['canSteer'])
    const first = await runInteropTool(asTeammateBot, 'send_to_bot', send) as { eventId: string; duplicate: boolean }
    assert.equal(first.duplicate, false)
    const again = await runInteropTool(asTeammateBot, 'send_to_bot', send) as { eventId: string; duplicate: boolean }
    assert.deepEqual(again, { eventId: first.eventId, duplicate: true })
    const { rows: [event] } = await pool.query('SELECT "userId","botId",kind,tier,payload FROM coordinator_events WHERE id=$1', [first.eventId])
    assert.equal(event.userId, owner)
    assert.equal(event.botId, ownerBot)
    // Peer text is runtime evidence, never the owner's own message.
    assert.equal(event.kind, 'run_report')
    assert.equal(event.tier, 'result')
    assert.deepEqual(event.payload.from, { kind: 'bot', id: teammateBot })
    assert.ok(wakes.calls.includes(owner))
    // canSteer on the Bot is not read access to its owner's chat.
    assert.deepEqual(await runInteropTool(asTeammateBot, 'read_bot_chat', { botId: ownerBot }), notFound)
  })

  await t.test('Drive: a Bot shares its own folder by version; others need the ACL', async () => {
    const listed = await runInteropTool(asTeammateBot, 'drive_list', { scope: 'bot', scopeId: teammateBot }) as { volume: null; volumes: unknown[] }
    assert.deepEqual([listed.volume, listed.volumes], [null, []])
    const [conflict, concurrent] = await Promise.all(['write-0001', 'write-race'].map(mutationId =>
      runInteropTool(asTeammateBot, 'drive_write', { scope: 'bot', scopeId: teammateBot, path: 'notes.md', content: 'v1',
        expectedDigest: 'f'.repeat(64), mutationId }) as Promise<{ error: string; headDigest: string; headVersionId: string }>))
    assert.equal(conflict.error, 'interop_drive_conflict')
    assert.deepEqual(concurrent, conflict, 'concurrent first writes find the same empty head')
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

    const asOwnerBot = await botPrincipal(owner, ownerBot)
    assert.deepEqual(await runInteropTool(asOwnerBot, 'drive_read', { scope: 'bot', scopeId: teammateBot, path: 'notes.md' }), notFound)
    await grant('bot', teammateBot, 'bot', ownerBot, ['canReadContent'])
    assert.equal((await runInteropTool(asOwnerBot, 'drive_read', { scope: 'bot', scopeId: teammateBot, path: 'notes.md' }) as { content: string }).content, 'v1')
    assert.deepEqual(await runInteropTool(asOwnerBot, 'drive_write', { scope: 'bot', scopeId: teammateBot, path: 'notes.md', content: 'v2', expectedDigest: written.headDigest, mutationId: 'write-0004' }), notFound)
    assert.deepEqual(await runInteropTool(asOutsiderBot, 'drive_read', { scope: 'bot', scopeId: teammateBot, path: 'notes.md' }), notFound)
    // The versioned Drive tool owns intentional deletes.
    const deletion = { scope: 'bot', scopeId: teammateBot, path: 'notes.md', expectedDigest: written.headDigest, mutationId: 'delete-0001' }
    await runInteropTool(asTeammateBot, 'drive_write', deletion)
    assert.deepEqual(await runInteropTool(asTeammateBot, 'drive_read', { scope: 'bot', scopeId: teammateBot, path: 'notes.md' }), notFound)
  })

  await t.test('Drive reads one file and its current head without fetching unrelated paths', async t => {
    const { agentDriveOwner } = await import('../drive/contract')
    const { createDriveVolume, setPersonalDriveArchive } = await import('../drive/volumes')
    const { applyDriveWrite } = await import('../drive/store')
    const location = { workspaceId: team.id, driveScope: 'bot', scopeId: teammateBot } as const
    const ownerId = agentDriveOwner(team.id, 'bot', teammateBot)
    const actor = { ownerId, authorName: 'Bot' }
    const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
    const volume = await createDriveVolume(pool, actor, { ...location, name: 'Mirror' }, sha256)
    const target = { scope: 'bot', scopeId: teammateBot, volumeId: volume.id, path: 'notes.md' }
    const write = (content: string, expectedDigest: string) => runInteropTool(asTeammateBot, 'drive_write', {
      ...target, content, expectedDigest, mutationId: randomUUID(),
    }) as Promise<{ headDigest: string }>
    const read = () => measured(() => runInteropTool(asTeammateBot, 'drive_read', { ...target, encoding: 'base64' }))
    const first = await write('v1', volume.headDigest)
    const small = await read()
    const expected = { ...target, sha256: sha256('v1'), sizeBytes: 2, encoding: 'base64', content: 'djE=' }
    assert.deepEqual(small.value, { ...expected, headDigest: first.headDigest })

    const expanded = await applyDriveWrite(pool, { ownerId, volumeId: volume.id, driveScope: 'bot' }, actor, {
      expectedDigest: first.headDigest, mutationId: 'mirror-expand',
      changes: Array.from({ length: 999 }, (_, i) => ({
        op: 'put', mode: 0o644, path: `other/${i}.md`, sha256: expected.sha256, sizeBytes: expected.sizeBytes,
      })),
    })
    const large = await read()
    assert.deepEqual(large.value, { ...expected, headDigest: expanded.headDigest })
    t.diagnostic(`Drive read PostgreSQL result bytes for 1 and 1,000 paths: ${small.resultBytes} and ${large.resultBytes}`)
    assert.ok(small.resultBytes > 0 && large.resultBytes > 0)
    assert.ok(large.resultBytes < small.resultBytes + 1024, 'unrelated paths stay in PostgreSQL')

    const cleared = await write('', expanded.headDigest)
    assert.deepEqual((await read()).value, { ...expected, sha256: sha256(''), sizeBytes: 0, content: '', headDigest: cleared.headDigest })
    assert.deepEqual(await runInteropTool(asTeammateBot, 'drive_read', { scope: 'workspace', volumeId: volume.id, path: target.path }), notFound)
    await setPersonalDriveArchive(pool, { ...location, ownerId }, volume.id, true)
    assert.deepEqual(await runInteropTool(asTeammateBot, 'drive_read', target), notFound)
  })

  await t.test('Drive lists a literal prefix at the current head and the daemon refuses a truncated tree', async t => {
    const { createDriveVolume, setPersonalDriveArchive } = await import('../drive/volumes')
    const { applyDriveWrite } = await import('../drive/store')
    const scope = { scope: 'workspace', scopeId: team.id } as const
    const location = { workspaceId: team.id, driveScope: 'team-workspace', scopeId: team.id } as const
    const actor = { ownerId: `drive-team:${team.id}`, authorName: 'Member' }
    const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
    const create = (name: string) => createDriveVolume(pool, actor, { ...location, name }, sha256)
    const list = async (options: { volumeId?: string; prefix?: string } = {}) => {
      const result = await runInteropTool(asTeammate, 'drive_list', { ...scope, ...options })
      assert.ok('volume' in result && 'volumes' in result)
      const { volume, volumes } = result
      assert.ok(Array.isArray(volumes))
      assert.ok(volume && typeof volume === 'object' && 'id' in volume && 'entries' in volume)
      return { ...result, volume, volumes }
    }
    const first = await create('First')
    const prefix = 'z%_/', path = prefix + 'report.md'
    const written = await runInteropTool(asTeammate, 'drive_write', {
      ...scope, path, content: 'ok', expectedDigest: first.headDigest, mutationId: randomUUID(),
    })
    assert.ok('headDigest' in written && typeof written.headDigest === 'string')
    const small = await measured(() => list({ prefix }))
    const file = { sha256: sha256('ok'), sizeBytes: 2 }
    assert.deepEqual(small.value.volume.entries, [{ path, ...file }])
    const paths = ['z!_/other', 'z%0/other', 'a/😀', 'a/\uE000', ...Array.from({ length: MCP_DRIVE_LIMITS.entries }, (_, i) => `item/${i}`)]
    const next = await applyDriveWrite(pool, { ownerId: actor.ownerId, volumeId: first.id, driveScope: location.driveScope }, actor, {
      expectedDigest: written.headDigest, mutationId: randomUUID(),
      changes: paths.map(path => ({ op: 'put', mode: 0o644, path, ...file })),
    })
    const large = await measured(() => list({ prefix }))
    t.diagnostic(`Drive prefix PostgreSQL result bytes and statements for 1 and ${next.entryCount} paths: ${small.resultBytes}/${small.statements} and ${large.resultBytes}/${large.statements}`)
    assert.deepEqual(large.value.volume, { id: first.id, name: first.name, headVersionId: next.headVersionId,
      headDigest: next.headDigest, entries: [{ path, ...file }] })
    const { rows: [head] } = await pool.query('SELECT "updatedAt" FROM drive_volumes WHERE id=$1', [first.id])
    assert.deepEqual(large.value.volumes, [{ id: first.id, name: first.name, headDigest: next.headDigest, entryCount: paths.length + 1,
      totalBytes: 2 * (paths.length + 1), updatedAt: head.updatedAt.toISOString() }])
    assert.deepEqual((await list({ prefix: '\0' })).volume.entries, [])
    assert.deepEqual((await list()).volume.entries, paths.sort().slice(0, MCP_DRIVE_LIMITS.entries).map(path => ({ path, ...file })))
    const root = await mkdtemp(join(tmpdir(), 'drive-truncated-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const mirror = createDriveMirror({ root, runId: randomUUID(), scopes: [{ ...scope, write: true }],
      call: async (name, args) => {
        const value = await runInteropTool(asTeammate, name, args)
        assert.ok(!Array.isArray(value))
        return { isError: 'error' in value, value }
      },
    })
    assert.equal(await mirror.pull(), false)

    // Select the oldest creation time (then ID) across the whole scope, outside the 100 newest IDs.
    const others = []
    for (let i = 0; i < 102; i++) others.push(await create(`Folder ${i}`))
    const [oldest, tied] = others
    // JavaScript dates tie within one millisecond, even when the smaller ID was created later.
    await pool.query(`UPDATE drive_volumes SET "createdAt"=CASE id
      WHEN $1 THEN TIMESTAMPTZ '2000-01-01 00:00:00.000900+00'
      ELSE TIMESTAMPTZ '2000-01-01 00:00:00.000100+00' END WHERE id IN ($1,$2)`, [oldest!.id, tied!.id])
    const page = await measured(() => list())
    t.diagnostic(`Drive list PostgreSQL result bytes and statements for 103 volumes: ${page.resultBytes}/${page.statements}`)
    assert.deepEqual(page.value.volumes.map(row => row.id), others.slice(-100).reverse().map(row => row.id))
    assert.equal(page.value.volume.id, oldest!.id)
    const write = { ...scope, path, content: 'current', expectedDigest: oldest!.headDigest, mutationId: randomUUID() }
    const receipt = await runInteropTool(asTeammate, 'drive_write', write)
    assert.ok('volumeId' in receipt)
    assert.equal(receipt.volumeId, oldest!.id)
    const read = await measured(() => runInteropTool(asTeammate, 'drive_read', { ...scope, path }))
    assert.ok('content' in read.value)
    assert.equal(read.value.content, 'current')
    assert.ok(read.resultBytes < 2048, 'default reads only load the chosen volume')
    assert.deepEqual((await list({ volumeId: first.id, prefix })).volume, large.value.volume)
    assert.deepEqual(await runInteropTool(asOutsiderBot, 'drive_list', { scope: 'workspace', volumeId: first.id }), notFound)
    await setPersonalDriveArchive(pool, { ...location, ownerId: actor.ownerId }, oldest!.id, true)
    assert.deepEqual(await runInteropTool(asTeammate, 'drive_list', { ...scope, volumeId: oldest!.id }), notFound)
    assert.deepEqual(await runInteropTool(asTeammate, 'drive_write', { ...write, volumeId: oldest!.id }), notFound)
    assert.equal((await list()).volume.id, tied!.id)
    assert.ok(small.resultBytes > 0 && large.resultBytes < small.resultBytes + 1024, 'unrelated files stay in PostgreSQL')
    assert.ok(page.resultBytes < page.responseBytes + 2048, 'only the summary page and selected head leave PostgreSQL')
  })

  await t.test('Drive checkpoints preserve repeated edits, missing files and concurrent writers', async t => {
    const root = await mkdtemp(join(tmpdir(), 'drive-checkpoints-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const scope = { scope: 'bot', scopeId: ownerBot } as const
    const principal = await botPrincipal(owner, ownerBot)
    const client = (runId: string) => createDriveMirror({
      root: join(root, runId), runId, scopes: [{ ...scope, write: true }],
      call: async (name, args) => {
        const value = await runInteropTool(principal, name, args) as Record<string, unknown>
        return { isError: 'error' in value, value }
      },
    })
    const remote = (path: string) => runInteropTool(principal, 'drive_read', { ...scope, path }) as Promise<{ content: string }>
    const runId = randomUUID()
    const local = client(runId), other = client(randomUUID())
    const folder = local.folders[0].path
    assert.equal(await local.pull(), true)
    // Returning to the same head must not replay the earlier A → B receipt.
    for (const value of ['A', 'B', 'A', 'B']) {
      await writeFile(join(folder, 'plan.md'), value)
      assert.equal(await local.push(), true)
      assert.equal((await remote('plan.md')).content, value)
    }

    await rm(join(folder, 'plan.md'))
    await symlink(join(folder, 'empty'), join(folder, 'link'))
    await writeFile(join(folder, 'empty'), '')
    assert.equal(await local.push(), false)
    assert.equal((await remote('plan.md')).content, 'B')
    assert.equal((await remote('empty')).content, '')
    assert.deepEqual(await remote('link'), notFound)

    await local.pull()
    await other.pull()
    for (const path of ['plan.md', 'empty']) {
      await writeFile(join(folder, path), 'local')
      await writeFile(join(other.folders[0].path, path), 'other')
    }
    assert.equal(await other.push(), true)
    assert.equal(await local.push(), true)
    for (const path of ['plan.md', 'empty']) {
      assert.equal(await readFile(join(folder, path), 'utf8'), 'other')
      assert.equal((await remote(conflictPath(path, runId))).content, 'local')
    }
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
    assert.equal((await runInteropTool(asService, 'read_thread_messages', { runId: thread }) as { rootRunId: string }).rootRunId, thread)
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
    assert.deepEqual((await rootsOf(await call(scoped.token))).sort(), [thread, teammateRun].sort())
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
    const { volumeId, headDigest: current } = await written.json() as { volumeId: string; headDigest: string }
    const readDrive = () => files.GET(new Request(`http://localhost/mikka/api/v1/drive/volumes/${volumeId}/files?path=hello.md`, { headers: auth }), { params: Promise.resolve({ volumeId }) })
    const file = await readDrive()
    assert.equal(((await file.json()) as { content: string }).content, 'hi')
    await runInteropTool(asTeammate, 'drive_write', { scope: 'thread', scopeId: teammateRun, volumeId, path: 'hello.md',
      content: 'x'.repeat(MCP_DRIVE_LIMITS.readBytes + 1), expectedDigest: current, mutationId: 'api-oversize' })
    const oversized = await measured(readDrive)
    assert.equal(oversized.value.status, 413)
    assert.deepEqual(await oversized.value.json(), { error: 'interop_drive_unavailable', detail: 'file_too_large' })
    assert.ok(oversized.resultBytes > 0 && oversized.resultBytes < MCP_DRIVE_LIMITS.readBytes, 'oversized inline bytes stay in PostgreSQL')

    const meRoute = await import('../../app/api/v1/me/route')
    const patMe = await meRoute.GET(new Request('http://localhost/mikka/api/v1/me', { headers: { authorization: `Bearer ${scoped.token}` } }))
    assert.equal(patMe.status, 200)
    assert.deepEqual(await patMe.json(), {
      principalKind: 'account', workspaceId: team.id, userId: teammate, scopes: ['threads:read'], apiVersion: 1,
    })
    assert.equal((await meRoute.GET(new Request('http://localhost/mikka/api/v1/me'))).status, 401)

    const token = `mksvc_${randomBytes(32).toString('base64url')}`
    const serviceId = randomUUID()
    await pool.query(`INSERT INTO mikka_workspace_service_identities(id,"workspaceId",name,"createdBy","requestId","initialName","credentialHash")
      VALUES($1,$2,'Interop service',$3,$4,'Interop service',$5)`, [serviceId, team.id, owner, randomUUID(), createHash('sha256').update(token).digest('hex')])
    const svcMe = await meRoute.GET(new Request('http://localhost/mikka/api/v1/me', { headers: { authorization: `Bearer ${token}` } }))
    assert.equal(svcMe.status, 200)
    assert.deepEqual(await svcMe.json(), {
      principalKind: 'service', workspaceId: team.id, serviceIdentityId: serviceId, scopes: [], apiVersion: 1,
    })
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
    assert.equal((await meRoute.GET(new Request('http://localhost/mikka/api/v1/me', { headers: { authorization: `Bearer ${token}` } }))).status, 401)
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

  await t.test('continuing an ended thread needs the owner\'s explicit grant; a working thread does not', async () => {
    const live = randomUUID()
    const { id: threadId } = await createThread(db, { workspaceId: team.id, ownerId: owner })
    await pool.query(`INSERT INTO agent_runs(id,"userId","agentId","workspaceId",status,thread_id) VALUES($1,$2,$3,$4,'running',$5)`, [live, owner, agent, team.id, threadId])
    assert.deepEqual(await runInteropTool(asTeammate, 'read_thread_messages', { runId: threadId }), notFound)
    // Shared visibility gives the teammate canSteer on both threads, but no explicit grant.
    await pool.query(`UPDATE resource_access_policies SET visibility='shared' WHERE kind='thread' AND id=ANY($1::uuid[])`, [[live, thread]])
    try {
      const receipt = { threadId, runId: live, continued: false }
      for (const runId of [threadId, live]) {
        assert.deepEqual(await runInteropTool(asTeammate, 'send_to_thread', { runId, text: 'heads up', key: 'gate-live-1' }), receipt)
      }
      const read = await runInteropTool(asTeammate, 'read_thread_messages', { runId: threadId }) as { threadId: string; rootRunId: string }
      assert.equal(read.threadId, threadId)
      assert.equal(read.rootRunId, live)
      assert.deepEqual(await runInteropTool(asOutsiderBot, 'read_thread_messages', { runId: threadId }), notFound)
      const refused = await runInteropTool(asTeammate, 'send_to_thread', { runId: thread, text: 'wake up', key: 'gate-ended-1' })
      assert.deepEqual(refused, { error: 'interop_send_unavailable', detail: 'continuation_requires_grant' })
      const { sendToThread } = await import('./threads')
      const { ContinuationGrantRequired } = await import('./continuation-grant')
      await assert.rejects(sendToThread(asTeammate, { runId: thread, text: 'wake up', key: 'gate-ended-1' }),
        (error: Error) => error.cause instanceof ContinuationGrantRequired)
      // The teammate's Bot inherits its owner's shared canSteer, not a grant.
      assert.deepEqual(await runInteropTool(asTeammateBot, 'send_to_thread', { runId: thread, text: 'wake up', key: 'gate-ended-2' }),
        { error: 'interop_send_unavailable', detail: 'continuation_requires_grant' })
      await pool.query(`INSERT INTO resource_access_grants("resourceKind","resourceId","subjectKind","subjectId",capabilities) VALUES('thread',$1,'account',$2,'{canReadContent,canSteer}')
        ON CONFLICT ("resourceKind","resourceId","subjectKind","subjectId") DO UPDATE SET capabilities=excluded.capabilities`, [thread, teammate])
      // The gate passes; this fixture thread has no task repository, so the continuation itself is refused.
      assert.deepEqual(await runInteropTool(asTeammate, 'send_to_thread', { runId: thread, text: 'wake up', key: 'gate-ended-3' }),
        { error: 'interop_send_unavailable', detail: 'thread_cannot_continue' })
      assert.deepEqual(await runInteropTool(asTeammateBot, 'send_to_thread', { runId: thread, text: 'wake up', key: 'gate-ended-4' }),
        { error: 'interop_send_unavailable', detail: 'thread_cannot_continue' }, 'the member account behind a Bot may hold the grant')
    } finally {
      await pool.query('DELETE FROM threads WHERE id=$1', [threadId])
      await pool.query(`UPDATE resource_access_policies SET visibility='private' WHERE kind='thread' AND id=ANY($1::uuid[])`, [[live, thread]])
      await pool.query(`UPDATE resource_access_grants SET capabilities='{canReadContent}' WHERE "resourceKind"='thread' AND "resourceId"=$1 AND "subjectKind"='account' AND "subjectId"=$2`, [thread, teammate])
    }
  })

  await t.test('a run mirrors its own thread and the team folder; a Bot thread adds its Bot', async () => {
    const { driveSyncScopes } = await import('./drive')
    const scopes = await driveSyncScopes(await runPrincipal(teammate, teammateRun))
    assert.deepEqual(scopes, [{ scope: 'thread', scopeId: teammateRun, write: true }, { scope: 'workspace', scopeId: team.id, write: true }])
    const botRun = await seedWorkRun(pool, { userId: teammate, agentId: teammateAgent, workspaceId: team.id, botId: teammateBot, status: 'running' })
    assert.deepEqual((await driveSyncScopes(await runPrincipal(teammate, botRun))).map(row => row.scope), ['thread', 'bot', 'workspace'])
    await assert.rejects(driveSyncScopes(asTeammateBot), { code: 'interop_invalid_request' })
  })

  await t.test('list_threads returns one latest attempt with its root ACL and persisted Bot metadata', async () => {
    const environmentId = (await pool.query('SELECT "environmentId" FROM bots WHERE id=$1', [teammateBot])).rows[0].environmentId
    const work = await createThread(db, { workspaceId: team.id, ownerId: teammate, botId: teammateBot, environmentId, title: 'Bot work' })
    const root = randomUUID(), latest = randomUUID()
    const { rows } = await pool.query(`INSERT INTO agent_runs(id,"userId","agentId","workspaceId","botId",thread_id,status,"createdAt","continuesRunId")
      VALUES ($1,$3,$4,$5,$6,$7,'succeeded',now(),NULL),($2,$3,$4,$5,$6,$7,'running',now()+interval '1 minute',$1)
      RETURNING id,"createdAt"`, [root, latest, teammate, teammateAgent, team.id, teammateBot, work.id])
    const updatedAt = rows.find(row => row.id === latest).createdAt.toISOString()
    assert.deepEqual(await runInteropTool(asTeammate, 'list_threads', { limit: 1 }), { threads: [{
      runId: latest, rootRunId: root, threadId: work.id, botId: teammateBot, environmentId, title: work.title,
      issueId: null, ownedByOwner: true, status: 'running', updatedAt,
    }] })
    const { listThreads } = await import('./threads')
    assert.equal((await listThreads(asTeammate)).filter(row => row.threadId === work.id).length, 1)
    assert.deepEqual((await listThreads(asTeammateBot, { issueId: issue })).map(row => row.rootRunId), [thread])
    // A continuation remains the latest attempt even if the root clock ran ahead.
    await pool.query(`UPDATE agent_runs SET "createdAt"=now()+interval '2 minutes' WHERE id=$1`, [root])
    const listed = async () => (await listThreads(asTeammate)).filter(row => row.threadId === work.id)
    assert.deepEqual((await listed()).map(row => [row.runId, row.status]), [[latest, 'running']])
    await pool.query(`UPDATE agent_runs SET status='succeeded' WHERE id=$1`, [latest])
    const { removeThread, undoRemoveThread } = await import('../thread-lifecycle-owner')
    const { tokenWorkspace } = await import('../tokens/principal')
    const reader = { id: teammate, [tokenWorkspace]: team.id }
    assert.ok(await removeThread(reader, root))
    assert.deepEqual(await listed(), [])
    assert.ok(await undoRemoveThread(reader, root))
    assert.deepEqual((await listed()).map(row => row.runId), [latest])
  })

  await t.test('/api/v1/grants: only the owner creates; an admin lists and revokes; subjects stay in the tenant', async () => {
    const { createPersonalAccessToken, revokePersonalAccessToken } = await import('../tokens/store')
    const { generatePersonalAccessToken } = await import('../tokens/format')
    const { accountApi } = await import('./http')
    const { putAgentGrant } = await import('./grants')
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
    const writeRequest = (bearer: string, body: unknown) => new Request('http://localhost/mikka/api/v1/grants/thread/' + thread, {
      method: 'PUT', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const put = (bearer: string, body: unknown) => collection.PUT(writeRequest(bearer, body), { params: Promise.resolve(params) })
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
    assert.equal((await runInteropTool(asNewBot, 'read_thread_messages', { runId: thread }) as { rootRunId: string }).rootRunId, thread)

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
    const rotated = generatePersonalAccessToken()
    const stale = await accountApi(writeRequest(credential.token, replace), 'grants:write', async manager => {
      // Same ID and scopes, but the credential changed between authentication and the write lease.
      await pool.query(`UPDATE personal_access_tokens SET "tokenHash"=$2, hint=$3 WHERE id=$1`,
        [credential.id, rotated.tokenHash, rotated.hint])
      return putAgentGrant(manager, params.kind, params.resourceId, replace)
    })
    assert.deepEqual([stale.status, await stale.json()], [404, notFound])
    assert.deepEqual(await readGrant(), grant.capabilities)
    assert.equal((await put(credential.token, replace)).status, 401)
    assert.deepEqual(await readGrant(), grant.capabilities)
    assert.equal((await put(rotated.token, replace)).status, 200)
    assert.deepEqual(await readGrant(), replace.capabilities)
    await revokePersonalAccessToken(owner, team.id, { id: credential.id })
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
  await t.test('direct threads admit through unified startFactoryThread for device and cloud Bots with worker override and producer continuity', async sub => {
    const { gatewayCatalog } = await import('../../tests/support/gateway-catalog')
    gatewayCatalog(sub)
    const { createDirectThread } = await import('./create-thread')
    const { readDeviceForemanCommand, relayForeman } = await import('../threads/device-relay')
    const { replyFactoryThread } = await import('../threads/foreman-intake')
    const { updateWorkspaceWorker } = await import('../factory/worker-service')
    const { AgentProfileStore } = await import('../factory/agent-profile-store')
    const { persistRunCompletion } = await import('../run-publications')
    const { pairForeman } = await import('../../tests/support/native-thread')
    const first = await seedBoundBot(pool, team.id, teammate)
    const second = await seedBoundBot(pool, team.id, teammate)
    const requestId = randomUUID()
    const deviceA = randomUUID(), deviceB = randomUUID(), removedDevice = randomUUID(), foreignDevice = randomUUID()
    const agentACodex = randomUUID(), agentBClaude = randomUUID(), foreignAgent = randomUUID()
    const openaiKeyId = randomUUID(), anthropicKeyId = randomUUID()
    const harnesses = JSON.stringify([{ harness: 'codex', installed: true }, { harness: 'claude_code', installed: true }])
    await pool.query(
      `INSERT INTO devices (id,"ownerId",name,kind,enabled,"sessionOpenedAt","removedAt",harnesses) VALUES
        ($1,$2,'Interop laptop A','local',true,now(),NULL,$6),
        ($3,$2,'Interop laptop B','local',true,now(),NULL,$6),
        ($4,$2,'Removed laptop','local',true,now(),now(),$6),
        ($5,$7,'Owner laptop','local',true,now(),NULL,$6)`,
      [deviceA, teammate, deviceB, removedDevice, foreignDevice, harnesses, owner],
    )
    await pool.query(
      `INSERT INTO agents (id,"userId","deviceId",name,harness) VALUES
        ($1,$2,$3,'Codex A','codex'),
        ($4,$2,$5,'Claude B','claude_code'),
        ($6,$7,$8,'Foreign Codex','codex')`,
      [agentACodex, teammate, deviceA, agentBClaude, deviceB, foreignAgent, owner, foreignDevice],
    )
    try {
      const submit = (
        botId: string,
        overrides: Partial<{
          requestId: string
          environmentId: string
          model: { id: string }
          machine: { kind: 'device'; deviceId: string; agentId?: string } | { kind: 'cloud'; provider?: 'cloudflare' }
        }> = {},
      ) => createDirectThread(asTeammate, {
        message: 'Investigate latency',
        requestId,
        botId,
        model: { id: 'gpt-5' },
        ...overrides,
      })
      const { rows: [other] } = await pool.query('SELECT "environmentId" FROM bots WHERE id=$1', [second])
      await assert.rejects(submit(first, { environmentId: other.environmentId }), { code: 'interop_invalid_request' })
      await assert.rejects(submit(outsiderBot), { code: 'interop_not_found' })
      await assert.rejects(submit(first, { machine: { kind: 'device', deviceId: randomUUID() } }), { code: 'interop_not_found' })
      await assert.rejects(submit(first, { machine: { kind: 'device', deviceId: removedDevice } }), { code: 'interop_not_found' })
      await assert.rejects(submit(first, { machine: { kind: 'device', deviceId: foreignDevice } }), { code: 'interop_not_found' })
      await assert.rejects(submit(first, { machine: { kind: 'device', deviceId: deviceA, agentId: foreignAgent } }), { code: 'interop_not_found' })
      await assert.rejects(submit(first, { machine: { kind: 'cloud', provider: 'cloudflare' } }), { code: 'interop_invalid_request' })
      // Without a configured Foreman model or paired local Foreman, fail closed with 409.
      await assert.rejects(submit(first), { code: 'interop_send_unavailable', detail: 'bot_unavailable' })

      // Seed authorized owner API keys and pin Blueprint implementer worker to deviceB/claude-sonnet-4-6.
      await pool.query(
        `INSERT INTO model_api_keys (id,"ownerId",provider,protocol,ciphertext,iv,"keyVersion",last4,models,"responsesApi") VALUES
          ($1,$2,'openai','openai','synthetic','synthetic',1,'test','["gpt-5"]',true),
          ($3,$2,'anthropic','anthropic','synthetic','synthetic',1,'test','["claude-sonnet-4-6"]',false)`,
        [openaiKeyId, teammate, anthropicKeyId],
      )
      await updateWorkspaceWorker(new AgentProfileStore(pool), { ownerId: teammate, workspaceId: team.id }, 'implementer', {
        version: 1,
        routing: {
          place: 'device', deviceId: deviceB, agentId: agentBClaude,
          harness: 'claude_code', model: 'claude-sonnet-4-6', source: { kind: 'api_key', keyId: anthropicKeyId },
        },
      })

      // Pair a local device Foreman on deviceA: direct thread admits on device-bound Bots too.
      const actor = await pairForeman(teammate, deviceA, 'qwen-local')
      const machine = { kind: 'device' as const, deviceId: deviceA, agentId: agentACodex }
      const results = await Promise.allSettled([submit(first, { machine }), submit(second, { machine })])
      const accepted = results.find(row => row.status === 'fulfilled')?.value
      assert.ok(accepted)
      assert.equal(accepted.status, 'accepted')
      assert.equal(accepted.duplicate, false)
      assert.ok(accepted.threadId && accepted.eventId)
      assert.deepEqual(accepted.machine, machine)
      assert.deepEqual(accepted.model, { id: 'gpt-5' })
      assert.equal(results.find(row => row.status === 'rejected')?.reason.code, 'interop_invalid_request')

      // Uppercase UUID retry matches the lowercase submission identically (both threadId and eventId).
      const replay = await submit(accepted.botId.toUpperCase(), {
        requestId: requestId.toUpperCase(),
        machine: { kind: 'device', deviceId: deviceA.toUpperCase(), agentId: agentACodex.toUpperCase() },
      })
      assert.equal(replay.threadId, accepted.threadId)
      assert.equal(replay.eventId, accepted.eventId)
      assert.equal(replay.duplicate, true)
      await assert.rejects(submit(accepted.botId, { machine, model: { id: 'gpt-4.1' } }), { code: 'interop_invalid_request' })

      const { rows: turnRows } = await pool.query(
        `SELECT t.id AS thread_id, t.kind, t.bot_id, f.attempt_id, f.execution_device_id, f.settings
          FROM factory_thread_turns f
          JOIN threads t ON t.id=f.thread_id
          WHERE f.owner_id=$1 AND f.request_id=$2`,
        [teammate, requestId],
      )
      assert.equal(turnRows.length, 1)
      assert.equal(turnRows[0].thread_id, accepted.threadId)
      assert.equal(turnRows[0].attempt_id, accepted.eventId)
      assert.equal(turnRows[0].kind, 'work')
      assert.equal(turnRows[0].bot_id, accepted.botId)
      assert.equal(turnRows[0].execution_device_id, deviceA)
      assert.deepEqual(turnRows[0].settings.machine, machine)
      assert.deepEqual(turnRows[0].settings.model, { id: 'gpt-5' })

      const { rows: taskRows } = await pool.query(
        `SELECT f."workspaceId", f."botId", f."threadId", a.id AS attempt_id, a."runId"
          FROM factory_tasks f
          JOIN factory_attempts a ON a."taskId"=f.id
          WHERE f."userId"=$1 AND f."threadId"=$2 AND f.reason='foreman'`,
        [teammate, accepted.threadId],
      )
      assert.deepEqual(taskRows, [{
        workspaceId: team.id, botId: accepted.botId, threadId: accepted.threadId, attempt_id: accepted.eventId, runId: null,
      }])

      // Drive real Foreman delegation -> enqueueForemanWork: honors host-authorized machine/model override
      // over the Blueprint implementer worker (deviceB/claude-sonnet-4-6).
      const command = await readDeviceForemanCommand(actor)
      assert.ok(command)
      assert.equal(command.threadId, accepted.threadId)
      assert.equal(command.attemptId, accepted.eventId)
      assert.equal(command.botId, accepted.botId)
      assert.equal(command.model, 'qwen-local')
      assert.equal(command.message, 'Investigate latency')
      assert.deepEqual(await relayForeman(actor, {
        action: 'finish', attemptId: command.attemptId, result: { kind: 'execution', text: 'Investigate latency on deviceA' },
      }), { accepted: true })
      const { rows: [delegated] } = await pool.query<{ outcome: string; failure_code: string | null; worker_run_id: string | null }>(
        'SELECT outcome, failure_code, worker_run_id FROM factory_thread_turns WHERE attempt_id=$1',
        [command.attemptId],
      )
      assert.equal(delegated.outcome, 'execution', JSON.stringify(delegated))
      assert.ok(delegated.worker_run_id)
      const { rows: [firstRun] } = await pool.query<{
        id: string; deviceId: string; agentId: string; agentDefinition: { harness: string; model: string }
      }>('SELECT id, "deviceId", "agentId", "agentDefinition" FROM agent_runs WHERE id=$1', [delegated.worker_run_id])
      assert.equal(firstRun.deviceId, deviceA)
      assert.equal(firstRun.agentId, agentACodex)
      assert.equal(firstRun.agentDefinition.harness, 'codex')
      assert.equal(firstRun.agentDefinition.model, 'gpt-5')

      // Complete first run, then reply: machine/model overrides are stripped and continuation keeps original producer.
      await pool.query(`UPDATE agent_runs SET status='running', "sessionId"=$2, "startedAt"=now()-interval '1 second' WHERE id=$1`, [firstRun.id, randomUUID()])
      await persistRunCompletion(teammate, firstRun.id, {
        stopReason: 'submitted',
        report: { summary: 'Latency profiled.', filesChanged: [], verify: { status: 'not_run' }, openQuestions: [], nextStep: 'Done.' },
      })
      const replyRequestId = randomUUID()
      const replyReceipt = await replyFactoryThread({ ownerId: teammate, workspaceId: team.id }, {
        expectedOwnerId: teammate, expectedWorkspaceId: team.id,
        threadId: accepted.threadId, expectedTurnId: command.attemptId, expectedLatestRunId: firstRun.id,
        requestId: replyRequestId, text: `Run one more check. [[run:${accepted.threadId}]]`,
      })
      assert.equal(replyReceipt.threadId, accepted.threadId)
      const { rows: [replyTurn] } = await pool.query<{ attempt_id: string; settings: Record<string, unknown> }>(
        'SELECT attempt_id, settings FROM factory_thread_turns WHERE owner_id=$1 AND request_id=$2',
        [teammate, replyRequestId],
      )
      assert.equal('machine' in replyTurn.settings, false, 'reply must strip direct-API machine override')
      assert.equal('model' in replyTurn.settings, false, 'reply must strip direct-API model override')
      const followUpCmd = await readDeviceForemanCommand(actor)
      assert.ok(followUpCmd && followUpCmd.attemptId === replyTurn.attempt_id)
      assert.equal(followUpCmd.message, 'Run one more check. [thread unavailable on this device]')
      assert.equal('referenceContext' in followUpCmd, false)
      const capable = await readDeviceForemanCommand(actor, true)
      assert.ok(capable?.referenceContext)
      assert.equal(capable.message, `Run one more check. [[run:${accepted.threadId}]]`)
      assert.equal(JSON.parse(capable.referenceContext).references[0].id, accepted.threadId)
      assert.deepEqual(capable.previousWork, followUpCmd.previousWork)
      assert.deepEqual(await relayForeman(actor, {
        action: 'finish', attemptId: followUpCmd.attemptId, result: { kind: 'execution', text: 'Run one more check.' },
      }), { accepted: true })
      const { rows: [continuedTurn] } = await pool.query<{ outcome: string; worker_run_id: string | null }>(
        'SELECT outcome, worker_run_id FROM factory_thread_turns WHERE attempt_id=$1',
        [followUpCmd.attemptId],
      )
      assert.equal(continuedTurn.outcome, 'execution', JSON.stringify(continuedTurn))
      assert.ok(continuedTurn.worker_run_id)
      const { rows: [secondRun] } = await pool.query<{
        continuesRunId: string; deviceId: string; agentId: string; agentDefinition: { harness: string; model: string }
      }>('SELECT "continuesRunId", "deviceId", "agentId", "agentDefinition" FROM agent_runs WHERE id=$1', [continuedTurn.worker_run_id])
      assert.equal(secondRun.continuesRunId, firstRun.id)
      assert.equal(secondRun.deviceId, deviceA)
      assert.equal(secondRun.agentId, agentACodex)
      assert.equal(secondRun.agentDefinition.harness, 'codex')
      assert.equal(secondRun.agentDefinition.model, 'gpt-5')

      // Unpair local Foreman -> cloud-bound / hosted API-key Bot admits cleanly via unified startFactoryThread.
      assert.deepEqual(await relayForeman(actor, { action: 'configure', model: null }), { configured: false })
      const cloudRequestId = randomUUID()
      const cloudAccepted = await submit(first, { requestId: cloudRequestId, machine: { kind: 'cloud' } })
      assert.equal(cloudAccepted.status, 'accepted')
      assert.equal(cloudAccepted.duplicate, false)
      assert.ok(cloudAccepted.threadId && cloudAccepted.eventId)
      assert.deepEqual(cloudAccepted.machine, { kind: 'cloud' })
      const { rows: [cloudTurn] } = await pool.query<{
        thread_id: string; attempt_id: string; execution_device_id: string | null; runtime: { harness?: string }; settings: Record<string, unknown>
      }>(
        'SELECT thread_id, attempt_id, execution_device_id, runtime, settings FROM factory_thread_turns WHERE owner_id=$1 AND request_id=$2',
        [teammate, cloudRequestId],
      )
      assert.equal(cloudTurn.thread_id, cloudAccepted.threadId)
      assert.equal(cloudTurn.attempt_id, cloudAccepted.eventId)
      assert.equal(cloudTurn.execution_device_id, null)
      assert.equal(cloudTurn.runtime.harness, 'ai_sdk')
      assert.deepEqual(cloudTurn.settings.machine, { kind: 'cloud' })
      assert.deepEqual(cloudTurn.settings.model, { id: 'gpt-5' })
    } finally {
      await pool.query('DELETE FROM factory_thread_turns WHERE owner_id=$1', [teammate])
      await pool.query('DELETE FROM factory_tasks WHERE "userId"=$1', [teammate])
      await pool.query('DELETE FROM factory_agent_profiles WHERE "ownerId"=$1', [teammate])
      await pool.query('DELETE FROM bot_model_choices WHERE "ownerId"=$1', [teammate])
      await pool.query('DELETE FROM model_order_entries WHERE "ownerId"=$1', [teammate])
      await pool.query('DELETE FROM model_api_keys WHERE id=ANY($1)', [[openaiKeyId, anthropicKeyId]])
      await pool.query('DELETE FROM device_foremen WHERE device_id=ANY($1)', [[deviceA, deviceB, removedDevice, foreignDevice]])
      await pool.query('DELETE FROM agents WHERE id=ANY($1)', [[agentACodex, agentBClaude, foreignAgent]])
      await pool.query('DELETE FROM devices WHERE id=ANY($1)', [[deviceA, deviceB, removedDevice, foreignDevice]])
    }
  })

  await t.test('/api/v1/threads POST + stream + stop: Foreman-only SSE follow, partial chain stop, archived/replaced fail-closed, and Stripe Idempotency-Key', async () => {
    const { createPersonalAccessToken } = await import('../tokens/store')
    const { relayForeman } = await import('../threads/device-relay')
    const { pairForeman } = await import('../../tests/support/native-thread')
    const threadsRoute = await import('../../app/api/v1/threads/route')
    const messagesRoute = await import('../../app/api/v1/threads/[runId]/messages/route')
    const streamRoute = await import('../../app/api/v1/threads/[runId]/stream/route')
    const stopRoute = await import('../../app/api/v1/threads/[runId]/stop/route')

    const localDevice = randomUUID()
    const botId = await seedBoundBot(pool, team.id, teammate)
    const archivedBotId = await seedBoundBot(pool, team.id, teammate)
    const serviceId = randomUUID()
    const svcToken = `mksvc_${randomBytes(32).toString('base64url')}`
    await pool.query(
      `INSERT INTO devices (id,"ownerId",name,kind,enabled,"sessionOpenedAt","removedAt") VALUES ($1,$2,'Stop test laptop','local',true,now(),NULL)`,
      [localDevice, teammate],
    )
    await pool.query(
      `INSERT INTO mikka_workspace_service_identities(id,"workspaceId",name,"createdBy","requestId","initialName","credentialHash")
       VALUES($1,$2,'Stop test service',$3,$4,'Stop test service',$5)`,
      [serviceId, team.id, owner, randomUUID(), createHash('sha256').update(svcToken).digest('hex')],
    )
    const teammateWritePat = (await createPersonalAccessToken(teammate, team.id, { name: 'cli write', scopes: ['threads:read', 'threads:write'] })).token
    const teammateReadPat = (await createPersonalAccessToken(teammate, team.id, { name: 'cli read', scopes: ['threads:read'] })).token
    const ownerWritePat = (await createPersonalAccessToken(owner, team.id, { name: 'owner write', scopes: ['threads:read', 'threads:write'] })).token
    const outsiderWritePat = (await createPersonalAccessToken(outsider, other.id, { name: 'outsider write', scopes: ['threads:read', 'threads:write'] })).token

    const botEnvironmentId = (await pool.query<{ environmentId: string }>('SELECT "environmentId" FROM bots WHERE id=$1', [botId])).rows[0]!.environmentId
    const archivedBotEnvId = (await pool.query<{ environmentId: string }>('SELECT "environmentId" FROM bots WHERE id=$1', [archivedBotId])).rows[0]!.environmentId
    const queuedRunId = randomUUID()
    const workerThread = await createThread(db, { workspaceId: team.id, ownerId: teammate, botId, environmentId: botEnvironmentId, title: 'Worker stop test' })
    const deletedRunId = randomUUID()
    const deletedThread = await createThread(db, { workspaceId: team.id, ownerId: teammate, botId, environmentId: botEnvironmentId, title: 'Deleted stop test' })
    const replacedRunId = randomUUID()
    const replacedThread = await createThread(db, { workspaceId: team.id, ownerId: teammate, botId, environmentId: botEnvironmentId, title: 'Replaced stop test' })
    const partialEarlyRunId = randomUUID()
    const partialLatestRunId = randomUUID()
    const partialThread = await createThread(db, { workspaceId: team.id, ownerId: teammate, botId, environmentId: botEnvironmentId, title: 'Partial chain stop test' })
    const archivedBotThread = await createThread(db, { workspaceId: team.id, ownerId: teammate, botId: archivedBotId, environmentId: archivedBotEnvId, title: 'Archived bot thread' })

    try {
      const actor = await pairForeman(teammate, localDevice, 'qwen-stop-test')

      // 1. POST /api/v1/threads with Stripe Idempotency-Key: create, replay (duplicate), and conflict (400).
      const createKey = randomUUID()
      const postThread = (token: string, body: unknown, key?: string) => threadsRoute.POST(new Request('http://localhost/mikka/api/v1/threads', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'x-mikka-api-version': '1',
          ...(key ? { 'idempotency-key': key } : {}),
        },
        body: JSON.stringify(body),
      }))

      assert.equal((await postThread(teammateReadPat, { message: 'No write scope', botId }, randomUUID())).status, 403)
      // Multi-repo / plan without configured repository in environment fails closed with 400.
      assert.equal((await postThread(teammateWritePat, { message: 'Plan missing repo', botId, needsSpec: true }, randomUUID())).status, 400)

      const createdRes = await postThread(teammateWritePat, { message: 'Inspect live queues', botId }, createKey)
      assert.equal(createdRes.status, 202)
      assert.equal(createdRes.headers.get('idempotency-key'), createKey)
      assert.equal(createdRes.headers.get('x-mikka-api-version'), '1')
      const created = await createdRes.json() as { threadId: string; eventId: string; duplicate: boolean }
      assert.equal(created.duplicate, false)

      const replayRes = await postThread(teammateWritePat, { message: 'Inspect live queues', botId }, createKey)
      assert.equal(replayRes.status, 202)
      const replayed = await replayRes.json() as { threadId: string; eventId: string; duplicate: boolean }
      assert.equal(replayed.threadId, created.threadId)
      assert.equal(replayed.eventId, created.eventId)
      assert.equal(replayed.duplicate, true)

      const conflictRes = await postThread(teammateWritePat, { message: 'Different message with same key', botId }, createKey)
      assert.equal(conflictRes.status, 400)
      assert.deepEqual(await conflictRes.json(), { error: 'interop_invalid_request' })

      // 1b. Brand-new Foreman-only Blueprint thread (0 agent_runs rows) supports /messages and /stream (`mikka new --follow`)
      //     and fails closed (404) for teammates and other tenants.
      const callStream = (id: string, token: string, query = '?closeOnTerminal=1') => streamRoute.GET(
        new Request(`http://localhost/mikka/api/v1/threads/${id}/stream${query}`, {
          headers: { authorization: `Bearer ${token}`, 'x-mikka-api-version': '1' },
        }),
        { params: Promise.resolve({ runId: id }) },
      )
      const callMessages = (id: string, token: string) => messagesRoute.GET(
        new Request(`http://localhost/mikka/api/v1/threads/${id}/messages`, {
          headers: { authorization: `Bearer ${token}`, 'x-mikka-api-version': '1' },
        }),
        { params: Promise.resolve({ runId: id }) },
      )

      assert.equal((await callStream(created.threadId, ownerWritePat)).status, 404, 'teammate cannot stream unshared Foreman thread')
      assert.equal((await callStream(created.threadId, outsiderWritePat)).status, 404, 'outsider cannot stream cross-tenant Foreman thread')
      assert.equal((await callMessages(created.threadId, outsiderWritePat)).status, 404)

      const initialMessagesRes = await callMessages(created.threadId, teammateReadPat)
      assert.equal(initialMessagesRes.status, 200)
      const initialMessages = await initialMessagesRes.json() as { threadId: string; attempts: { runId: string; status: string; messages: { text: string }[] }[] }
      assert.equal(initialMessages.threadId, created.threadId)
      assert.equal(initialMessages.attempts[0]?.runId, created.eventId)
      assert.equal(initialMessages.attempts[0]?.status, 'running')
      assert.equal(initialMessages.attempts[0]?.messages[0]?.text, 'Inspect live queues')

      const streamRes = await callStream(created.threadId, teammateReadPat)
      assert.equal(streamRes.status, 200)
      assert.equal(streamRes.headers.get('content-type'), 'text/event-stream; charset=utf-8')
      const reader = streamRes.body!.getReader()
      const decoder = new TextDecoder()
      const readUntil = async (needle: string, buf = ''): Promise<string> => {
        let acc = buf
        const deadline = Date.now() + 5_000
        while (!acc.includes(needle)) {
          if (Date.now() > deadline) throw new Error(`Timed out waiting for ${needle} in SSE buffer:\n${acc}`)
          const next = await reader.read()
          if (next.done) break
          acc += decoder.decode(next.value, { stream: true })
        }
        return acc
      }
      let sseBuf = await readUntil('event: snapshot')
      assert.ok(sseBuf.includes(`"threadId":"${created.threadId}"`))

      // Relay a live Foreman stream chunk and verify SSE emits an `event: delta` frame.
      assert.deepEqual(await relayForeman(actor, {
        action: 'stream',
        attemptId: created.eventId,
        chunks: [{ type: 'text-delta', delta: 'Checking queue depth...' }],
      }), { accepted: true })
      sseBuf = await readUntil('Checking queue depth...', sseBuf)
      assert.ok(sseBuf.includes('event: delta'))

      // A second Foreman-only thread that streams preview text then settles with a non-prefix final answer
      // must emit the full final answer without clipping it against the preview offset.
      const answerRes = await postThread(teammateWritePat, { message: 'Summarize queue health', botId }, randomUUID())
      assert.equal(answerRes.status, 202)
      const answerThread = await answerRes.json() as { threadId: string; eventId: string }
      const answerStreamRes = await callStream(answerThread.threadId, teammateReadPat)
      assert.equal(answerStreamRes.status, 200)
      const answerReader = answerStreamRes.body!.getReader()
      const readAnswerUntil = async (needle: string, buf = ''): Promise<string> => {
        let acc = buf
        const deadline = Date.now() + 5_000
        while (!acc.includes(needle)) {
          if (Date.now() > deadline) throw new Error(`Timed out waiting for ${needle} in answer SSE buffer:\n${acc}`)
          const next = await answerReader.read()
          if (next.done) break
          acc += decoder.decode(next.value, { stream: true })
        }
        return acc
      }
      let answerBuf = await readAnswerUntil('event: snapshot')
      assert.deepEqual(await relayForeman(actor, {
        action: 'stream',
        attemptId: answerThread.eventId,
        chunks: [{ type: 'text-delta', delta: 'Checking all three worker queues right now...' }],
      }), { accepted: true })
      answerBuf = await readAnswerUntil('Checking all three worker queues right now...', answerBuf)
      assert.deepEqual(await relayForeman(actor, {
        action: 'finish',
        attemptId: answerThread.eventId,
        result: { kind: 'answer', text: 'Healthy.' },
      }), { accepted: true })
      answerBuf = await readAnswerUntil('event: done', answerBuf)
      assert.ok(answerBuf.includes('Healthy.'), `expected full settled answer without clipping:\n${answerBuf}`)
      assert.ok(answerBuf.includes('"status":"succeeded"'))
      await answerReader.cancel()

      // 2. POST /api/v1/threads/[runId]/stop: fail-closed auth, scope, cross-user, cross-tenant, and validation checks.
      const callStop = (id: string, options: { token?: string; key?: string; body?: string } = {}) => stopRoute.POST(
        new Request(`http://localhost/mikka/api/v1/threads/${id}/stop`, {
          method: 'POST',
          headers: {
            ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
            'x-mikka-api-version': '1',
            ...(options.key !== undefined ? { 'idempotency-key': options.key } : {}),
            ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
          },
          ...(options.body !== undefined ? { body: options.body } : {}),
        }),
        { params: Promise.resolve({ runId: id }) },
      )

      assert.equal((await callStop(created.threadId)).status, 401)
      assert.equal((await callStop(created.threadId, { token: svcToken })).status, 403)
      assert.equal((await callStop(created.threadId, { token: teammateReadPat })).status, 403)
      assert.equal((await callStop(created.threadId, { token: ownerWritePat })).status, 404, 'teammate cannot stop another user\'s thread')
      assert.equal((await callStop(created.threadId, { token: outsiderWritePat })).status, 404, 'outsider cannot stop cross-tenant thread')
      assert.equal((await callStop('not-a-uuid', { token: teammateWritePat })).status, 404)
      assert.equal((await callStop(created.threadId, { token: teammateWritePat, key: '   ' })).status, 400)
      assert.equal((await callStop(created.threadId, { token: teammateWritePat, body: '{"unexpected":true}' })).status, 400)

      // Active Foreman turn was untouched by all unauthorized/invalid attempts, then stops cleanly on owner's call
      // AND wakes the open Foreman-only SSE stream to emit cancelled + done!
      const stopKey = `cli_stop_${randomUUID()}`
      const stoppedForemanRes = await callStop(created.threadId, { token: teammateWritePat, key: stopKey, body: '{}' })
      assert.equal(stoppedForemanRes.status, 200)
      assert.equal(stoppedForemanRes.headers.get('idempotency-key'), stopKey)
      assert.deepEqual(await stoppedForemanRes.json(), {
        threadId: created.threadId,
        stopped: true,
        alreadyIdle: false,
        stoppedRunIds: [],
        stoppedTurnId: created.eventId,
      })
      sseBuf = await readUntil('event: done', sseBuf)
      assert.ok(sseBuf.includes('"status":"cancelled"'))
      await reader.cancel()

      const { rows: [turnAfterStop] } = await pool.query<{ outcome: string | null }>(
        'SELECT outcome FROM factory_thread_turns WHERE attempt_id=$1',
        [created.eventId],
      )
      assert.equal(turnAfterStop.outcome, 'cancelled')

      // Re-stopping the already-cancelled Foreman thread is idempotent.
      const idleForemanRes = await callStop(created.threadId, { token: teammateWritePat, key: stopKey })
      assert.equal(idleForemanRes.status, 200)
      assert.deepEqual(await idleForemanRes.json(), {
        threadId: created.threadId,
        stopped: false,
        alreadyIdle: true,
        stoppedRunIds: [],
        stoppedTurnId: null,
      })

      // 3. Active queued Worker run stops via canonical requestRunStop when addressed by threadId, then idempotent by runId.
      await pool.query(
        `INSERT INTO agent_runs(id,"userId","agentId","workspaceId","botId",thread_id,status) VALUES($1,$2,$3,$4,$5,$6,'queued')`,
        [queuedRunId, teammate, teammateAgent, team.id, botId, workerThread.id],
      )
      assert.equal((await callStop(workerThread.id, { token: ownerWritePat })).status, 404)
      assert.equal((await callStop(queuedRunId, { token: outsiderWritePat })).status, 404)

      const stoppedWorkerRes = await callStop(workerThread.id, { token: teammateWritePat, key: 'cli_stop_worker_1' })
      assert.equal(stoppedWorkerRes.status, 200)
      assert.deepEqual(await stoppedWorkerRes.json(), {
        threadId: workerThread.id,
        stopped: true,
        alreadyIdle: false,
        stoppedRunIds: [queuedRunId],
        stoppedTurnId: null,
      })
      const { rows: [runAfterStop] } = await pool.query<{ status: string }>(
        'SELECT status FROM agent_runs WHERE id=$1',
        [queuedRunId],
      )
      assert.equal(runAfterStop.status, 'stopped')

      const idleWorkerRes = await callStop(queuedRunId, { token: teammateWritePat, key: 'cli_stop_worker_1' })
      assert.equal(idleWorkerRes.status, 200)
      assert.deepEqual(await idleWorkerRes.json(), {
        threadId: workerThread.id,
        stopped: false,
        alreadyIdle: true,
        stoppedRunIds: [],
        stoppedTurnId: null,
      })

      // 4. Partial chain stop: earlier attempt still `queued` while newer attempt already `failed` must still stop the active attempt.
      await pool.query(
        `INSERT INTO agent_runs(id,"userId","agentId","workspaceId","botId",thread_id,status,"createdAt","continuesRunId") VALUES
          ($1,$3,$4,$5,$6,$7,'queued',now(),NULL),
          ($2,$3,$4,$5,$6,$7,'failed',now()+interval '1 minute',$1)`,
        [partialEarlyRunId, partialLatestRunId, teammate, teammateAgent, team.id, botId, partialThread.id],
      )
      const partialStopRes = await callStop(partialThread.id, { token: teammateWritePat, key: 'cli_stop_partial_1' })
      assert.equal(partialStopRes.status, 200)
      assert.deepEqual(await partialStopRes.json(), {
        threadId: partialThread.id,
        stopped: true,
        alreadyIdle: false,
        stoppedRunIds: [partialEarlyRunId],
        stoppedTurnId: null,
      })

      // 5. Soft-deleted, replaced, and archived-Bot threads all fail closed with 404.
      await pool.query(
        `INSERT INTO agent_runs(id,"userId","agentId","workspaceId","botId",thread_id,status,"deletedAt") VALUES($1,$2,$3,$4,$5,$6,'succeeded',now())`,
        [deletedRunId, teammate, teammateAgent, team.id, botId, deletedThread.id],
      )
      assert.equal((await callStop(deletedThread.id, { token: teammateWritePat })).status, 404)

      await pool.query(
        `INSERT INTO agent_runs(id,"userId","agentId","workspaceId","botId",thread_id,status,"threadReplacedBy") VALUES($1,$2,$3,$4,$5,$6,'succeeded',$7)`,
        [replacedRunId, teammate, teammateAgent, team.id, botId, replacedThread.id, queuedRunId],
      )
      assert.equal((await callStop(replacedThread.id, { token: teammateWritePat })).status, 404)
      assert.equal((await callStop(replacedRunId, { token: teammateWritePat })).status, 404)

      await pool.query(`UPDATE bots SET "archivedAt" = now() WHERE id = $1`, [archivedBotId])
      assert.equal((await callStop(archivedBotThread.id, { token: teammateWritePat })).status, 404, 'archived Bot thread fails closed on stop')
      assert.equal((await callStream(archivedBotThread.id, teammateReadPat)).status, 404, 'archived Bot thread fails closed on stream')
    } finally {
      await pool.query('DELETE FROM factory_thread_turns WHERE owner_id=$1', [teammate])
      await pool.query('DELETE FROM factory_tasks WHERE "userId"=$1', [teammate])
      await pool.query('DELETE FROM device_foremen WHERE device_id=$1', [localDevice])
      await pool.query('DELETE FROM devices WHERE id=$1', [localDevice])
      await pool.query('DELETE FROM agent_runs WHERE id=ANY($1)', [[queuedRunId, deletedRunId, replacedRunId, partialEarlyRunId, partialLatestRunId]])
      await pool.query('DELETE FROM threads WHERE id=ANY($1)', [[workerThread.id, deletedThread.id, replacedThread.id, partialThread.id, archivedBotThread.id]])
      await pool.query('DELETE FROM mikka_workspace_service_identities WHERE id=$1', [serviceId])
    }
  })
})

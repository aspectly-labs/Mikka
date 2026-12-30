// Real isolated PostgreSQL (#2936): a thread's owner deletes and restores it, tags it, seeds an automation from it and
// reads where a fork's context ends; nobody else does, and a deleted thread leaves the thread directory.
import assert from 'node:assert/strict'
import { threadBranchPlacement } from './support/thread-branch-fixture'
import { randomBytes, randomUUID } from 'node:crypto'
import test from 'node:test'
import { tokenWorkspace } from '../lib/tokens/principal'
import { dbUrl, seedAgent, seedIssue, seedRun, seedUser, seedWorkRun, seedWorkspace } from './support/workspace-admin-db'

test('thread lifecycle: delete, restore, tags, automation seed, fork context', { skip: !dbUrl }, async t => {
  const origin = 'http://127.0.0.1:3199'
  const fixtureEnv = { MIKKA_EDITION: 'cloud', BETTER_AUTH_URL: origin, BETTER_AUTH_SECRET: randomBytes(32).toString('hex') }
  const previousEnv = Object.keys(fixtureEnv).map(key => [key, process.env[key]] as const)
  Object.assign(process.env, fixtureEnv)
  t.after(() => {
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  const { Pool } = await import('pg')
  const pool = new Pool({ connectionString: dbUrl, max: 2 })
  const lifecycle = await import('../lib/thread-lifecycle-owner')
  const { forkNote } = await import('../lib/thread-fork-context')
  const { readRunChain } = await import('../lib/threads/read')
  t.after(() => pool.end())

  const owner = await seedUser(pool, 'life-owner')
  const teammate = await seedUser(pool, 'life-teammate')
  const outsider = await seedUser(pool, 'life-outsider')
  const workspace = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }, { userId: teammate, role: 'member' }])
  const elsewhere = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }])
  const agent = await seedAgent(pool, owner)
  const issueId = await seedIssue(pool, owner, workspace.id)
  const { createThread } = await import('../lib/threads/store')
  const { drizzle } = await import('drizzle-orm/node-postgres')
  const work = async (issueId: string) => {
    const { id: threadId } = await createThread(drizzle(pool), { ownerId: owner, workspaceId: workspace.id, issueId })
    return { userId: owner, agentId: agent, workspaceId: workspace.id, issueId, threadId }
  }
  const thread = async (status = 'succeeded') => {
    const input = await work(issueId)
    const root = await seedRun(pool, input)
    const next = await seedRun(pool, { ...input, status })
    await pool.query('UPDATE agent_runs SET "continuesRunId"=$2,"createdAt"=now()+interval \'1 second\' WHERE id=$1', [next, root])
    return { root, next, threadId: input.threadId }
  }
  const actor = (runId: string, ownerId = owner, workspaceId = workspace.id) => [{ id: ownerId, [tokenWorkspace]: workspaceId }, runId] as const
  const deletedAt = async (ids: string[]) => (await pool.query('SELECT id::text,"deletedAt" FROM agent_runs WHERE id=ANY($1::uuid[])', [ids])).rows

  await t.test('the owner deletes every run of the thread; a teammate, an outsider, another workspace and a foreign run cannot', async () => {
    const { root, next, threadId } = await thread()
    assert.equal(await lifecycle.removeThread(...actor(next, teammate)), null)
    assert.equal(await lifecycle.removeThread(...actor(next, outsider)), null)
    assert.equal(await lifecycle.removeThread(...actor(next, owner, elsewhere.id)), null)
    assert.equal(await lifecycle.removeThread(...actor(randomUUID())), null)
    assert.ok((await deletedAt([root, next])).every(row => row.deletedAt === null))
    const deleted = await lifecycle.removeThread(...actor(next))
    assert.ok(deleted && deleted !== 'working')
    assert.equal(deleted.threadId, threadId)
    assert.equal(deleted.restorableUntil!.getTime() - deleted.deletedAt!.getTime(), lifecycle.THREAD_RESTORE_DAYS * 86_400_000)
    assert.ok((await deletedAt([root, next])).every(row => row.deletedAt !== null))
    // Deleting again keeps the first date.
    const again = await lifecycle.removeThread(...actor(root))
    assert.ok(again && again !== 'working')
    assert.equal(again.deletedAt!.getTime(), deleted.deletedAt!.getTime())
  })

  await t.test('a working thread is not deleted', async () => {
    const { root, next } = await thread('running')
    assert.equal(await lifecycle.removeThread(...actor(root)), 'working')
    assert.ok((await deletedAt([root, next])).every(row => row.deletedAt === null))
  })

  await t.test('only the owner restores, and only within 30 days', async () => {
    const { root, next, threadId } = await thread()
    await lifecycle.removeThread(...actor(root))
    assert.equal(await lifecycle.undoRemoveThread(...actor(root, teammate)), null)
    assert.equal(await lifecycle.undoRemoveThread(...actor(root, owner, elsewhere.id)), null)
    assert.deepEqual(await lifecycle.undoRemoveThread(...actor(next)), { threadId, deletedAt: null, restorableUntil: null })
    assert.ok((await deletedAt([root, next])).every(row => row.deletedAt === null))
    await lifecycle.removeThread(...actor(root))
    await pool.query(`UPDATE agent_runs SET "deletedAt"=now()-interval '31 days' WHERE id=ANY($1::uuid[])`, [[root, next]])
    assert.equal(await lifecycle.undoRemoveThread(...actor(root)), null)
    assert.ok((await deletedAt([root, next])).every(row => row.deletedAt !== null))
  })

  await t.test('HTTP lifecycle includes cloud question continuations and preserves legacy responses', async t => {
    const { DELETE, PATCH } = await import('../app/api/threads/[runId]/route')
    const { POST } = await import('../app/api/threads/[runId]/restore/route')
    const { createRequestScope, runRequestScope } = await import('../apps/api/src/context')
    const { auth } = await import('../lib/auth')
    const authContext = await auth.$context
    const ownerSession = await authContext.internalAdapter.createSession(owner)
    const teammateSession = await authContext.internalAdapter.createSession(teammate)
    assert.ok(ownerSession?.token && teammateSession?.token)
    const ownerToken = ownerSession.token
    const send = async (request: Request, handler: () => Promise<Response>) => {
      const scope = createRequestScope(request)
      try { return await runRequestScope(scope, handler) }
      finally { await scope.after.finish() }
    }
    const call = (method: 'POST' | 'DELETE' | 'PATCH', runId: string, token = ownerToken, workspaceId: string = workspace.id, body?: string) => {
      const request = new Request(`${origin}/mikka/api/threads/${runId}${method === 'POST' ? '/restore' : ''}`, {
        method, body, headers: { origin, authorization: `Bearer ${token}`, 'x-mikka-workspace-id': workspaceId },
      })
      return send(request, () => ({ POST, PATCH, DELETE })[method](request, { params: Promise.resolve({ runId }) }))
    }
    const headers = { origin, authorization: `Bearer ${ownerToken}`, 'x-mikka-workspace-id': workspace.id, 'content-type': 'application/json' }
    const { POST: dispatch } = await import('../app/api/desktop/rpc/route')
    const { DESKTOP_RPC_VERSION: version, decode } = await import('../lib/desktop-rpc/wire')
    const rpc = async (name: string, ...args: unknown[]) => {
      const request = new Request(`${origin}/mikka/api/desktop/rpc`, {
        method: 'POST', headers, body: JSON.stringify({ action: name.includes('.') ? name : 'task-runs.' + name, args, version }),
      })
      const response = await send(request, () => dispatch(request))
      const body = await response.json()
      assert.equal(response.status, 200, `${name}: ${body.error?.code}`)
      return decode(body.result)
    }
    await t.test('Desktop RPC honors the removal receipt, undo, row-wise restore and metadata contracts', async () => {
      const { root, next, threadId } = await thread()
      const receipt = randomUUID()
      await pool.query('UPDATE agent_runs SET "dispatchKey"=$2,"dispatchFingerprint"=$2 WHERE id=$1', [root, receipt])
      const removed = await rpc('removeThread', next) as import('../lib/thread-lifecycle-owner').ThreadDeletion
      assert.equal(removed.threadId, threadId)
      assert.ok(removed.deletedAt instanceof Date && removed.restorableUntil instanceof Date)
      assert.deepEqual(await rpc('removeThread', threadId), removed)
      assert.deepEqual((await pool.query('SELECT "dispatchKey","dispatchFingerprint","deletedBy" FROM agent_runs WHERE id=$1', [root])).rows[0],
        { dispatchKey: receipt, dispatchFingerprint: receipt, deletedBy: owner })
      assert.deepEqual(await rpc('restoreThread', threadId), { restored: true })
      assert.deepEqual(await rpc('restoreThread', next), { error: 'restoreExpired' })
      assert.deepEqual(await rpc('restoreThread', randomUUID()), { error: 'runNotFound' })
      const live = { threadId, deletedAt: null, restorableUntil: null }
      assert.deepEqual(await rpc('undoRemoveThread', next), live)
      await rpc('removeThread', root)
      await pool.query(`UPDATE agent_runs SET "deletedAt"=now()-interval '31 days' WHERE id=$1`, [next])
      assert.deepEqual(await rpc('undoRemoveThread', root), live)
      assert.ok((await deletedAt([root, next])).every(row => row.deletedAt === null))
      assert.deepEqual(await rpc('threadTags', next, [' x ', 'X', 'a   b']), { threadId, tags: ['x', 'a b'] })
      assert.deepEqual(await rpc('updateThread', root, {}), { error: 'validationGeneric' })
      assert.deepEqual(await rpc('updateThread', threadId, { taskId: randomUUID() }), { error: 'taskNotFound' })
      assert.deepEqual(await rpc('updateThread', next, { folder: ' Café ', tags: [' x ', 'X', '', 'a   b'] }), { updated: true })
      assert.deepEqual(await rpc('threadTags', threadId), { threadId, tags: ['x', 'X', 'a   b'] })
      assert.deepEqual(await rpc('threadFolder', next), { threadId, folder: 'Café' })
      const other = await seedWorkRun(pool, { userId: owner, agentId: agent, workspaceId: elsewhere.id })
      await pool.query("UPDATE agent_runs SET folder='Elsewhere' WHERE id=$1", [other])
      assert.deepEqual(await rpc('threadAutomationSeed', next), await lifecycle.threadAutomationSeed(...actor(root)))
      assert.deepEqual(await rpc('listThreadFolders'), { folders: ['Café'] })
      assert.deepEqual(await rpc('threadFolder', next, ''), { threadId, folder: null })
      assert.equal((await call('PATCH', next, ownerToken, workspace.id, JSON.stringify({ tags: [' '] }))).status, 400)
      const { sharedThread } = await import('../lib/thread-lifecycle')
      const { url } = await rpc('shareThread', next) as { url: string }
      const token = url.slice('/threads/shared/'.length)
      assert.equal((await sharedThread(token))?.id, root)
      await pool.query('INSERT INTO run_thread_shares(id,"runId","tokenHash","createdBy") VALUES($1,$2,$3,$4)',
        [randomUUID(), root, randomUUID(), teammate])
      assert.deepEqual(await rpc('revokeThreadShare', threadId), { revoked: 1 })
      assert.equal(await sharedThread(token), null)
      assert.deepEqual(await rpc('revokeThreadShare', root), { revoked: 0 })
      assert.equal((await pool.query('SELECT "revokedAt" FROM run_thread_shares WHERE "runId"=$1 AND "createdBy"=$2', [root, teammate])).rows[0].revokedAt, null)
    })

    await t.test('fork and side routes replay exact requests, with conflicts scoped to the selected turn', async () => {
      const { POST: fork } = await import('../app/api/threads/[runId]/fork/route')
      const { POST: side } = await import('../app/api/threads/[runId]/side-threads/route')
      const { root, next } = await thread()
      await threadBranchPlacement(pool, owner, [root, next])
      const messageId = randomUUID()
      await pool.query(`INSERT INTO run_messages(id,"runId","userId",text) VALUES ($1,$2,$3,'Anchor')`, [messageId, next, owner])
      const spawn = (runId: string, path: 'fork' | 'side-threads', body: object) => {
        const request = new Request(`${origin}/mikka/api/threads/${runId}/${path}`, {
          method: 'POST', body: JSON.stringify(body), headers: { ...headers, 'idempotency-key': path + root },
        })
        return send(request, () => (path === 'fork' ? fork : side)(request, { params: Promise.resolve({ runId }) }))
      }
      for (const path of ['fork', 'side-threads'] as const) {
        const body = path === 'fork' ? { mode: 'full' } : { messageId }
        const first = await spawn(root, path, body)
        assert.equal(first.status, 201)
        assert.equal((await (await spawn(root, path, body)).json()).run.id, (await first.json()).run.id)
        const conflict = await spawn(root, path, path === 'fork' ? { mode: 'summary' } : { messageId: null })
        assert.equal(conflict.status, 409)
        assert.deepEqual(await conflict.json(), { error: 'idempotencyKeyConflict' })
        assert.equal((await spawn(next, path, body)).status, 409)
      }
      assert.equal((await spawn(root, 'fork', { idempotencyKey: 'different' })).status, 400)
    })

    const restore = (runId: string, token?: string, workspaceId?: string) => call('POST', runId, token, workspaceId)
    const { root, next, threadId } = await thread()
    await pool.query('UPDATE agent_runs SET "continuesRunId"=NULL,"questionContinuation"=$2 WHERE id=$1', [next, {
      questionId: randomUUID(), originRunId: root, originSessionId: randomUUID(), followUp: 'Continue after the answer', requireSessionResume: true,
    }])
    const deleted = await lifecycle.removeThread(...actor(root))
    assert.ok(deleted && deleted !== 'working')
    assert.equal(deleted.threadId, threadId)
    assert.ok((await deletedAt([root, next])).every(row => row.deletedAt !== null))
    assert.equal((await restore(root, teammateSession.token)).status, 404)
    assert.equal((await restore(root, ownerToken, elsewhere.id)).status, 404)
    assert.ok((await deletedAt([root, next])).every(row => row.deletedAt !== null))
    const restored = await restore(root)
    assert.equal(restored.status, 200)
    assert.deepEqual(await restored.json(), { restored: true })
    assert.ok((await deletedAt([root, next])).every(row => row.deletedAt === null), 'The resumed attempt must come back with the thread')
    const repeated = await restore(root)
    assert.equal(repeated.status, 200)
    assert.deepEqual(await repeated.json(), { restored: false })
    await lifecycle.removeThread(...actor(root))
    await pool.query('UPDATE agent_runs SET "deletedAt"=now()-interval \'31 days\' WHERE id=ANY($1::uuid[])', [[root, next]])
    const expired = await restore(root)
    assert.equal(expired.status, 200)
    assert.deepEqual(await expired.json(), { restored: false })
    assert.ok((await deletedAt([root, next])).every(row => row.deletedAt !== null))
    await pool.query('UPDATE agent_runs SET "deletedAt"=now() WHERE id=$1', [next])
    const partiallyExpired = await restore(root)
    assert.equal(partiallyExpired.status, 200)
    assert.deepEqual(await partiallyExpired.json(), { restored: true })
    const remainingTombstones = new Map((await deletedAt([root, next])).map(row => [row.id, row.deletedAt]))
    assert.ok(remainingTombstones.get(root))
    assert.equal(remainingTombstones.get(next), null)
    for (const patch of [{}, { tags: ['new'], folder: 'move' }])
      assert.equal((await call('PATCH', next, ownerToken, workspace.id, JSON.stringify(patch))).status, 404)

    const unbound = randomUUID()
    await pool.query('INSERT INTO agent_runs (id,"userId","agentId",status,"deletedAt") VALUES ($1,$2,$3,\'succeeded\',now())', [unbound, owner, agent])
    assert.equal((await restore(unbound)).status, 404)
    assert.ok((await deletedAt([unbound]))[0].deletedAt)

    const waitFor = async (check: () => Promise<boolean>, message: string) => {
      for (let i = 0; i < 100; i++) {
        if (await check()) return
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      throw new Error(message)
    }
    const waitForAdvisoryWaiter = (lockedIssueId: string) => waitFor(async () =>
      Boolean((await pool.query(`WITH k AS (SELECT hashtextextended($1,0) AS v), parts AS (
          SELECT (v>>32)::int AS hi,(v-((v>>32)<<32)) AS low FROM k
        ) SELECT 1 FROM parts WHERE EXISTS (
          SELECT 1 FROM pg_locks WHERE database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND locktype='advisory' AND NOT granted
            AND classid=parts.hi AND objid=CASE WHEN low>=2147483648 THEN (low-4294967296)::int ELSE low::int END
        )`, [JSON.stringify(['task-thread', owner, lockedIssueId])])).rowCount),
      'The lifecycle write skipped the dispatch fence')
    const whileBlocked = async <T>(task: string, write: () => Promise<T>, change: (client: import('pg').PoolClient) => Promise<unknown>) => {
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        for (const kind of ['task-thread', 'dispatch-issue'])
          await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [JSON.stringify([kind, owner, task])])
        const pending = write()
        await waitForAdvisoryWaiter(task)
        await change(client)
        await client.query('COMMIT')
        return pending
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      } finally { client.release() }
    }

    await t.test('the issued machine command resolves the real task and refuses stale moves after a retarget', async () => {
      const input = await work(issueId)
      const { threadId } = input
      const run = await seedRun(pool, { ...input, status: 'queued' })
      const from = randomUUID(), to = randomUUID(), repo = randomUUID()
      await pool.query(`INSERT INTO devices (id,"ownerId",name) VALUES ($1,$3,'from'),($2,$3,'to')`, [from, to, owner])
      await pool.query(`INSERT INTO device_repos (id,"deviceId","userId","repoPath","remoteUrl") VALUES ($1,$2,$3,'test','https://github.com/acme/test.git')`, [repo, from, owner])
      await pool.query('UPDATE agent_runs SET "deviceId"=$2,"deviceRepoId"=$3 WHERE id=$1', [run, from, repo])
      const move = (task: string | null, deviceId: string) => rpc('agents.moveThreadToTarget', task, threadId, { deviceId })
      assert.equal(await move(issueId, 'cloud'), null)
      assert.equal(await move(null, to), true)
      const other = await seedIssue(pool, owner, workspace.id)
      const result = await whileBlocked(issueId, () => move(null, from), async client => {
        await client.query('UPDATE agent_runs SET "issueId"=$2 WHERE id=$1', [run, other])
        await client.query('UPDATE threads SET issue_id=$2 WHERE id=$1', [threadId, other])
      })
      assert.equal(result, null)
      assert.equal(await move(issueId, from), null)
      assert.equal((await pool.query('SELECT "deviceId" FROM agent_runs WHERE id=$1', [run])).rows[0].deviceId, to)
      assert.equal(await move(other, from), true)
    })

    await t.test('a revoked parent grant hides content and blocks pending writes, but the creator can still revoke a link', async () => {
      const task = await seedIssue(pool, teammate, workspace.id)
      const input = await work(task)
      const run = await seedRun(pool, input)
      await pool.query("UPDATE resource_access_policies SET visibility='private' WHERE kind='task' AND id=$1", [task])
      await pool.query(`INSERT INTO resource_access_grants ("resourceKind","resourceId","subjectKind","subjectId",capabilities)
        VALUES ('task',$1,'account',$2,'{canReadContent}')`, [task, owner])
      assert.deepEqual(await rpc('threadFolder', run, 'Private'), { threadId: input.threadId, folder: 'Private' })
      assert.deepEqual(await rpc('updateThread', run, { taskId: null }), { error: 'taskNotFound' })
      assert.ok((await rpc('shareThread', run) as { url: string }).url)
      const pending = await whileBlocked(task, () => rpc('shareThread', run), client =>
        client.query(`DELETE FROM resource_access_grants WHERE "resourceKind"='task' AND "resourceId"=$1 AND "subjectId"=$2`, [task, owner]))
      assert.deepEqual(pending, { error: 'runNotFound' })
      for (const name of ['shareThread', 'threadTags', 'threadFolder', 'threadAutomationSeed', 'removeThread', 'restoreThread', 'undoRemoveThread'])
        assert.deepEqual(await rpc(name, run), { error: 'runNotFound' }, name)
      assert.deepEqual(await rpc('listThreadFolders'), { folders: [] })
      assert.equal(await rpc('agents.moveThreadToTarget', null, run, { deviceId: 'cloud' }), null)
      assert.equal((await call('PATCH', run, ownerToken, workspace.id, '{"folder":"Changed"}')).status, 404)
      assert.equal((await call('DELETE', run)).status, 404)
      assert.equal((await restore(run)).status, 404)
      const { threadToAutomation, spawnThread } = await import('../lib/thread-lifecycle')
      assert.equal(await threadToAutomation(...actor(run), {}), null)
      assert.equal(await spawnThread(...actor(run), { relation: 'fork' }), null)
      assert.deepEqual(await rpc('revokeThreadShare', run), { revoked: 1 })
    })

    await t.test('DELETE tombstones the question attempt and clears its dispatch receipt', async () => {
      const { latestTaskRun } = await import('../lib/thread-dispatch')
      const task = await seedIssue(pool, owner, workspace.id)
      const input = await work(task)
      const parent = await seedRun(pool, input)
      const questionAttempt = await seedRun(pool, { ...input, status: 'running' })
      await pool.query('UPDATE agent_runs SET "questionContinuation"=$2,"dispatchKey"=$3,"dispatchFingerprint"=$4 WHERE id=$1',
        [questionAttempt, { originRunId: parent, questionId: randomUUID(), originSessionId: randomUUID(), followUp: 'Continue after the answer', requireSessionResume: true }, randomUUID(), 'a'.repeat(64)])
      assert.equal((await call('DELETE', parent, teammateSession.token)).status, 404)
      assert.equal((await call('DELETE', parent, ownerToken, elsewhere.id)).status, 404)
      assert.ok((await deletedAt([parent, questionAttempt])).every(row => row.deletedAt === null))
      const later = await seedRun(pool, input)
      await pool.query('UPDATE agent_runs SET "continuesRunId"=$2 WHERE id=$1', [later, questionAttempt])
      const removed = await call('DELETE', parent)
      assert.equal(removed.status, 200)
      assert.deepEqual(await removed.json(), { deleted: true, recoveryDays: 30 })
      assert.ok((await deletedAt([parent, questionAttempt])).every(row => row.deletedAt !== null), 'DELETE must tombstone the question attempt')
      assert.ok((await deletedAt([later]))[0].deletedAt, 'A committed continuation must also be tombstoned')
      const { rows: [attempt] } = await pool.query('SELECT status,"dispatchKey","dispatchFingerprint" FROM agent_runs WHERE id=$1', [questionAttempt])
      assert.deepEqual(attempt, { status: 'running', dispatchKey: null, dispatchFingerprint: null })
      assert.equal(await latestTaskRun(pool, owner, task), null)
      assert.equal((await call('DELETE', parent)).status, 404)
    })

    await t.test('DELETE waits for the dispatch fence before selecting the chain', async () => {
      const task = await seedIssue(pool, owner, workspace.id)
      const input = await work(task)
      const parent = await seedRun(pool, input)
      const inFlight = await seedRun(pool, { ...input, threadId: null })
      const removed = await whileBlocked(task, () => call('DELETE', parent), client =>
        client.query('UPDATE agent_runs SET "continuesRunId"=$2,thread_id=$3 WHERE id=$1', [inFlight, parent, input.threadId]))
      assert.equal(removed.status, 200)
      assert.ok((await deletedAt([parent, inFlight])).every(row => row.deletedAt !== null),
        'the chain snapshot must start after the in-flight continuation commits')
    })

    await t.test('Desktop removal sees work admitted while waiting for the task lock', async () => {
      const { root, next } = await thread()
      const removal = await whileBlocked(issueId, () => rpc('removeThread', root), client =>
        client.query(`UPDATE agent_runs SET status='queued' WHERE id=$1`, [next]))
      assert.deepEqual(removal, { error: 'threadWorking' })
      assert.ok((await deletedAt([root, next])).every(row => !row.deletedAt))
    })

    await t.test('standalone removal waits on the Thread and keeps original admission through REST recovery', async () => {
      const key = 'standalone:' + randomUUID()
      const run = await seedWorkRun(pool, { userId: owner, agentId: agent, workspaceId: workspace.id, dispatchKey: key, dispatchFingerprint: key })
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        const { rows: [locked] } = await client.query(`SELECT pg_backend_pid() AS pid FROM threads
          WHERE id=(SELECT thread_id FROM agent_runs WHERE id=$1) FOR UPDATE`, [run])
        const removal = rpc('removeThread', run)
        await waitFor(async () => !!(await pool.query('SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [locked.pid])).rowCount,
          'Standalone removal skipped the continuation lock')
        await client.query(`UPDATE agent_runs SET status='running' WHERE id=$1`, [run])
        await client.query('COMMIT')
        assert.deepEqual(await removal, { error: 'threadWorking' })
      } finally { await client.query('ROLLBACK'); client.release() }
      assert.equal((await call('DELETE', run)).status, 200)
      assert.deepEqual(await rpc('restoreThread', run), { restored: true })
      assert.deepEqual((await pool.query('SELECT status,"dispatchKey","dispatchFingerprint" FROM agent_runs WHERE id=$1', [run])).rows[0],
        { status: 'running', dispatchKey: key, dispatchFingerprint: key })
    })

    await t.test('DELETE does not follow a concurrently retargeted thread', async () => {
      const { root, next } = await thread()
      const movedTo = await seedIssue(pool, owner, workspace.id)
      const removed = await whileBlocked(issueId, () => call('DELETE', root), client =>
        client.query('UPDATE agent_runs SET "issueId"=$2 WHERE id=ANY($1::uuid[])', [[root, next], movedTo]))
      assert.equal(removed.status, 404)
      assert.ok((await deletedAt([root, next])).every(row => row.deletedAt === null))
    })
  })

  await t.test('a deleted thread leaves the thread directory and comes back when restored', async () => {
    const { conversationDirectory } = await import('../lib/conversation-directory')
    const { root } = await thread()
    const listed = async () => (await conversationDirectory(pool, owner, workspace.id, {})).items.some((item: { id: string }) => item.id === root)
    assert.equal(await listed(), true)
    await lifecycle.removeThread(...actor(root))
    assert.equal(await listed(), false)
    await lifecycle.undoRemoveThread(...actor(root))
    assert.equal(await listed(), true)
  })

  await t.test('tags are normalized, live on the root, and only the owner reads or writes them', async () => {
    assert.deepEqual(lifecycle.normalizeThreadTags([' bug ', 'Bug', 'ui  polish', '']), ['bug', 'ui polish'])
    assert.equal(lifecycle.normalizeThreadTags(['x'.repeat(61)]), null)
    assert.equal(lifecycle.normalizeThreadTags(Array.from({ length: 21 }, (_, i) => `t${i}`)), null)
    assert.equal(lifecycle.normalizeThreadTags('bug'), null)
    assert.equal(lifecycle.normalizeThreadTags([1]), null)
    const { root, next, threadId } = await thread()
    assert.equal(await lifecycle.threadMetadata(...actor(next, teammate), { tags: ['x'] }), null)
    assert.equal(await lifecycle.threadMetadata(...actor(next, owner, elsewhere.id), { tags: ['x'] }), null)
    assert.equal(await lifecycle.threadMetadata(...actor(randomUUID()), { tags: ['x'] }), null)
    assert.deepEqual(await lifecycle.threadMetadata(...actor(next), {}), { thread_id: threadId, tags: null, folder: null })
    assert.deepEqual((await lifecycle.threadMetadata(...actor(next), { tags: ['bug', 'ui'] }))?.tags, ['bug', 'ui'])
    const { rows } = await pool.query('SELECT id::text,tags FROM agent_runs WHERE id=ANY($1::uuid[])', [[root, next]])
    assert.deepEqual(Object.fromEntries(rows.map(row => [row.id, row.tags])), { [root]: ['bug', 'ui'], [next]: null })
    assert.equal(await lifecycle.threadMetadata(...actor(root, teammate), {}), null)
  })

  await t.test('an automation seed sends every run to the thread; a thread with no task has none', async () => {
    const { root, next } = await thread()
    await pool.query(`UPDATE agent_runs SET title='Nightly triage',"titleSource"='manual',prompt='brief: Sort the new bug reports.',"promptTaskStart"=7,"promptTaskLength"=25 WHERE id=$1`, [root])
    assert.deepEqual(await lifecycle.threadAutomationSeed(...actor(next)), { singleThreadId: root, title: 'Nightly triage', prompt: 'Sort the new bug reports.' })
    assert.equal(await lifecycle.threadAutomationSeed(...actor(next, teammate)), null)
    assert.equal(await lifecycle.threadAutomationSeed(...actor(next, owner, elsewhere.id)), null)
    const loose = await seedWorkRun(pool, { userId: owner, agentId: agent, workspaceId: workspace.id })
    assert.equal(await lifecycle.threadAutomationSeed(...actor(loose)), 'noTask')
    await lifecycle.removeThread(...actor(loose))
    assert.equal(await lifecycle.threadAutomationSeed(...actor(loose)), null)
  })

  await t.test('a fork carries the thread up to the chosen message, and only the owner\'s chain', async () => {
    const { root, next } = await thread()
    await pool.query(`UPDATE agent_runs SET prompt='Fix the loading skeleton.' WHERE id=$1`, [root])
    const chunk = (runId: string, seq: number, value: object) => pool.query('INSERT INTO run_chunks (id,"runId",seq,chunk,"createdAt") VALUES ($1,$2,$3,$4,now()+make_interval(secs => $5))', [randomUUID(), runId, seq, JSON.stringify(value), seq])
    await chunk(root, 1, { type: 'text-delta', id: 'a', delta: 'The snapshot is stale.' })
    await chunk(root, 2, { type: 'tool-input-available', toolCallId: 'c1', toolName: 'Bash', input: { command: 'pnpm test -u' } })
    await chunk(next, 1, { type: 'text-delta', id: 'b', delta: 'Opened the PR.' })
    await chunk(next, 2, { type: 'text-delta', id: 'c', delta: 'Checks are green.' })
    await pool.query(`INSERT INTO run_messages (id,"runId","userId",text,origin,"createdAt") VALUES ($1,$2,$3,'Now open a PR.','owner',now()+interval '30 seconds')`, [randomUUID(), next, owner])
    await pool.query(`UPDATE agent_runs SET report='{"summary":"Updated the snapshot."}' WHERE id=$1`, [root])
    const chain = (await readRunChain(pool, owner, next))!
    const full = await forkNote(pool, owner, chain, { runId: next, itemId: 'text:b' }, 'full', 'Try a CSS-only skeleton instead.')
    assert.ok(full)
    assert.equal(full.sourceRunId, next)
    assert.match(full.note, /Fix the loading skeleton\./)
    assert.match(full.note, /Agent: The snapshot is stale\./)
    assert.match(full.note, /Tools: Bash pnpm test -u/)
    assert.match(full.note, /Agent: Opened the PR\./)
    assert.doesNotMatch(full.note, /Checks are green/)
    assert.match(full.note, /What to do now:\nTry a CSS-only skeleton instead\.$/)
    const summary = await forkNote(pool, owner, chain, { runId: root }, 'summary', 'Go on.')
    assert.ok(summary)
    assert.equal(summary.sourceRunId, root)
    assert.match(summary.note, /Run 1: succeeded\nSummary: Updated the snapshot\./)
    assert.doesNotMatch(summary.note, /Run 2/)
    assert.equal(await forkNote(pool, owner, chain, { runId: next, itemId: 'text:missing' }, 'full', 'x'), null)
    assert.equal(await forkNote(pool, owner, chain, { runId: randomUUID() }, 'full', 'x'), null)
    // A teammate's read of the same ids finds nothing.
    assert.equal(await forkNote(pool, teammate, chain, { runId: next }, 'full', 'x'), null)
  })
})

test('bulk deletion is atomic, audited, scoped by owner and workspace, and safe to retry', { skip: !dbUrl }, async t => {
  const { Pool } = await import('pg')
  const pool = new Pool({ connectionString: dbUrl })
  t.after(() => pool.end())
  const { deleteOwnedWorkspaceThreads } = await import('../lib/settings/delete-threads')
  const user = await seedUser(pool, 'bulk-owner'), other = await seedUser(pool, 'bulk-member')
  const ws = await seedWorkspace(pool, user, [{ userId: user, role: 'admin' }, { userId: other, role: 'member' }])
  const elsewhere = await seedWorkspace(pool, user, [{ userId: user, role: 'admin' }])
  const agent = await seedAgent(pool, user), otherAgent = await seedAgent(pool, other)
  const run = async (owner: string, workspaceId: string, status: string) => seedWorkRun(pool, {
    userId: owner, agentId: owner === user ? agent : otherAgent, workspaceId, issueId: await seedIssue(pool, owner, workspaceId), status,
  })
  const completed = await run(user, ws.id, 'succeeded'), running = await run(user, ws.id, 'running')
  const foreign = [await run(other, ws.id, 'succeeded'), await run(user, elsewhere.id, 'succeeded')]
  assert.deepEqual(await deleteOwnedWorkspaceThreads(user, ws.id), { error: 'threadWorking' })
  await pool.query("UPDATE agent_runs SET status='succeeded' WHERE id=$1", [running])
  assert.equal((await deleteOwnedWorkspaceThreads(user, ws.id)).deleted, 2)
  assert.equal((await deleteOwnedWorkspaceThreads(user, ws.id)).deleted, 0)
  const { rows } = await pool.query('SELECT id FROM agent_runs WHERE id=ANY($1::uuid[]) AND "deletedAt" IS NOT NULL', [[completed, running, ...foreign]])
  assert.deepEqual(rows.map(row => row.id).sort(), [completed, running].sort())
  assert.equal((await pool.query('SELECT 1 FROM workspace_audit_events WHERE "workspaceId"=$1 AND action=$2', [ws.id, 'thread.bulk_deleted'])).rowCount, 1)
})

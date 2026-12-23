// Real isolated PostgreSQL (#2936): a thread's owner deletes and restores it, tags it, seeds an automation from it and
// reads where a fork's context ends; nobody else does, and a deleted thread leaves the thread directory.
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import test from 'node:test'
import { dbUrl, seedAgent, seedIssue, seedRun, seedUser, seedWorkspace } from './support/workspace-admin-db'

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
  const { readRunChain } = await import('../lib/run-chain')
  t.after(() => pool.end())

  const owner = await seedUser(pool, 'life-owner')
  const teammate = await seedUser(pool, 'life-teammate')
  const outsider = await seedUser(pool, 'life-outsider')
  const workspace = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }, { userId: teammate, role: 'member' }])
  const elsewhere = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }])
  const agent = await seedAgent(pool, owner)
  const issueId = await seedIssue(pool, owner, workspace.id)
  const thread = async (status = 'succeeded') => {
    const root = await seedRun(pool, { userId: owner, agentId: agent, workspaceId: workspace.id, issueId, status: 'succeeded' })
    const next = await seedRun(pool, { userId: owner, agentId: agent, workspaceId: workspace.id, issueId, status })
    await pool.query('UPDATE agent_runs SET "continuesRunId"=$2,"createdAt"=now()+interval \'1 second\' WHERE id=$1', [next, root])
    return { root, next }
  }
  const actor = (runId: string, ownerId = owner, workspaceId = workspace.id) => ({ ownerId, workspaceId, runId })
  const deletedAt = async (ids: string[]) => (await pool.query('SELECT id::text,"deletedAt" FROM agent_runs WHERE id=ANY($1::uuid[])', [ids])).rows

  const saveVersion = async (root: string, anchor: string, result: string | null) => {
    const id = randomUUID()
    await pool.query(`INSERT INTO thread_reply_versions
      (id,"userId","workspaceId","rootRunId","anchorRunId","admissionRunId","anchorKey",operation,"originalText",text,"executionNote","sourceEventId","resultRunId")
      VALUES ($1,$2,$3,$4,$5,$5,'answer','rerun','Original','Version','Version',$6,$7)`,
    [id,owner,workspace.id,root,anchor,randomUUID(),result])
    return id
  }
  const persistedThread = async (taskId: string | null) => {
    const { drizzle } = await import('drizzle-orm/node-postgres')
    const { createThread } = await import('../lib/threads/store')
    return createThread(drizzle(pool), { ownerId: owner, workspaceId: workspace.id, issueId: taskId })
  }

  await t.test('the actual reply version action reads a deeply persisted same-Task history', async () => {
    const { getThreadReplyVersions } = await import('../app/actions/agents')
    const { actAs } = await import('../lib/acting-user')
    const { tokenWorkspace } = await import('../lib/tokens/principal')
    const taskId = await seedIssue(pool, owner, workspace.id, { registered: true })
    const work = await persistedThread(taskId)
    const ids = Array.from({ length: 70 }, () => randomUUID())
    await pool.query(`INSERT INTO agent_runs(id,"userId","agentId","workspaceId","issueId",thread_id,status,"continuesRunId","lastReply","createdAt")
      SELECT step.id,$1,$2,$3,$4,$5,'succeeded',lag(step.id) OVER (ORDER BY step.ordinal),
        'Archived answer',now()+step.ordinal*interval '1 second'
      FROM unnest($6::uuid[]) WITH ORDINALITY step(id,ordinal)`,
    [owner,agent,workspace.id,taskId,work.id,ids])
    const root = ids[0]!, anchor = ids[1]!, result = ids[2]!, latest = ids.at(-1)!
    const version = await saveVersion(root, anchor, result)
    await assert.rejects(() => readRunChain(pool, owner, latest), /runChainDepthExceeded/)
    const asOwner = () => ({ id: owner, [tokenWorkspace]: workspace.id })
    const rows = await actAs(asOwner(), () => getThreadReplyVersions(taskId, latest))
    assert.deepEqual(rows, [{ id: version, anchorRunId: anchor, anchorKey: 'answer', originalText: 'Original',
      text: 'Version', resultRunId: result, output: 'Archived answer', pullRequest: null,
      originalOutput: 'Original', originalPullRequest: null }])
    assert.deepEqual(await actAs(asOwner(), () => getThreadReplyVersions(taskId, root)), rows)
  })

  await t.test('partial reply backfill in either direction uses the existing exact reader', async () => {
    const { readReplyVersions } = await import('../lib/thread-reply-versions')
    const { readBoundReplyHistoryRoot } = await import('../lib/tenant-data/thread-reply-history-root')
    const { root, next } = await thread()
    const work = await persistedThread(issueId)
    const pin = { workspaceId: workspace.id, issueId }
    const version = await saveVersion(root, root, next)
    const legacy = await readReplyVersions(pool, owner, root)
    assert.deepEqual(legacy.map(item => item.id), [version])
    for (const bound of [root,next]) {
      await pool.query('UPDATE agent_runs SET thread_id=CASE WHEN id=$2 THEN $3::uuid END WHERE id=ANY($1::uuid[])', [[root,next],bound,work.id])
      assert.deepEqual(await readBoundReplyHistoryRoot(pool, { ...pin, ownerId: owner, runId: bound }), { rootRunId: null })
      for (const selected of [root,next]) assert.deepEqual(await readReplyVersions(pool, owner, selected, pin), legacy)
    }
  })

  await t.test('a differing persisted Thread Task keeps reply history on the compatibility reader', async () => {
    const { readReplyVersions } = await import('../lib/thread-reply-versions')
    const { readBoundReplyHistoryRoot } = await import('../lib/tenant-data/thread-reply-history-root')
    const { root, next } = await thread()
    const olderTask = await seedIssue(pool, owner, workspace.id)
    const taskFreeThread = await persistedThread(null)
    const olderTaskThread = await persistedThread(olderTask)
    const matching = await persistedThread(issueId)
    const pin = { workspaceId: workspace.id, issueId }
    const version = await saveVersion(root, root, next)
    const baseline = await readReplyVersions(pool, owner, next)
    assert.deepEqual(baseline.map(item => item.id), [version])
    for (const work of [taskFreeThread,olderTaskThread,matching]) {
      await pool.query('UPDATE agent_runs SET thread_id=$2 WHERE id=ANY($1::uuid[])', [[root,next],work.id])
      assert.deepEqual(await readBoundReplyHistoryRoot(pool, { ...pin, ownerId: owner, runId: next }),
        { rootRunId: work === matching ? root : null })
      assert.deepEqual(await readReplyVersions(pool, owner, next, pin), baseline)
    }
  })

  await t.test('two Task scopes on one durable Thread retain their own exact reply roots', async () => {
    const { readReplyVersions } = await import('../lib/thread-reply-versions')
    const { readBoundReplyHistoryRoot } = await import('../lib/tenant-data/thread-reply-history-root')
    const work = await persistedThread(issueId)
    const other = await seedIssue(pool, owner, workspace.id)
    const runs = await Promise.all([issueId,other].map(taskId =>
      seedRun(pool, { userId: owner, agentId: agent, workspaceId: workspace.id, issueId: taskId })))
    await pool.query('UPDATE agent_runs SET thread_id=$2 WHERE id=ANY($1::uuid[])', [runs,work.id])
    const versions = await Promise.all(runs.map(runId => saveVersion(runId,runId,null)))
    for (const [index,taskId] of [issueId,other].entries()) {
      const runId = runs[index]!, pin = { workspaceId: workspace.id, issueId: taskId }
      assert.deepEqual(await readBoundReplyHistoryRoot(pool, { ...pin, ownerId: owner, runId }), { rootRunId: null })
      assert.deepEqual((await readReplyVersions(pool, owner, runId, pin)).map(item => item.id), [versions[index]])
    }
  })

  await t.test('reply lookup keeps the admitted Task even when a Run later becomes Task-free', async () => {
    const { readReplyVersions } = await import('../lib/thread-reply-versions')
    const taskId = await seedIssue(pool, owner, workspace.id)
    const work = await persistedThread(taskId)
    const root = await seedRun(pool, { userId: owner, agentId: agent, workspaceId: workspace.id, issueId: taskId })
    await pool.query('UPDATE agent_runs SET thread_id=$2 WHERE id=$1', [root,work.id])
    const version = await saveVersion(root, root, null)
    const attached = { workspaceId: workspace.id, issueId: taskId }
    const taskFree = { workspaceId: workspace.id, issueId: null }
    const initial = await readReplyVersions(pool, owner, root, attached)
    assert.deepEqual(initial.map(item => item.id), [version])
    await assert.rejects(readReplyVersions(pool, owner, root, taskFree), { code: 'runNotFound' })
    assert.equal((await pool.query('DELETE FROM issues WHERE id=$1 AND "userId"=$2 AND "workspaceId"=$3',
      [taskId,owner,workspace.id])).rowCount, 1)
    await assert.rejects(readReplyVersions(pool, owner, root, attached), { code: 'runNotFound' })
    assert.deepEqual(await readReplyVersions(pool, owner, root, taskFree), initial)
  })

  await t.test('the owner deletes every run of the thread; a teammate, an outsider, another workspace and a foreign run cannot', async () => {
    const { root, next } = await thread()
    assert.equal(await lifecycle.deleteThread(pool, actor(next, teammate)), null)
    assert.equal(await lifecycle.deleteThread(pool, actor(next, outsider)), null)
    assert.equal(await lifecycle.deleteThread(pool, actor(next, owner, elsewhere.id)), null)
    assert.equal(await lifecycle.deleteThread(pool, actor(randomUUID())), null)
    assert.ok((await deletedAt([root, next])).every(row => row.deletedAt === null))
    const deleted = await lifecycle.deleteThread(pool, actor(next))
    assert.ok(deleted && deleted !== 'working')
    assert.equal(deleted.threadId, root)
    assert.equal(deleted.restorableUntil!.getTime() - deleted.deletedAt!.getTime(), lifecycle.THREAD_RESTORE_DAYS * 86_400_000)
    assert.ok((await deletedAt([root, next])).every(row => row.deletedAt !== null))
    // Deleting again keeps the first date.
    const again = await lifecycle.deleteThread(pool, actor(root))
    assert.ok(again && again !== 'working')
    assert.equal(again.deletedAt!.getTime(), deleted.deletedAt!.getTime())
  })

  await t.test('a working thread is not deleted', async () => {
    const { root, next } = await thread('running')
    assert.equal(await lifecycle.deleteThread(pool, actor(root)), 'working')
    assert.ok((await deletedAt([root, next])).every(row => row.deletedAt === null))
  })

  await t.test('only the owner restores, and only within 30 days', async () => {
    const { root, next } = await thread()
    await lifecycle.deleteThread(pool, actor(root))
    assert.equal(await lifecycle.restoreThread(pool, actor(root, teammate)), null)
    assert.equal(await lifecycle.restoreThread(pool, actor(root, owner, elsewhere.id)), null)
    assert.deepEqual(await lifecycle.restoreThread(pool, actor(next)), { threadId: root, deletedAt: null, restorableUntil: null })
    assert.ok((await deletedAt([root, next])).every(row => row.deletedAt === null))
    await lifecycle.deleteThread(pool, actor(root))
    await pool.query(`UPDATE agent_runs SET "deletedAt"=now()-interval '31 days' WHERE id=ANY($1::uuid[])`, [[root, next]])
    assert.equal(await lifecycle.restoreThread(pool, actor(root)), null)
    assert.ok((await deletedAt([root, next])).every(row => row.deletedAt !== null))
  })

  await t.test('HTTP lifecycle includes cloud question continuations and preserves legacy responses', async t => {
    const { DELETE } = await import('../app/api/threads/[runId]/route')
    const { POST } = await import('../app/api/threads/[runId]/restore/route')
    const { createRequestScope, runRequestScope } = await import('../apps/api/src/context')
    const { auth } = await import('../lib/auth')
    const authContext = await auth.$context
    const ownerSession = await authContext.internalAdapter.createSession(owner)
    const teammateSession = await authContext.internalAdapter.createSession(teammate)
    assert.ok(ownerSession?.token && teammateSession?.token)
    const ownerToken = ownerSession.token
    const call = async (method: 'POST' | 'DELETE', runId: string, token = ownerToken, workspaceId: string = workspace.id) => {
      const request = new Request(`${origin}/mikka/api/threads/${runId}${method === 'POST' ? '/restore' : ''}`, {
        method, headers: { origin, authorization: `Bearer ${token}`, 'x-mikka-workspace-id': workspaceId },
      })
      const scope = createRequestScope(request)
      const handler = method === 'POST' ? POST : DELETE
      try { return await runRequestScope(scope, () => handler(request, { params: Promise.resolve({ runId }) })) }
      finally { await scope.after.finish() }
    }
    const restore = (runId: string, token?: string, workspaceId?: string) => call('POST', runId, token, workspaceId)
    const { root, next } = await thread()
    await pool.query('UPDATE agent_runs SET "continuesRunId"=NULL,"questionContinuation"=$2 WHERE id=$1', [next, {
      questionId: randomUUID(), originRunId: root, originSessionId: randomUUID(), followUp: 'Continue after the answer', requireSessionResume: true,
    }])
    const deleted = await lifecycle.deleteThread(pool, actor(root))
    assert.ok(deleted && deleted !== 'working')
    assert.equal(deleted.threadId, root)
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
    await lifecycle.deleteThread(pool, actor(root))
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
      'DELETE did not wait for the thread dispatch fence')
    const holdThreadLocks = async (lockedIssueId: string) => {
      const client = await pool.connect()
      await client.query('BEGIN')
      for (const kind of ['task-thread', 'dispatch-issue'])
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [JSON.stringify([kind, owner, lockedIssueId])])
      let held = true
      return async () => {
        if (!held) return
        held = false
        await client.query('ROLLBACK')
        client.release()
      }
    }

    await t.test('DELETE tombstones the question attempt and clears its dispatch receipt', async () => {
      const { latestTaskRun } = await import('../lib/thread-dispatch')
      const task = await seedIssue(pool, owner, workspace.id)
      const input = { userId: owner, agentId: agent, workspaceId: workspace.id, issueId: task }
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
      const input = { userId: owner, agentId: agent, workspaceId: workspace.id, issueId: task }
      const parent = await seedRun(pool, input)
      const release = await holdThreadLocks(task)
      const inFlight = await seedRun(pool, input)
      try {
        const removing = call('DELETE', parent)
        await waitForAdvisoryWaiter(task)
        await pool.query('UPDATE agent_runs SET "continuesRunId"=$2 WHERE id=$1', [inFlight, parent])
        await release()
        const removed = await removing
        assert.equal(removed.status, 200)
        assert.ok((await deletedAt([parent, inFlight])).every(row => row.deletedAt !== null),
          'the chain snapshot must start after the in-flight continuation commits')
      } finally { await release() }
    })

    await t.test('DELETE does not follow a concurrently retargeted thread', async () => {
      const { root, next } = await thread()
      const movedTo = await seedIssue(pool, owner, workspace.id)
      const release = await holdThreadLocks(issueId)
      try {
        const removing = call('DELETE', root)
        await waitForAdvisoryWaiter(issueId)
        await pool.query('UPDATE agent_runs SET "issueId"=$2 WHERE id=ANY($1::uuid[])', [[root, next], movedTo])
        await release()
        assert.equal((await removing).status, 404)
        assert.ok((await deletedAt([root, next])).every(row => row.deletedAt === null))
      } finally { await release() }
    })
  })

  await t.test('a deleted thread leaves the thread directory and comes back when restored', async () => {
    const { conversationDirectory } = await import('../lib/conversation-directory')
    const { root } = await thread()
    const listed = async () => (await conversationDirectory(pool, owner, workspace.id, {})).items.some((item: { id: string }) => item.id === root)
    assert.equal(await listed(), true)
    await lifecycle.deleteThread(pool, actor(root))
    assert.equal(await listed(), false)
    await lifecycle.restoreThread(pool, actor(root))
    assert.equal(await listed(), true)
  })

  await t.test('tags are normalized, live on the root, and only the owner reads or writes them', async () => {
    assert.deepEqual(lifecycle.normalizeThreadTags([' bug ', 'Bug', 'ui  polish', '']), ['bug', 'ui polish'])
    assert.equal(lifecycle.normalizeThreadTags(['x'.repeat(lifecycle.THREAD_TAG_LENGTH + 1)]), null)
    assert.equal(lifecycle.normalizeThreadTags(Array.from({ length: lifecycle.THREAD_TAG_MAX + 1 }, (_, i) => `t${i}`)), null)
    assert.equal(lifecycle.normalizeThreadTags('bug'), null)
    assert.equal(lifecycle.normalizeThreadTags([1]), null)
    const { root, next } = await thread()
    assert.equal(await lifecycle.threadTags(pool, actor(next, teammate), ['x']), null)
    assert.equal(await lifecycle.threadTags(pool, actor(next, owner, elsewhere.id), ['x']), null)
    assert.equal(await lifecycle.threadTags(pool, actor(randomUUID()), ['x']), null)
    assert.deepEqual(await lifecycle.threadTags(pool, actor(next)), { threadId: root, tags: [] })
    assert.deepEqual(await lifecycle.threadTags(pool, actor(next), ['bug', 'ui']), { threadId: root, tags: ['bug', 'ui'] })
    const { rows } = await pool.query('SELECT id::text,tags FROM agent_runs WHERE id=ANY($1::uuid[])', [[root, next]])
    assert.deepEqual(Object.fromEntries(rows.map(row => [row.id, row.tags])), { [root]: ['bug', 'ui'], [next]: null })
    assert.equal(await lifecycle.threadTags(pool, actor(root, teammate)), null)
  })

  await t.test('an automation seed sends every run to the thread; a thread with no task has none', async () => {
    const { root, next } = await thread()
    await pool.query(`UPDATE agent_runs SET title='Nightly triage',"titleSource"='manual',prompt='brief: Sort the new bug reports.',"promptTaskStart"=7,"promptTaskLength"=25 WHERE id=$1`, [root])
    assert.deepEqual(await lifecycle.threadAutomationSeed(pool, actor(next)), { singleThreadId: root, title: 'Nightly triage', prompt: 'Sort the new bug reports.' })
    assert.equal(await lifecycle.threadAutomationSeed(pool, actor(next, teammate)), null)
    assert.equal(await lifecycle.threadAutomationSeed(pool, actor(next, owner, elsewhere.id)), null)
    const loose = await seedRun(pool, { userId: owner, agentId: agent, workspaceId: workspace.id })
    assert.equal(await lifecycle.threadAutomationSeed(pool, actor(loose)), 'noTask')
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
  const run = async (owner: string, workspaceId: string, status: string) => seedRun(pool, {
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

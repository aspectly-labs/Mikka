import assert from 'node:assert/strict'
import { bindBranchAccounts, threadBranchPlacement } from './support/thread-branch-fixture'
import { randomUUID } from 'node:crypto'
import { mock, test } from 'node:test'
import { DatabaseError, Pool } from 'pg'
import { afterDatabaseCommit } from '../lib/db/commit-effects'
import { pool } from '../lib/db'
import { remoteKey } from '@mikka/protocol/repository'
import { ownLiveRuntime } from './support/live-runtime'
import { dbUrl, seedAgent, seedBoundBot, seedIssue, seedWorkRun, seedUser, seedWorkspace } from './support/workspace-admin-db.js'
import { gatewayCatalog } from './support/gateway-catalog'
import { tokenWorkspace } from '../lib/tokens/principal.js'

const owner = { id: '', [tokenWorkspace]: '' }
const outsider = { id: '', [tokenWorkspace]: '' }
const kept: string[] = []

async function fixture(botName?: string) {
  owner.id = await seedUser(pool, 'life-owner')
  outsider.id = await seedUser(pool, 'life-other')
  const workspace = await seedWorkspace(pool, owner.id, [{ userId: owner.id, role: 'admin' }])
  // A workspace-pinned token's scope: runsOutsideToken requires it.
  owner[tokenWorkspace] = workspace.id
  outsider[tokenWorkspace] = workspace.id
  const agentId = await seedAgent(pool, owner.id)
  const issueId = await seedIssue(pool, owner.id, workspace.id)
  const botId = botName ? await seedBoundBot(pool, workspace.id, owner.id, { name: botName }) : null
  const rootId = await seedWorkRun(pool, { userId: owner.id, agentId, workspaceId: workspace.id, issueId, botId })
  const { rows: [{ thread_id: threadId }] } = await pool.query<{ thread_id: string }>('SELECT thread_id FROM agent_runs WHERE id=$1', [rootId])
  kept.push(rootId)
  return { workspace, agentId, issueId, rootId, threadId, botId }
}

test.after(async () => {
  if (kept.length) await pool.query(`UPDATE agent_runs SET "deletedAt"=now() WHERE id = ANY($1::uuid[])`, [kept])
})

// Register the live scheduler before thread writers import afterJob.
await ownLiveRuntime(test)
// Observe publication at the real database boundary. A separate checkout
// must already see the committed run when the first list wake happens.
const effects: string[] = []
let onListCommit: ((id: string) => void) | undefined
const lists = await import('../lib/live/lists')
const panels = await import('../lib/live/panels')
const device = await import('../lib/device-gateway-notify')
mock.module(new URL('../lib/live/lists.ts', import.meta.url).href, { namedExports: {
  ...lists, async runListChanged(db: object, id: string, preview?: boolean) {
    const { rows: [run] } = await pool.query('SELECT "issueId" FROM agent_runs WHERE id=$1', [id])
    afterDatabaseCommit(db, 'test:list:' + id, () => { effects.push(`list:${id}:${run?.issueId}`); onListCommit?.(id) })
    await lists.runListChanged(db, id, preview)
  },
} })
mock.module(new URL('../lib/live/panels.ts', import.meta.url).href, { namedExports: {
  ...panels,
  runChanged(db: object, id: string) {
    afterDatabaseCommit(db, 'test:run:' + id, () => { effects.push('run:' + id) })
    return panels.runChanged(db, id)
  },
  issueThreadsChanged(db: object, id: string) { effects.push('issue:' + id); return panels.issueThreadsChanged(db, id) },
} })
mock.module(new URL('../lib/device-gateway-notify.ts', import.meta.url).href, { namedExports: {
  ...device, notifyDeviceWork(id: string) { effects.push('device:' + id); device.notifyDeviceWork(id) },
} })
const {
  bindSlackThread, listThreadChildren, sharedThread, spawnThread, threadToAutomation, ThreadSpawnConflictError,
} = await import('../lib/thread-lifecycle.js')
const {
  createThreadShare, revokeThreadShares, deleteThread, moveThread, patchThread, removeThread, restoreThread, undoRemoveThread,
} = await import('../lib/thread-lifecycle-owner.js')

test('fork full replays transcript and anchors to the chain root; side thread anchors to its message', async () => {
  const { rootId, agentId } = await fixture()
  const attempt = randomUUID(), latestAgent = await seedAgent(pool, owner.id)
  await pool.query(`UPDATE agent_runs SET "agentDefinition"='{"model":"original"}' WHERE id=$1`, [rootId])
  await pool.query(`INSERT INTO agent_runs (id,"userId","agentId","workspaceId","issueId",status,"retryOf",thread_id,"agentDefinition")
    SELECT $1,"userId",$3,"workspaceId","issueId",'succeeded',$2,thread_id,'{"model":"later"}' FROM agent_runs WHERE id=$2`, [attempt, rootId, latestAgent])
  kept.push(attempt)
  await threadBranchPlacement(pool, owner.id, [rootId, attempt])
  await pool.query(`INSERT INTO run_messages (id,"runId","userId",text) VALUES ($1,$2,$3,'first'),($4,$5,$3,'second')`, [randomUUID(), rootId, owner.id, randomUUID(), rootId])

  const full = await spawnThread(owner, attempt, { relation: 'fork', mode: 'full' })
  assert.ok(full)
  kept.push(full.id)
  assert.equal(full.parentRunId, rootId)
  assert.equal(full.agentDefinition.model, 'later')
  assert.equal(full.threadRelation, 'fork')
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM run_messages WHERE "runId"=$1`, [full.id])).rows[0].n, 2)

  const input = { relation: 'fork', mode: 'summary', idempotencyKey: randomUUID() } as const
  const summary = await spawnThread(owner, rootId, input)
  assert.ok(summary)
  kept.push(summary.id)
  assert.match(summary.prompt, /first/)
  assert.equal(summary.agentId, latestAgent)
  assert.equal(summary.agentDefinition.model, 'original')
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM run_messages WHERE "runId"=$1`, [summary.id])).rows[0].n, 0)

  const messageId = randomUUID()
  await pool.query(`INSERT INTO run_messages (id,"runId","userId",text) VALUES ($1,$2,$3,'anchor')`, [messageId, attempt, owner.id])
  const side = await spawnThread(owner, attempt, { relation: 'side', fromMessageId: messageId })
  assert.ok(side)
  kept.push(side.id)
  assert.equal(side.threadRelation, 'side')
  assert.equal(side.sourceMessageId, messageId)

  const children = await listThreadChildren(owner, rootId)
  assert.deepEqual(children?.map(child => child.threadRelation).sort(), ['fork', 'fork', 'side'])

  // A non-owner spawns nothing, shares nothing, and sees no children.
  assert.equal(await spawnThread(outsider, rootId, { relation: 'fork', mode: 'full' }), null)
  assert.equal(await listThreadChildren(outsider, rootId), null)

  // REST can restore the root after a later attempt has already expired.
  assert.ok(await removeThread(owner, rootId))
  await pool.query(`UPDATE agent_runs SET "deletedAt"=now()-interval '31 days' WHERE id=$1`, [attempt])
  assert.equal(await restoreThread(owner, rootId), true)
  assert.ok((await pool.query('SELECT "deletedAt" FROM agent_runs WHERE id=$1', [attempt])).rows[0].deletedAt)
  assert.equal(await spawnThread(owner, attempt, { relation: 'side' }), null)
  const restored = await spawnThread(owner, rootId, { relation: 'fork' })
  assert.equal(restored?.agentId, agentId)
  assert.equal((await spawnThread(owner, rootId, input))?.id, summary.id)
})

test('a failed bounded fork rolls back its thread, messages and receipt before device or list wakes', async t => {
  const { rootId, issueId } = await fixture()
  const observer = new Pool({ connectionString: dbUrl, max: 1 })
  const visible: Promise<string>[] = []
  onListCommit = id => { visible.push(observer.query('SELECT id FROM agent_runs WHERE id=$1 AND "issueId"=$2', [id, issueId]).then(result => result.rows[0]?.id)) }
  t.after(() => { onListCommit = undefined; return observer.end() })
  const { deviceId } = await threadBranchPlacement(pool, owner.id, [rootId])
  await pool.query('UPDATE agent_runs SET "deviceId"=$2,"machineAuthority"=true WHERE id=$1', [rootId, deviceId])
  await pool.query(`INSERT INTO run_messages (id,"runId","userId",text,"createdAt")
    SELECT gen_random_uuid(),$1,$2,i::text,now()+i*interval '1 second' FROM generate_series(1,501) i`, [rootId, owner.id])
  await pool.query(`INSERT INTO run_chunks (id,"runId",seq,chunk,"createdAt")
    SELECT gen_random_uuid(),$1,i,jsonb_build_object('index',i,'probe',CASE WHEN i=5001 THEN $1::uuid END),now()
    FROM generate_series(1,5001) i`, [rootId])
  // Only the copied sentinel collides. The failure happens after the child and messages are inserted.
  const probe = 'fork_' + rootId.replaceAll('-', '')
  await pool.query(`CREATE UNIQUE INDEX ${probe} ON run_chunks ((chunk->>'probe')) WHERE chunk->>'probe'='${rootId}'`)
  t.after(async () => { await pool.query(`DROP INDEX IF EXISTS ${probe}`) })
  const input = { relation: 'fork', mode: 'full', idempotencyKey: randomUUID() } as const
  effects.length = 0
  await assert.rejects(spawnThread(owner, rootId, input), error => error instanceof Error && error.cause instanceof DatabaseError
    && error.cause.code === '23505' && error.cause.constraint === probe)
  assert.equal((await pool.query('SELECT id FROM threads WHERE owner_id=$1', [owner.id])).rowCount, 1)
  assert.deepEqual(await listThreadChildren(owner, rootId), [])
  assert.deepEqual(effects, [])
  await pool.query(`DROP INDEX ${probe}`)
  const [first, concurrent] = await Promise.all([spawnThread(owner, rootId, input), spawnThread(owner, rootId, input)])
  assert.equal(concurrent?.id, first?.id)
  assert.ok(first?.thread_id && first.thread_id !== first.id)
  kept.push(first.id)
  const replay = await spawnThread(owner, rootId, input)
  assert.equal(replay?.id, first.id)
  assert.equal(replay?.thread_id, first.thread_id)
  assert.deepEqual(effects, [`list:${first.id}:${issueId}`, 'run:' + first.id, 'device:' + deviceId])
  assert.deepEqual(await Promise.all(visible), [first.id])
  const { rows: [copy] } = await pool.query(`SELECT
    (SELECT array[count(*)::int,min(text::int),max(text::int)] FROM run_messages WHERE "runId"=$1) AS messages,
    (SELECT array[count(*)::int,min((chunk->>'index')::int),max((chunk->>'index')::int)] FROM run_chunks WHERE "runId"=$1) AS chunks`, [first.id])
  assert.deepEqual(copy, { messages: [500, 2, 501], chunks: [5000, 2, 5001] })
  await assert.rejects(spawnThread(owner, rootId, { ...input, mode: 'summary' }), ThreadSpawnConflictError)
})

test('automation request IDs belong to the root and replay preserves the existing source link', async () => {
  const { rootId, threadId, workspace, agentId } = await fixture()
  const other = await seedWorkRun(pool, { userId: owner.id, workspaceId: workspace.id, agentId })
  const definition = { title: 'Daily check', timezone: 'UTC', timing: { kind: 'manual' },
    task: { kind: 'reminder', text: 'Check status' }, misfire: 'skip', maxLatenessMinutes: 60 }
  const key = randomUUID().toUpperCase()
  const make = async (id: string, requestId = key) => {
    const result = await threadToAutomation(owner, id, definition, requestId)
    assert.ok(result && result !== 'forbidden')
    return (result.schedule as { id: string }).id
  }
  const first = await make(rootId)
  const saved = await pool.query('UPDATE user_schedules SET source_run_id=NULL WHERE id=$1 AND source_run_id=$2 RETURNING request_id', [first, rootId])
  assert.equal(saved.rowCount, 1)
  assert.notEqual(saved.rows[0].request_id.toLowerCase(), key.toLowerCase())
  assert.equal(await make(threadId), first)
  assert.equal((await pool.query('SELECT source_run_id FROM user_schedules WHERE id=$1', [first])).rows[0].source_run_id, null)
  assert.notEqual(await make(rootId, 'second-key'), first)
  assert.notEqual(await make(other), first)
  await assert.rejects(spawnThread(owner, other, { relation: 'fork', mode: 'summary', outcome: 'pull_request' }), { status: 409 })
  assert.deepEqual(await listThreadChildren(owner, other), [])
})

test('spawnThread reuses an idempotencyKey after the previous child is soft-deleted', async () => {
  const { rootId } = await fixture()
  await pool.query(`INSERT INTO run_messages (id,"runId","userId",text) VALUES ($1,$2,$3,'seed message')`, [randomUUID(), rootId, owner.id])
  await threadBranchPlacement(pool, owner.id, [rootId])
  const key = `fork-deleted-${randomUUID()}`
  const input = { relation: 'fork', mode: 'full', idempotencyKey: key } as const
  const first = await spawnThread(owner, rootId, input)
  assert.ok(first)
  kept.push(first.id)
  assert.equal(await deleteThread(owner, first.id), true)
  const { rows: [tombstone] } = await pool.query(
    `SELECT "deletedAt","dispatchKey" FROM agent_runs WHERE id=$1`, [first.id])
  assert.ok(tombstone.deletedAt)
  assert.equal(tombstone.dispatchKey, null)

  const again = await spawnThread(owner, rootId, input)
  assert.ok(again)
  kept.push(again.id)
  assert.notEqual(again.id, first.id)
  assert.equal(again.deletedAt, null)
  assert.equal(again.dispatchKey, `thread_spawn:fork:${key}`)
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM run_messages WHERE "runId"=$1`, [again.id])).rows[0].n, 1)

  const replay = await spawnThread(owner, rootId, input)
  assert.ok(replay)
  assert.equal(replay.id, again.id)
  effects.length = 0
  assert.equal(await removeThread(owner, again.id), 'working')
  assert.deepEqual(effects, [])
  await pool.query(`UPDATE agent_runs SET status='succeeded' WHERE id=$1`, [again.id])
  assert.ok(await removeThread(owner, again.id))
  assert.deepEqual(effects, [`list:${again.id}:${again.issueId}`])
  // An invalid replacement must leave the removed child's receipt available for Undo.
  assert.equal(await spawnThread(owner, rootId, { ...input, fromMessageId: randomUUID() }), null)
  assert.ok(await undoRemoveThread(owner, again.id))
  assert.equal((await spawnThread(owner, rootId, input))?.id, again.id)
  assert.ok(await removeThread(owner, again.id))
  const fresh = await spawnThread(owner, rootId, input)
  assert.ok(fresh && fresh.id !== again.id && fresh.dispatchKey === again.dispatchKey)
})

test('share links read only the transcript and revoking ends access', async () => {
  const { rootId } = await fixture()
  await pool.query(`INSERT INTO run_messages (id,"runId","userId",text) VALUES ($1,$2,$3,'hello thread')`, [randomUUID(), rootId, owner.id])
  const share = await createThreadShare(owner, rootId)
  assert.ok(share)
  const token = share.url.split('/').at(-1)!
  const thread = await sharedThread(token)
  assert.equal(thread?.id, rootId)
  assert.equal(thread?.messages.length, 1)
  assert.equal(await sharedThread(`mkt_${'x'.repeat(10)}`), null)
  assert.equal(await revokeThreadShares(owner, rootId), 1)
  assert.equal(await sharedThread(token), null)
  assert.equal(await createThreadShare(outsider, rootId), null)
})

test('patch moves task binding and tags on the root; foreign, cross-workspace and subagent targets are refused', async () => {
  const { rootId, workspace, agentId, threadId } = await fixture()
  const otherIssue = await seedIssue(pool, outsider.id)
  const run = await patchThread(owner, rootId, { taskId: otherIssue, tags: ['review'] })
  assert.equal(run, 'forbidden')
  // Cross-workspace linking is refused even for the same owner.
  const otherWorkspace = await seedWorkspace(pool, owner.id, [{ userId: owner.id, role: 'admin' }])
  const crossWorkspaceIssue = await seedIssue(pool, owner.id, otherWorkspace.id)
  assert.equal(await patchThread(owner, rootId, { taskId: crossWorkspaceIssue }), 'forbidden')
  const next = await seedIssue(pool, owner.id, workspace.id)
  const linkedTask = async () => (await pool.query('SELECT issue_id FROM threads WHERE id=$1', [threadId])).rows[0]?.issue_id
  effects.length = 0
  await assert.rejects(patchThread(owner, rootId, { taskId: next, folder: 'invalid\0' }),
    error => error instanceof Error && error.cause instanceof DatabaseError && error.cause.code === '22021')
  assert.equal(await linkedTask(), (await pool.query('SELECT "issueId" FROM agent_runs WHERE id=$1', [rootId])).rows[0].issueId)
  assert.notEqual(await linkedTask(), next)
  assert.deepEqual(effects, [])
  const previous = await linkedTask()
  const patched = await patchThread(owner, threadId, { taskId: next, tags: ['a', 'b'], folder: 'Review' })
  assert.ok(patched && patched !== 'forbidden')
  assert.equal(patched.issueId, next)
  assert.deepEqual(effects, [`list:${rootId}:${next}`, 'run:' + rootId, 'issue:' + previous])
  assert.equal(await linkedTask(), next)
  assert.deepEqual(patched.tags, ['a', 'b'])
  assert.equal(patched.folder, 'Review')
  const same = await patchThread(owner, rootId, { taskId: next.toUpperCase() })
  assert.ok(same && same !== 'forbidden')
  assert.equal(same.issueId, next)
  assert.deepEqual((await pool.query(`SELECT "parentKind","parentId" FROM resource_access_policies WHERE kind='thread' AND id=$1`, [rootId])).rows[0], { parentKind: 'task', parentId: next })
  // Unlinking sets issueId to null and clears the root thread's task ACL parent.
  const unlinked = await patchThread(owner, rootId, { taskId: null })
  assert.ok(unlinked && unlinked !== 'forbidden')
  assert.equal(unlinked.issueId, null)
  assert.equal(await linkedTask(), null)
  assert.deepEqual((await pool.query(`SELECT "parentKind","parentId" FROM resource_access_policies WHERE kind='thread' AND id=$1`, [rootId])).rows[0], { parentKind: null, parentId: null })
  // Re-link back to next alongside a retry descendant; the task update moves both.
  const retryId = randomUUID()
  await pool.query(`INSERT INTO agent_runs (id,"userId","agentId","workspaceId","issueId",status,"retryOf",thread_id) SELECT $1,"userId","agentId","workspaceId","issueId",'succeeded',$2,thread_id FROM agent_runs WHERE id=$2`, [retryId, rootId])
  kept.push(retryId)
  const relinked = await patchThread(owner, retryId, { taskId: next })
  assert.ok(relinked && relinked !== 'forbidden')
  assert.equal(relinked.id, rootId)
  assert.equal(relinked.issueId, next)
  assert.equal((await pool.query(`SELECT "issueId" FROM agent_runs WHERE id=$1`, [retryId])).rows[0]?.issueId, next)
  assert.deepEqual((await pool.query(`SELECT "parentKind","parentId" FROM resource_access_policies WHERE kind='thread' AND id=$1`, [rootId])).rows[0], { parentKind: 'task', parentId: next })
  // Active Factory execute attempts cannot be moved or unlinked off their task,
  // while a completed task with a superseded earlier waiting attempt can be moved again.
  const factoryTaskId = randomUUID(), attemptId = randomUUID(), resumedAttemptId = randomUUID(), sourceEventId = randomUUID()
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query(
      `INSERT INTO factory_tasks (id,"userId","workspaceId","issueId","sourceEventId",route,stage,status,"attemptId",reason)
       VALUES ($1,$2,$3,$4,$5,'{}'::jsonb,'execute','running',$6,'active test')`,
      [factoryTaskId, owner.id, workspace.id, next, sourceEventId, attemptId])
    await client.query(
      `INSERT INTO factory_attempts (id,"taskId",stage,ordinal,position,status,"runId",reason)
       VALUES ($1,$2,'execute',1,1,'waiting',$3,'waiting question')`,
      [attemptId, factoryTaskId, rootId])
    await client.query('COMMIT')
  } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
  assert.equal(await patchThread(owner, rootId, { taskId: null }), null)
  // Once a resumed attempt finishes and becomes current, the superseded waiting attempt no longer locks the thread.
  const finishClient = await pool.connect()
  try {
    await finishClient.query('BEGIN')
    await finishClient.query(
      `INSERT INTO factory_attempts (id,"taskId",stage,ordinal,position,status,"runId",reason)
       VALUES ($1,$2,'execute',2,2,'passed',$3,'resumed done')`,
      [resumedAttemptId, factoryTaskId, retryId])
    await finishClient.query(
      `UPDATE factory_tasks SET status='passed',"attemptId"=$2 WHERE id=$1`,
      [factoryTaskId, resumedAttemptId])
    await finishClient.query('COMMIT')
  } catch (error) { await finishClient.query('ROLLBACK'); throw error } finally { finishClient.release() }
  const afterFactoryDone = await patchThread(owner, rootId, { taskId: null })
  assert.ok(afterFactoryDone && afterFactoryDone !== 'forbidden')
  assert.equal(afterFactoryDone.issueId, null)
  const relinkAfterFactory = await patchThread(owner, rootId, { taskId: next })
  assert.ok(relinkAfterFactory && relinkAfterFactory !== 'forbidden')
  assert.equal(relinkAfterFactory.issueId, next)
  await pool.query(`UPDATE factory_attempts SET stage='review' WHERE id=$1`, [attemptId])
  assert.equal(await patchThread(owner, retryId, { taskId: null }), null)
  await pool.query(`DELETE FROM factory_tasks WHERE id=$1`, [factoryTaskId])
  // Subagent runs cannot be retargeted independently.
  const subagentId = await seedWorkRun(pool, { userId: owner.id, agentId, workspaceId: workspace.id, issueId: next, status: 'succeeded' })
  kept.push(subagentId)
  await pool.query(`UPDATE agent_runs SET "parentRunId"=$2,"threadRelation"='subagent' WHERE id=$1`, [subagentId, rootId])
  assert.equal(await patchThread(owner, subagentId, { taskId: null }), null)
  assert.equal(await patchThread(outsider, rootId, { tags: [] }), null)
  const { conversationDirectory } = await import('../lib/conversation-directory')
  const { rows: [task] } = await pool.query('SELECT "issuedIdentifier" FROM issues WHERE id=$1', [next])
  const page = await conversationDirectory(pool, owner, workspace.id, { search: task.issuedIdentifier.toLowerCase() })
  assert.deepEqual(page.items.map(item => item.id), [rootId])
  await pool.query(`UPDATE agent_runs SET kind='factory_review' WHERE id=$1`, [rootId])
  assert.equal(await patchThread(owner, rootId, { taskId: null }), null)
  await pool.query(`UPDATE agent_runs SET kind='implement' WHERE id=$1`, [rootId])
  await pool.query(`UPDATE issues SET content='{"attrs":{"mikka":{"deletedAt":"2026-10-01"}}}' WHERE id=$1`, [next])
  assert.equal(await patchThread(owner, rootId, { taskId: null }), 'forbidden')
  assert.equal(await linkedTask(), next)
})

test('soft-delete hides the thread from operations and restores inside the window', async () => {
  const { rootId } = await fixture()
  assert.equal(await deleteThread(owner, rootId), true)
  assert.equal(await spawnThread(owner, rootId, { relation: 'fork', mode: 'summary' }), null)
  assert.equal(await patchThread(owner, rootId, { tags: [] }), null)
  assert.equal(await deleteThread(owner, rootId), null)
  assert.equal(await restoreThread(owner, rootId), true)
  const { rows: [row] } = await pool.query(`SELECT "deletedAt" FROM agent_runs WHERE id=$1`, [rootId])
  assert.equal(row.deletedAt, null)
  // Past the recovery window restore is a no-op.
  await pool.query(`UPDATE agent_runs SET "deletedAt"=now()-interval '40 days',"deletedBy"=$2 WHERE id=$1`, [rootId, owner.id])
  assert.equal(await restoreThread(owner, rootId), false)
})

test('move retargets a queued run device↔device and a settled thread to cloud, only for the owner', async () => {
  const { rootId, workspace, agentId, issueId, botId, threadId } = await fixture('movebot')
  assert.ok(botId)
  const sourceDevice = randomUUID(), deviceId = randomUUID(), cloudDevice = randomUUID()
  await pool.query(`INSERT INTO devices (id,"ownerId",name) VALUES ($1,$3,'src'),($2,$3,'box')`, [sourceDevice, deviceId, owner.id])
  await pool.query(`INSERT INTO devices (id,"ownerId",name,kind) VALUES ($1,$2,'cloud','cloud')`, [cloudDevice, owner.id])
  const remote = 'https://github.com/acme/app.git'
  const sourceRepo = randomUUID()
  await pool.query(`INSERT INTO device_repos (id,"deviceId","userId","repoPath","remoteUrl") VALUES ($1,$2,$3,$4,$5)`, [sourceRepo, sourceDevice, owner.id, remoteKey(remote), remote])
  // The Bot's cloud runtime: a cloud Agent + its repo, registered for the
  // chain's harness — a move to cloud requires it (the next reply would
  // otherwise never dispatch).
  const cloudAgentId = randomUUID(), cloudRepoId = randomUUID()
  await pool.query(`INSERT INTO agents (id,"userId",harness,name,"deviceId") VALUES ($1,$2,'codex','cloudagent',$3)`, [cloudAgentId, owner.id, cloudDevice])
  await pool.query(`INSERT INTO device_repos (id,"deviceId","userId","repoPath","remoteUrl") VALUES ($1,$2,$3,$4,$5)`, [cloudRepoId, cloudDevice, owner.id, remoteKey(remote), remote])
  await pool.query(`INSERT INTO bot_cloud_runtimes ("botId","ownerId","workspaceId",harness,"agentId","repoId") VALUES ($1,$2,$3,'codex',$4,$5)`, [botId, owner.id, workspace.id, cloudAgentId, cloudRepoId])
  await pool.query(`UPDATE agent_runs SET "deviceId"=$2,"deviceRepoId"=$3 WHERE id=$1`, [rootId, sourceDevice, sourceRepo])
  // A queued attempt of the same chain moves with it; its claim re-validates
  // repo and device on the destination.
  const queuedId = randomUUID()
  await pool.query(`INSERT INTO agent_runs (id,"userId","agentId","workspaceId","issueId","botId",status,"retryOf","deviceId","deviceRepoId",thread_id)
    SELECT $1,"userId","agentId","workspaceId","issueId","botId",'queued',$2,$3,$4,thread_id FROM agent_runs WHERE id=$2`, [queuedId, rootId, sourceDevice, sourceRepo])
  kept.push(queuedId)
  // A device UUID cannot turn a queued move into a cloud deployment.
  effects.length = 0
  assert.equal(await moveThread(owner, rootId, { deviceId: cloudDevice }), null)
  assert.deepEqual(effects, [])
  assert.equal((await pool.query('SELECT "deviceId" FROM agent_runs WHERE id=$1', [queuedId])).rows[0].deviceId, sourceDevice)
  // A queued run's claim re-validates the frozen identity — freeze one on the
  // source device so the move proves the rebind actually retargets it.
  await pool.query(`UPDATE agent_runs SET "agentDefinition"=$2 WHERE id=$1`, [queuedId, JSON.stringify({ harness: 'codex', executionIdentity: {
    version: 1, requester: owner.id, botId, botOwner: owner.id, executionPrincipal: owner.id, workspaceId: workspace.id, outputOwner: owner.id,
    resourceBindings: [{ kind: 'device', id: sourceDevice, ownerId: owner.id, access: 'owner' }],
    billingAccount: { model: { kind: 'native_login', ownerId: owner.id, resourceId: sourceDevice, amount: 'provider_unknown' },
      runtime: { kind: 'local_device', ownerId: owner.id, resourceId: sourceDevice, amount: 'not_applicable' } },
    personalResourcePolicy: 'requester_only' } })])
  await pool.query(`INSERT INTO cloud_machines ("workspaceId","ownerId","operationId","sandboxId","deviceId",state) VALUES ($1,$2,$3,$4,$5,'running')`, [workspace.id, owner.id, randomUUID(), `synthetic-${rootId.slice(0, 8)}`, cloudDevice])

  // A queued run cannot move onto cloud — a retarget cannot synthesize its
  // provisioned thread machine.
  effects.length = 0
  assert.equal(await moveThread(owner, rootId, { deviceId: 'cloud' }), null)
  // A move rewrites the entire live chain. A protected attempt on either end vetoes it.
  const attemptId = randomUUID()
  await pool.query(`WITH task AS (
      INSERT INTO factory_tasks (id,"userId","workspaceId","issueId","sourceEventId",route,stage,status,"attemptId",reason)
      VALUES (gen_random_uuid(),$1,$2,$3,gen_random_uuid(),'{}','execute','running',$4,'placement') RETURNING id
    ) INSERT INTO factory_attempts (id,"taskId","runId",stage,ordinal,position,status,reason)
      SELECT $4,id,$5,'execute',1,1,'running','placement' FROM task`, [owner.id, workspace.id, issueId, attemptId, queuedId])
  for (const stage of ['review', 'monitor']) {
    await pool.query('UPDATE factory_attempts SET stage=$2 WHERE id=$1', [attemptId, stage])
    assert.equal(await moveThread(owner, rootId, { deviceId }), null, stage)
  }
  await pool.query("UPDATE factory_attempts SET stage='execute' WHERE id=$1", [attemptId])
  await pool.query(`UPDATE agent_runs SET "threadRelation"='subagent' WHERE id=$1`, [rootId])
  assert.equal(await moveThread(owner, queuedId, { deviceId }), null)
  assert.equal((await pool.query('SELECT 1 FROM device_repos WHERE "deviceId"=$1', [deviceId])).rowCount, 0)
  assert.deepEqual(effects, [])
  await pool.query('UPDATE agent_runs SET "threadRelation"=NULL WHERE id=$1', [rootId])
  assert.equal(await moveThread(owner, rootId, { deviceId }), true)
  assert.deepEqual(effects, ['device:' + deviceId, `list:${rootId}:${issueId}`, 'run:' + rootId])
  const { rows: [moved] } = await pool.query(
    `SELECT r."deviceId", r."deviceRepoId", r."machineAuthority", r."agentDefinition"->'executionIdentity' AS identity, repo."deviceId" AS "repoDevice" FROM agent_runs r JOIN device_repos repo ON repo.id=r."deviceRepoId" WHERE r.id=$1`, [queuedId])
  assert.equal(moved.deviceId, deviceId)
  assert.equal(moved.repoDevice, deviceId)
  assert.equal(moved.machineAuthority, false)
  assert.notEqual(moved.deviceRepoId, sourceRepo)
  // The frozen device grant was rebound to the destination.
  assert.equal((moved.identity as { resourceBindings: { id: string }[] }).resourceBindings[0].id, deviceId)

  // Once the chain settles the thread may move to cloud; the newest run gains
  // the binding that steers the next continuation onto the cloud path. A frozen
  // identity whose grants cannot travel — this fixture's model configuration is
  // refused before any key check — denies the move outright, before the
  // identity is lifted for the happy path.
  await pool.query(`UPDATE agent_runs SET status='succeeded' WHERE id=$1`, [queuedId])
  assert.equal(await moveThread(owner, rootId, { deviceId: 'cloud' }), null)
  // An earlier compatible Agent cannot stand in for the latest attempt's harness.
  const otherAgent = await seedAgent(pool, owner.id, 'claude_code')
  await pool.query(`UPDATE agent_runs SET "agentDefinition"='{}',"agentId"=$2 WHERE id=$1`, [queuedId, otherAgent])
  assert.equal(await moveThread(owner, rootId, { deviceId: 'cloud' }), null)
  assert.equal((await pool.query('SELECT "agentId" FROM agent_runs WHERE id=$1', [queuedId])).rows[0].agentId, otherAgent)
  await pool.query('UPDATE agent_runs SET "agentId"=$2 WHERE id=$1', [queuedId, agentId])
  assert.equal(await moveThread(owner, rootId, { deviceId: 'cloud' }), true)
  const { rows: [back] } = await pool.query(
    `SELECT r."deviceId", r."agentId", r."machineAuthority", repo."deviceId" AS "repoDevice" FROM agent_runs r JOIN device_repos repo ON repo.id=r."deviceRepoId" WHERE r.id=$1`, [queuedId])
  assert.equal(back.deviceId, cloudDevice)
  assert.equal(back.repoDevice, cloudDevice)
  assert.equal(back.machineAuthority, true)
  // The newest run now answers to the Bot's cloud Agent, so the next reply's
  // model resolves that Agent's subscription.
  assert.equal(back.agentId, cloudAgentId)
  const { rows: [binding] } = await pool.query(`SELECT "botId","workspaceId" FROM computer_run_bindings WHERE "runId"=$1`, [queuedId])
  assert.equal(binding?.botId, botId)
  assert.equal(binding?.workspaceId, workspace.id)
  // Only the newest attempt has a binding. A fork from the root needs a cloud model.
  effects.length = 0
  await assert.rejects(spawnThread(owner, rootId, { relation: 'fork' }), { status: 409, message: 'Cloud thread model unavailable' })
  assert.deepEqual(await listThreadChildren(owner, rootId), [])
  assert.deepEqual(effects, [])

  // Moving back to a device with one of the chain's Agents drops the cloud
  // binding and points the newest run at that Agent, so the next reply queues
  // locally under its own device.
  await pool.query(`UPDATE agents SET "deviceId"=$2 WHERE id=$1`, [agentId, deviceId])
  assert.equal(await moveThread(owner, rootId, { deviceId }), true)
  const { rows: [gone] } = await pool.query(`SELECT 1 FROM computer_run_bindings WHERE "runId"=$1`, [queuedId])
  assert.equal(gone, undefined)
  const { rows: [home] } = await pool.query(`SELECT "agentId" FROM agent_runs WHERE id=$1`, [queuedId])
  assert.equal(home?.agentId, agentId)

  // A settled thread moves only where its agent already runs — the continuation
  // resolves the agent's device, so any other target would silently run local.
  const otherDevice = randomUUID()
  await pool.query(`INSERT INTO devices (id,"ownerId",name) VALUES ($1,$2,'other')`, [otherDevice, owner.id])
  assert.equal(await moveThread(owner, rootId, { deviceId: otherDevice }), null)
  await pool.query(`UPDATE agents SET "deviceId"=$2 WHERE id=$1`, [agentId, deviceId])
  assert.equal(await moveThread(owner, rootId, { deviceId }), true)

  // Recovery can change harness. Even if both Agents exist at the destination,
  // a fresh local child cannot pair an earlier model with the latest Agent.
  const { withProjectExecution } = await import('../lib/project-resources/store')
  const projectExecution = await withProjectExecution({ userId: owner.id, workspaceId: workspace.id,
    issueId, botId, repositoryKey: remoteKey(remote), baseBranch: 'main', runtime: 'local', harness: 'codex' }, async value => value)
  await pool.query(`UPDATE agent_runs SET "agentDefinition"=$2,"baseBranch"=$3 WHERE id=$1`,
    [queuedId, { harness: 'codex', model: 'original', projectExecution }, projectExecution.baseBranch])
  await pool.query(`UPDATE devices SET enabled=true,harnesses='[{"harness":"codex","installed":true,"toolApproval":true}]' WHERE id=$1`, [deviceId])
  await bindBranchAccounts(pool,owner.id,[queuedId])
  const input = { relation: 'fork' as const, idempotencyKey: randomUUID() }
  const fork = await spawnThread(owner, queuedId, input)
  assert.ok(fork && fork.agentId === agentId)
  const recovered = await seedWorkRun(pool, { userId: owner.id, workspaceId: workspace.id, issueId, botId, threadId,
    retryOf: queuedId, agentId: otherAgent, deviceId, deviceRepoId: moved.deviceRepoId })
  kept.push(fork.id, recovered)
  await pool.query('UPDATE agents SET "deviceId"=$2 WHERE id=ANY($1::uuid[])', [[agentId, otherAgent], otherDevice])
  assert.equal(await moveThread(owner, rootId, { deviceId: otherDevice }), true)
  effects.length = 0
  assert.equal((await spawnThread(owner, queuedId, input))?.id, fork.id)
  await assert.rejects(spawnThread(owner, queuedId, { relation: 'fork' }), { status: 409 })
  await assert.rejects(spawnThread(owner, rootId, { relation: 'side' }), { status: 409 })
  assert.deepEqual(effects, [])

  // A thread without a repository cannot run anywhere else — the move refuses.
  const bareRoot = await seedWorkRun(pool, { userId: owner.id, agentId, workspaceId: workspace.id, issueId })
  kept.push(bareRoot)
  assert.equal(await moveThread(owner, bareRoot, { deviceId }), null)
  assert.equal(await moveThread(outsider, rootId, { deviceId: 'cloud' }), null)
})

test('slack binding attaches a Slack thread to this thread only for its owner', async () => {
  const { rootId, workspace } = await fixture()
  const linkId = randomUUID()
  const { rows: [bot] } = await pool.query(`INSERT INTO bots (id,"ownerId","workspaceId",name) VALUES ($1,$2,$3,'bindbot') RETURNING id`, [randomUUID(), owner.id, workspace.id])
  await pool.query(`INSERT INTO slack_thread_bots ("linkId","channelId","threadTs","ownerId","botId") VALUES ($1,'C1','1720.0001',$2,$3)`, [linkId, owner.id, bot.id])
  assert.equal(await bindSlackThread(owner, rootId, { linkId, channelId: 'C1', threadTs: '1720.0001' }), true)
  const { rows: [bound] } = await pool.query(`SELECT "boundRunId" FROM slack_thread_bots WHERE "linkId"=$1`, [linkId])
  assert.equal(bound.boundRunId, rootId)
  assert.equal(await bindSlackThread(outsider, rootId, { linkId, channelId: 'C1', threadTs: '1720.0001' }), null)
})

test('a side question uses the selected device Foreman and returns a private answer without starting a worker', async () => {
  const { rootId, botId, workspace, threadId } = await fixture('side-foreman')
  const { deviceId } = await threadBranchPlacement(pool, owner.id, [rootId])
  const { relayForeman } = await import('../lib/threads/device-relay')
  const device = { ownerId: owner.id, deviceId, tokenId: randomUUID() }
  assert.deepEqual(await relayForeman(device, { action: 'configure', model: 'local' }), { configured: true })
  const question = 'Which port?'
  const messageId = randomUUID()
  await pool.query(`INSERT INTO run_messages (id,"runId","userId",text,"createdAt") VALUES
    ($1,$2,$3,'Use port 4100',now()-interval '1 minute'), ($4,$2,$3,'Changed to port 4200',now())`,
    [messageId,rootId,owner.id,randomUUID()])
  const request = { relation: 'side', fromMessageId:messageId, question, idempotencyKey: randomUUID(), outcome: 'pull_request' } as const
  assert.equal(await spawnThread(outsider, rootId, request), null)
  const receipt = await spawnThread(owner, rootId, request)
  assert.ok(receipt?.threadId && !receipt.id && receipt.threadId !== threadId)
  assert.deepEqual(await spawnThread(owner, rootId, request), { ...receipt, duplicate: true })
  const claimed = await relayForeman(device, { action: 'next' })
  assert.ok('job' in claimed && claimed.job)
  const { job } = claimed
  assert.deepEqual([job.threadId, job.workspaceId, job.botId, job.message], [receipt.threadId, workspace.id, botId, question])
  const { enrichSideNoteEvents } = await import('../lib/thread-commands')
  const pending = [{ sourceRunId: rootId, systemEvent: { kind: 'side_note' as const, sideThreadId: job.threadId, question, status: 'pending' as const } }]
  assert.deepEqual(await enrichSideNoteEvents(pool, owner.id, pending), pending)
  const { deviceForemanResponses } = await import('@mikka/protocol/device')
  const { quote } = deviceForemanResponses.next.parse(claimed).job!
  assert.equal(quote, 'Use port 4100')
  const answer = 'Port ' + quote.match(/\d+/)?.[0] + '.'
  assert.deepEqual(await relayForeman(device, { action: 'finish', attemptId: job.attemptId, leaseId: job.leaseId,
    result: { kind: 'answer', text: answer } }), { accepted: true })
  assert.deepEqual(await enrichSideNoteEvents(pool, outsider.id, pending), pending)
  assert.deepEqual(await enrichSideNoteEvents(pool, owner.id, pending), [{ sourceRunId: rootId,
    systemEvent: { ...pending[0].systemEvent, status: 'answered', answer } }])
  const latest = await spawnThread(owner, rootId, {relation:'side',question:'Which port now?'})
  const next = await relayForeman(device, {action:'next'})
  assert.ok('job' in next && next.job)
  assert.equal(next.job.threadId, latest?.threadId)
  assert.match(next.job.quote!, /Changed to port 4200/)
  await relayForeman(device, {action:'finish',attemptId:next.job.attemptId,leaseId:next.job.leaseId,
    result:{kind:'execution',text:'Change the port'}})
  const {rows:[blocked]} = await pool.query('SELECT outcome,worker_run_id FROM factory_thread_turns WHERE thread_id=$1',[next.job.threadId])
  assert.deepEqual(blocked,{outcome:'failed',worker_run_id:null})
  assert.deepEqual(await listThreadChildren(owner, rootId), [])
  assert.equal((await pool.query('SELECT 1 FROM agent_runs WHERE "userId"=$1 AND id<>$2', [owner.id, rootId])).rowCount, 0)
})

test('continuing a completed side thread preserves its side chain and leaves the primary Factory task unchanged', async t => {
  gatewayCatalog(t)
  const previousByos = process.env.MIKKA_BYOS_ENABLED
  process.env.MIKKA_BYOS_ENABLED = '1'
  t.after(() => { if (previousByos === undefined) delete process.env.MIKKA_BYOS_ENABLED; else process.env.MIKKA_BYOS_ENABLED = previousByos })
  const { rootId, workspace, agentId, issueId, threadId } = await fixture()
  const deviceId = randomUUID(), repoId = randomUUID()
  const remote = 'https://github.com/acme/side-cont.git'
  await pool.query(`INSERT INTO devices (id,"ownerId",name,kind,enabled,harnesses) VALUES ($1,$2,'local-side','local',true,'[{"harness":"codex","installed":true}]'::jsonb)`, [deviceId, owner.id])
  await pool.query(`UPDATE agents SET "deviceId"=$2, harness='codex' WHERE id=$1`, [agentId, deviceId])
  await pool.query(`INSERT INTO device_repos (id,"deviceId","userId","repoPath","remoteUrl") VALUES ($1,$2,$3,$4,$5)`, [repoId, deviceId, owner.id, remoteKey(remote), remote])
  await pool.query(`UPDATE agent_runs SET "deviceId"=$2,"deviceRepoId"=$3,"agentDefinition"=$4::jsonb WHERE id=$1`, [
    rootId, deviceId, repoId, JSON.stringify({ harness: 'codex', model: 'gpt-5.4' }),
  ])

  await bindBranchAccounts(pool,owner.id,[rootId])
  // Primary task has an active/passed Factory task and attempt referencing rootId.
  const factoryTaskId = randomUUID(), attemptId = randomUUID(), primarySourceEventId = randomUUID()
  const seedClient = await pool.connect()
  try {
    await seedClient.query('BEGIN')
    await seedClient.query(
      `INSERT INTO factory_tasks (id,"userId","workspaceId","issueId","sourceEventId",route,stage,status,"attemptId",reason)
       VALUES ($1,$2,$3,$4,$5,'{}'::jsonb,'execute','passed',$6,'primary done')`,
      [factoryTaskId, owner.id, workspace.id, issueId, primarySourceEventId, attemptId],
    )
    await seedClient.query(
      `INSERT INTO factory_attempts (id,"taskId",stage,ordinal,position,status,"runId",reason)
       VALUES ($1,$2,'execute',1,1,'passed',$3,'primary attempt')`,
      [attemptId, factoryTaskId, rootId],
    )
    await seedClient.query('COMMIT')
  } catch (error) { await seedClient.query('ROLLBACK'); throw error } finally { seedClient.release() }

  const sourceMessage = randomUUID()
  await pool.query(`INSERT INTO run_messages(id,"runId","userId",text) VALUES ($1,$2,$3,'Trace helper X in the repository')`, [sourceMessage, rootId, owner.id])
  const side = await spawnThread(owner, rootId, { relation: 'side', fromMessageId: sourceMessage })
  assert.ok(side)
  const { authorizeBlueprintWorker } = await import('../lib/factory/blueprint-authority')
  const grant = (runId: string) => authorizeBlueprintWorker(pool, { userId: owner.id, workspaceId: workspace.id, runId, deviceId })
  const initial = await grant(side.id)
  assert.equal(initial?.stage, 'execute')
  assert.notEqual(initial?.taskId, factoryTaskId)
  assert.equal(side.agentDefinition.readOnly, true)
  assert.equal(side.agentDefinition.factoryExecution.githubWriteAllowed, false)
  assert.deepEqual([side.startedAt, side.leaseExpiresAt], [null, null])
  assert.ok(side.thread_id && side.thread_id !== threadId)
  kept.push(side.id)
  await pool.query(`UPDATE agent_runs SET status='succeeded' WHERE id=$1`, [side.id])

  const { sendThreadMessage } = await import('../lib/thread-continue.js')
  const followUp = await sendThreadMessage(owner.id, side.id, 'Can you also check caller Y?', 'user', randomUUID())
  assert.equal(followUp.continued, true)
  assert.notEqual(followUp.runId, side.id)
  kept.push(followUp.runId)

  const { rows: [continuedRun] } = await pool.query<{ thread_id: string | null; continuesRunId: string | null; threadRelation: string | null; status: string }>(
    `SELECT thread_id,"continuesRunId","threadRelation",status FROM agent_runs WHERE id=$1`,
    [followUp.runId],
  )
  assert.equal(continuedRun.thread_id, side.thread_id)
  assert.equal(continuedRun.continuesRunId, side.id)
  assert.equal(continuedRun.threadRelation, 'side')
  assert.equal(continuedRun.status, 'queued')
  const next = await grant(followUp.runId)
  assert.equal(next?.taskId, initial?.taskId)
  assert.notEqual(next?.attemptId, initial?.attemptId)
  assert.equal(await grant(side.id), null)

  // The side branch owns the edit result and can read it immediately after queuing.
  await pool.query(`UPDATE agent_runs SET status='succeeded' WHERE id=$1`, [followUp.runId])
  const { rows: [anchor] } = await pool.query<{ id: string }>(
    `SELECT id FROM run_messages WHERE "runId"=$1 AND "userId"=$2 AND origin='owner' AND "deliveredAt" IS NOT NULL`,
    [followUp.runId, owner.id],
  )
  assert.ok(anchor)
  const { createReplyVersion, readReplyVersions } = await import('../lib/thread-reply-versions.js')
  const edit = {
    operation: 'edit' as const, anchorRunId: followUp.runId, anchorKey: anchor.id, requestId: randomUUID(),
    text: 'Check caller Z instead',
  }
  const edited = await createReplyVersion(pool, owner.id, side.id, edit)
  kept.push(edited.runId)
  const [version] = await readReplyVersions(pool, owner.id, side.id)
  assert.equal(version.id, edited.versionId)
  assert.equal(version.resultRunId, edited.runId)
  assert.deepEqual(await createReplyVersion(pool, owner.id, side.id, edit), edited)
  assert.deepEqual(await readReplyVersions(pool, owner.id, rootId), [])

  // Primary Factory task's sourceEventId, attemptId, and status must stay completely untouched.
  const { rows: [factoryAfter] } = await pool.query<{ sourceEventId: string; attemptId: string; status: string }>(
    `SELECT "sourceEventId","attemptId",status FROM factory_tasks WHERE id=$1`,
    [factoryTaskId],
  )
  assert.deepEqual(factoryAfter, { sourceEventId: primarySourceEventId, attemptId, status: 'passed' })
  // Primary task latestTaskRun must still return rootId, never the side continuation.
  const { latestTaskRun } = await import('../lib/thread-dispatch.js')
  assert.equal((await latestTaskRun(pool, owner.id, issueId))?.id, rootId)
  // Both sources offer the same model. Switch only the side thread from a subscription to its chosen key.
  const connectionId = randomUUID(), keyId = randomUUID()
  await pool.query(`UPDATE devices SET "lastSeenAt"=now(),"sessionOpenedAt"=now(),
    harnesses='[{"harness":"codex","installed":true,"subscriptionBroker":true}]' WHERE id=$1`, [deviceId])
  await pool.query(`INSERT INTO byos_connections (id,"ownerId","workspaceId",provider,state,epoch,"secretName","secretDigest","providerSubject","modelCatalog",quota)
    VALUES ($1,$2,$3,'codex','connected',1,$4,$5,'fixture','{"revision":"1","models":["shared-model"]}',$6)`,
    [connectionId, owner.id, workspace.id, `synthetic-${connectionId}`, 'a'.repeat(64), JSON.stringify({ vendor: 'codex', source: 'official',
      status: 'ok', plan: 'Pro', observedAt: new Date().toISOString(), windows: [{ kind: 'five_hour', used: .2, resetsAt: null }] })])
  await pool.query(`INSERT INTO byos_bindings (id,"ownerId","workspaceId","consumerId","connectionId","connectionRevision",route,"modelId")
    VALUES ($1,$2,$3,'catalogue',$4,1,'codex_cpa','shared-model')`, [randomUUID(), owner.id, workspace.id, connectionId])
  await pool.query(`INSERT INTO model_api_keys (id,"ownerId",provider,protocol,ciphertext,iv,"keyVersion",last4,models,"responsesApi")
    VALUES ($1,$2,'openai','openai','synthetic','synthetic',1,'test','["shared-model"]',true)`, [keyId, owner.id])
  const change = async (id: string, choice: import('../lib/thread-model-choice').ThreadModelChoice) => {
    await pool.query(`UPDATE agent_runs SET status='succeeded',"finishedAt"=now() WHERE id=$1`, [id])
    const reply = await sendThreadMessage(owner.id, id, 'Use ' + choice.model, {source:'human',sessionId:randomUUID()}, randomUUID(), undefined, choice)
    kept.push(reply.runId)
    const { rows: [row] } = await pool.query('SELECT thread_id,"agentDefinition" FROM agent_runs WHERE id=$1', [reply.runId])
    assert.equal(row.thread_id, side.thread_id)
    assert.equal(row.agentDefinition.modelSource, choice.source.kind)
    assert.equal(row.agentDefinition.cliModelSelection, 'explicit')
    assert.deepEqual(row.agentDefinition.modelDispatch.entry.source, choice.source)
    return { ...reply, frozen: row.agentDefinition }
  }
  const seat = await change(edited.runId, { model: 'shared-model', source: { kind: 'subscription', connectionId } })
  const { rows: [binding] } = await pool.query('SELECT id FROM byos_bindings WHERE "consumerId"=$1 AND "connectionId"=$2', [agentId, connectionId])
  assert.deepEqual(seat.frozen.subscription, { bindingId: binding.id, modelId: 'shared-model', route: 'codex_cli' })
  assert.equal(seat.frozen.executionIdentity.billingAccount.model.resourceId, binding.id)
  const keyed = await change(seat.runId, { model: 'shared-model', source: { kind: 'api_key', keyId } })
  assert.deepEqual(keyed.frozen.apiKey, { keyId, model: 'shared-model' })
  assert.equal(keyed.frozen.subscription, undefined)
  assert.equal(keyed.frozen.executionIdentity.billingAccount.model.resourceId, keyId)
  assert.equal((await latestTaskRun(pool, owner.id, issueId))?.runModel?.model, 'gpt-5.4')
})

test('queued /compact preserves replay across jsonb key order, blocks Send Now without failing, and syncs control on edit', async () => {
  const { rootId, agentId } = await fixture()
  const deviceId = randomUUID(), repoId = randomUUID()
  const remote = 'https://github.com/acme/queue-ctrl.git'
  await pool.query(`INSERT INTO devices (id,"ownerId",name,kind,enabled,harnesses) VALUES ($1,$2,'local-q','local',true,'[{"harness":"claude_code","installed":true}]'::jsonb)`, [deviceId, owner.id])
  await pool.query(`UPDATE agents SET "deviceId"=$2, harness='claude_code' WHERE id=$1`, [agentId, deviceId])
  await pool.query(`INSERT INTO device_repos (id,"deviceId","userId","repoPath","remoteUrl") VALUES ($1,$2,$3,$4,$5)`, [repoId, deviceId, owner.id, remoteKey(remote), remote])
  await pool.query(`UPDATE agent_runs SET status='running',"deviceId"=$2,"deviceRepoId"=$3,"agentDefinition"=$4::jsonb WHERE id=$1`, [
    rootId, deviceId, repoId, JSON.stringify({ harness: 'claude_code', model: 'claude-sonnet-4-6' }),
  ])

  const { readRunChain } = await import('../lib/threads/read.js')
  const { queueThreadReply, readQueuedReplyReceipt, threadDeliveryView, deliverQueuedThreadReply, editQueuedThreadReply } = await import('../lib/thread-delivery-queue.js')
  const chain = await readRunChain(pool, owner.id, rootId)
  assert.ok(chain)

  const reqId = randomUUID()
  const control = { kind: 'compact' as const, instructions: 'Keep API decisions' }
  await queueThreadReply(pool, owner.id, chain, '/compact Keep API decisions', reqId, rootId, control)

  // Replay with keys in different JS order must match jsonb-stored control without submissionConflict.
  const reordered = { instructions: 'Keep API decisions', kind: 'compact' as const }
  const receipt = await readQueuedReplyReceipt(pool, owner.id, chain, '/compact Keep API decisions', reqId, rootId, reordered)
  assert.equal(receipt?.runId, rootId)

  // View exposes canSendNow: false for queued /compact.
  const viewBefore = await threadDeliveryView(pool, owner.id, chain.rootRunId, chain.latestRunId)
  assert.equal(viewBefore.queued.length, 1)
  const queueId = viewBefore.queued[0]!.id
  assert.equal(viewBefore.queued[0]!.canSendNow, false)

  // Send Now on queued /compact rejects without marking the queue entry failed.
  await assert.rejects(
    () => deliverQueuedThreadReply(pool, owner.id, rootId, queueId),
    (err: unknown) => err instanceof Error && 'code' in err && (err as { code?: string }).code === 'threadDeliveryUnavailable',
  )
  const { rows: [afterSendNow] } = await pool.query<{ status: string }>(`SELECT status FROM thread_queued_messages WHERE id=$1`, [queueId])
  assert.equal(afterSendNow.status, 'queued')

  // Editing into a blocked Claude slash command is refused without mutating text or control.
  const blockedEdit = await editQueuedThreadReply(pool, owner.id, rootId, queueId, '/login')
  assert.equal(blockedEdit, 'invalid')
  const planEdit = await editQueuedThreadReply(pool, owner.id, rootId, queueId, '/plan Inspect the fixture')
  assert.equal(planEdit, 'invalid')
  assert.equal((await threadDeliveryView(pool, owner.id, rootId, rootId)).queued[0]?.text, '/compact Keep API decisions')

  // Editing into plain text clears the stale /compact control atomically and restores canSendNow.
  const plainEdit = await editQueuedThreadReply(pool, owner.id, rootId, queueId, 'Summarize open questions')
  assert.equal(plainEdit, 'edited')
  const { rows: [controlAfter] } = await pool.query(`SELECT 1 FROM coordinator_events WHERE "userId"=$1 AND "dedupeKey"=$2`, [owner.id, `thread-queue-control:${queueId}`])
  assert.equal(controlAfter, undefined)
  const viewAfter = await threadDeliveryView(pool, owner.id, chain.rootRunId, chain.latestRunId)
  assert.equal(viewAfter.queued[0]!.text, 'Summarize open questions')
  assert.equal(viewAfter.queued[0]!.canSendNow, true)
  assert.deepEqual(await readQueuedReplyReceipt(pool, owner.id, chain, '/compact Keep API decisions', reqId, rootId, reordered), receipt)
  await assert.rejects(readQueuedReplyReceipt(pool, owner.id, chain, 'Summarize open questions', reqId, rootId), { code: 'submissionConflict' })

  // Editing a reply queued with Send as text (`client_composed`) preserves literal delivery even if text starts with `/compact`.
  const literalReqId = randomUUID()
  await queueThreadReply(pool, owner.id, chain, '/compact refers to the command', literalReqId, rootId, { kind: 'client_composed' })
  const viewWithLiteral = await threadDeliveryView(pool, owner.id, chain.rootRunId, chain.latestRunId)
  const literalRow = viewWithLiteral.queued.find(row => row.requestId === literalReqId)
  assert.ok(literalRow)
  assert.equal(literalRow.canSendNow, true)
  const editedLiteral = await editQueuedThreadReply(pool, owner.id, rootId, literalRow.id, '/compact explains how compaction works')
  assert.equal(editedLiteral, 'edited')
  const { rows: [literalControl] } = await pool.query<{ kind: string }>(
    `SELECT payload->'threadQueuedControl'->>'kind' AS kind FROM coordinator_events WHERE "userId"=$1 AND "dedupeKey"=$2`,
    [owner.id, `thread-queue-control:${literalRow.id}`],
  )
  assert.equal(literalControl?.kind, 'client_composed')
})

test('enrichSideNoteEvents resolves pending, answered (lastReply & chunk fallback), and failed side runs from PG17', async () => {
  const { enrichSideNoteEvents } = await import('@/lib/thread-commands')
  type SystemEvent = import('@mikka/protocol/slash-commands').SystemEventData
  const { workspace, agentId, issueId, rootId: parentId } = await fixture()
  const pendingSideId = await seedWorkRun(pool, { userId: owner.id, agentId, workspaceId: workspace.id, issueId, status: 'running' })
  const answeredSideId = await seedWorkRun(pool, { userId: owner.id, agentId, workspaceId: workspace.id, issueId, status: 'succeeded' })
  const chunkSideId = await seedWorkRun(pool, { userId: owner.id, agentId, workspaceId: workspace.id, issueId, status: 'succeeded' })
  const failedSideId = await seedWorkRun(pool, { userId: owner.id, agentId, workspaceId: workspace.id, issueId, status: 'failed' })
  kept.push(pendingSideId, answeredSideId, chunkSideId, failedSideId)
  await pool.query(`UPDATE agent_runs SET "parentRunId"=$1, "threadRelation"='side' WHERE id=ANY($2::uuid[])`, [parentId, [pendingSideId, answeredSideId, chunkSideId, failedSideId]])
  await pool.query(`UPDATE agent_runs SET "lastReply"='Redis listens on 6379.' WHERE id=$1`, [answeredSideId])
  await pool.query(`UPDATE agent_runs SET error='sandbox timed out' WHERE id=$1`, [failedSideId])
  await pool.query(
    `INSERT INTO run_chunks (id, "runId", seq, chunk) VALUES ($1, $2, 1, $3::jsonb), ($4, $2, 2, $5::jsonb)`,
    [randomUUID(), chunkSideId, JSON.stringify({ type: 'text-delta', id: 't1', delta: 'Chunk ' }), randomUUID(), JSON.stringify({ type: 'text-delta', id: 't1', delta: 'answer.' })],
  )

  const rows: { systemEvent: SystemEvent }[] = [
    { systemEvent: { kind: 'side_note', question: 'Q1', sideRunId: pendingSideId, status: 'pending' } },
    { systemEvent: { kind: 'side_note', question: 'Q2', sideRunId: answeredSideId, status: 'pending' } },
    { systemEvent: { kind: 'side_note', question: 'Q3', sideRunId: chunkSideId, status: 'pending' } },
    { systemEvent: { kind: 'side_note', question: 'Q4', sideRunId: failedSideId, status: 'pending' } },
  ]
  const enriched = await enrichSideNoteEvents(pool, owner.id, rows)
  const e0 = enriched[0]?.systemEvent
  const e1 = enriched[1]?.systemEvent
  const e2 = enriched[2]?.systemEvent
  const e3 = enriched[3]?.systemEvent
  assert.equal(e0?.kind === 'side_note' ? e0.status : null, 'pending')
  assert.equal(e1?.kind === 'side_note' ? e1.status : null, 'answered')
  assert.equal(e1?.kind === 'side_note' ? e1.answer : null, 'Redis listens on 6379.')
  assert.equal(e2?.kind === 'side_note' ? e2.status : null, 'answered')
  assert.equal(e2?.kind === 'side_note' ? e2.answer : null, 'Chunk answer.')
  assert.equal(e3?.kind === 'side_note' ? e3.status : null, 'failed')
  assert.equal(e3?.kind === 'side_note' ? e3.error : null, 'sandbox timed out')
})

test('retried side thread clears stale failure in enrichSideNoteEvents and listThreadChildren and never inherits primary Factory failure', async () => {
  const [{ enrichSideNoteEvents }, { readThreadFactoryTaskId }, { conversationDirectory }] = await Promise.all([
    import('@/lib/thread-commands'), import('@/lib/factory/thread-task-read'), import('@/lib/conversation-directory'),
  ])
  const { workspace, agentId, issueId, rootId: parentId } = await fixture()
  const failedSideId = await seedWorkRun(pool, { userId: owner.id, agentId, workspaceId: workspace.id, issueId, status: 'failed' })
  const retryId = randomUUID(), plainForkId = await seedWorkRun(pool, { userId: owner.id, agentId, workspaceId: workspace.id, issueId, status: 'succeeded' })
  const factoryForkId = await seedWorkRun(pool, { userId: owner.id, agentId, workspaceId: workspace.id, issueId, status: 'succeeded' })
  const legacyNullThreadSideId = randomUUID()
  kept.push(failedSideId, retryId, plainForkId, factoryForkId, legacyNullThreadSideId)
  await pool.query(`UPDATE agent_runs SET "parentRunId"=$1,"threadRelation"='side',error='old failure',outcome='failed',"finishedAt"=now()-interval '5 seconds' WHERE id=$2`, [parentId, failedSideId])
  await pool.query(`INSERT INTO agent_runs (id,"userId","agentId","workspaceId","issueId",status,"retryOf","threadRelation",thread_id,"createdAt") SELECT $1,"userId","agentId","workspaceId","issueId",'running',$2,'side',thread_id,"createdAt" FROM agent_runs WHERE id=$2`, [retryId, failedSideId])
  await pool.query(`INSERT INTO agent_runs (id,"userId","agentId","workspaceId","issueId",status,outcome,"lastReply","parentRunId","threadRelation",thread_id) VALUES ($1,$2,$3,$4,$5,'succeeded','done','Legacy null thread answer.',$6,'side',NULL)`, [legacyNullThreadSideId, owner.id, agentId, workspace.id, issueId, parentId])
  const staleInput: { systemEvent: import('@mikka/protocol/slash-commands').SystemEventData }[] = [
    { systemEvent: { kind: 'side_note', question: 'Q-retry', sideRunId: failedSideId, status: 'failed', error: 'old failure' } },
    { systemEvent: { kind: 'side_note', question: 'Q-legacy', sideRunId: legacyNullThreadSideId, status: 'pending' } },
  ]
  const [pending, legacyEnriched] = await enrichSideNoteEvents(pool, owner.id, staleInput)
  assert.deepEqual(pending?.systemEvent.kind === 'side_note' ? [pending.systemEvent.status, pending.systemEvent.error] : null, ['pending', undefined])
  assert.deepEqual(legacyEnriched?.systemEvent.kind === 'side_note' ? [legacyEnriched.systemEvent.status, legacyEnriched.systemEvent.answer] : null, ['answered', 'Legacy null thread answer.'])
  const childrenNow = await listThreadChildren(owner, parentId)
  const runningChild = childrenNow?.find(c => c.id === failedSideId)
  assert.deepEqual([runningChild?.status, runningChild?.finishedAt], ['running', null])
  assert.equal(childrenNow?.find(c => c.id === legacyNullThreadSideId)?.status, 'succeeded')
  await pool.query(`UPDATE agent_runs SET status='succeeded',outcome='done',title='Resolved side retry',"titleSource"='manual',"lastReply"='Fresh retry answer.',"finishedAt"=now() WHERE id=$1`, [retryId])
  const [answered] = await enrichSideNoteEvents(pool, owner.id, staleInput)
  assert.deepEqual(answered?.systemEvent.kind === 'side_note' ? [answered.systemEvent.status, answered.systemEvent.answer, answered.systemEvent.error] : null, ['answered', 'Fresh retry answer.', undefined])
  const doneChild = (await listThreadChildren(owner, parentId))?.find(c => c.id === failedSideId)
  assert.deepEqual([doneChild?.status, doneChild?.outcome, doneChild?.title, Boolean(doneChild?.finishedAt)], ['succeeded', 'done', 'Resolved side retry', true])

  await pool.query(`UPDATE agent_runs SET "parentRunId"=$1,"threadRelation"='fork' WHERE id=ANY($2::uuid[])`, [parentId, [plainForkId, factoryForkId]])
  const directoryIds = new Set((await conversationDirectory(pool, owner, workspace.id, { archived: 'any' })).items.map(item => item.id))
  assert.deepEqual([directoryIds.has(parentId), directoryIds.has(plainForkId), directoryIds.has(failedSideId)], [true, true, false])
  const [e1, f1, a1, e2, f2, a2] = Array.from({ length: 6 }, () => randomUUID())
  const tx = await pool.connect()
  try {
    await tx.query('BEGIN')
    await tx.query(`INSERT INTO coordinator_events (id,"userId","issueId",kind,"dedupeKey",payload,tier,"deliveredAt") VALUES ($1,$2,$3,'user_message',$4,'{}','background',now()),($5,$2,$3,'user_message',$6,'{}','background',now())`, [e1, owner.id, issueId, `side-ft:${e1}`, e2, `fork-ft:${e2}`])
    await tx.query(`INSERT INTO factory_tasks (id,"userId","workspaceId","issueId","sourceEventId",route,stage,status,"attemptId",reason) VALUES ($1,$2,$3,$4,$5,'{}'::jsonb,'execute','failed',$6,'primary failed'),($7,$2,$3,$4,$8,'{}'::jsonb,'execute','passed',$9,'fork passed')`, [f1, owner.id, workspace.id, issueId, e1, a1, f2, e2, a2])
    await tx.query(`INSERT INTO factory_attempts (id,"taskId",stage,ordinal,position,status,"runId",reason) VALUES ($1,$2,'execute',1,1,'failed',$3,'primary'),($4,$5,'execute',1,1,'passed',$6,'fork')`, [a1, f1, parentId, a2, f2, factoryForkId])
    await tx.query('COMMIT')
  } catch (error) { await tx.query('ROLLBACK'); throw error } finally { tx.release() }
  const read = (threadRelation: 'side' | 'fork', chainRunIds: string[]) => readThreadFactoryTaskId(pool, { viewerId: owner.id, ownerId: owner.id, issueId, workspaceId: workspace.id, issue: { userId: owner.id, scope: 'workspace', scopeVersion: 1, workspaceId: workspace.id, ownershipState: 'bound' }, threadRelation, chainRunIds })
  try {
    assert.deepEqual([await read('side', [failedSideId, retryId]), await read('fork', [plainForkId]), await read('fork', [factoryForkId])], [null, null, f2])
  } finally {
    await pool.query(`DELETE FROM factory_tasks WHERE id=ANY($1::uuid[])`, [[f1, f2]])
  }
})

test('forkNote resolves web-submitted user messages by submissionId and cuts off multi-attempt chains accurately', async () => {
  const { forkNote } = await import('@/lib/thread-fork-context')
  const { readRunChain } = await import('@/lib/threads/read')
  const { workspace, agentId, issueId, rootId: run1, threadId } = await fixture()
  const msg1Id = randomUUID()
  const req1Id = randomUUID()
  await pool.query(
    `INSERT INTO coordinator_events (id, "userId", "issueId", kind, "dedupeKey", payload, tier, "deliveredAt")
     VALUES ($1, $2, $3, 'user_message', $4, $5::jsonb, 'background', now())`,
    [msg1Id, owner.id, issueId, `thread-sub-test:${msg1Id}`, JSON.stringify({ threadSubmission: { requestId: req1Id } })],
  )
  await pool.query(
    `INSERT INTO run_messages (id, "runId", "userId", text, origin, "mailboxWakeDepth", "deliveredAt")
     VALUES ($1, $2, $3, 'User follow-up in attempt 1', 'owner', 0, now())`,
    [msg1Id, run1, owner.id],
  )
  await pool.query(
    `INSERT INTO run_chunks (id, "runId", seq, chunk) VALUES ($1, $2, 1, $3::jsonb), ($4, $2, 2, $5::jsonb)`,
    [randomUUID(), run1, JSON.stringify({ type: 'text-start', id: 'r1-a1' }), randomUUID(), JSON.stringify({ type: 'text-delta', id: 'r1-a1', delta: 'Attempt 1 reply' })],
  )
  const run2 = await seedWorkRun(pool, { userId: owner.id, agentId, workspaceId: workspace.id, issueId, threadId })
  kept.push(run2)
  await pool.query(`UPDATE agent_runs SET "continuesRunId"=$1 WHERE id=$2`, [run1, run2])
  await pool.query(
    `INSERT INTO run_chunks (id, "runId", seq, chunk) VALUES ($1, $2, 1, $3::jsonb), ($4, $2, 2, $5::jsonb)`,
    [randomUUID(), run2, JSON.stringify({ type: 'text-start', id: 'r2-a1' }), randomUUID(), JSON.stringify({ type: 'text-delta', id: 'r2-a1', delta: 'Attempt 2 secret later reply' })],
  )

  const chain = await readRunChain(pool, owner.id, run2)
  assert.ok(chain)

  // Branch from web-submitted user message (identified by submissionId UUID, even when caller anchors on run2).
  const fromUserNote = await forkNote(pool, owner.id, chain, { runId: run2, itemId: req1Id }, 'full', 'Take another route')
  assert.ok(fromUserNote, 'forkNote must resolve user message by submissionId across multi-attempt chain')
  assert.equal(fromUserNote.sourceRunId, run1)
  assert.match(fromUserNote.note, /User follow-up in attempt 1/)
  assert.doesNotMatch(fromUserNote.note, /Attempt 2 secret later reply/)

  // Branch from attempt 1 agent message (scoped with run1 UUID even when caller passes run2).
  const fromAgentNote = await forkNote(pool, owner.id, chain, { runId: run2, itemId: `text:${run1}:r1-a1` }, 'full', 'Try alternative fix')
  assert.ok(fromAgentNote, 'forkNote must resolve run-scoped earlier attempt agent message')
  assert.equal(fromAgentNote.sourceRunId, run1)
  assert.match(fromAgentNote.note, /Attempt 1 reply/)
  assert.doesNotMatch(fromAgentNote.note, /Attempt 2 secret later reply/)
})

test('deviceWork correlates run_messages to owner coordinator_events without dropping control or bleeding across tenants', async () => {
  const { deviceWork } = await import('@/lib/device-link')
  const { agentId, issueId, rootId } = await fixture()
  const deviceId = randomUUID(), repoId = randomUUID()
  const remote = 'https://github.com/acme/device-work-corr.git'
  await pool.query(`INSERT INTO devices (id,"ownerId",name,kind,enabled,harnesses) VALUES ($1,$2,'local-corr','local',true,'[{"harness":"claude_code","installed":true}]'::jsonb)`, [deviceId, owner.id])
  await pool.query(`UPDATE agents SET "deviceId"=$2, harness='claude_code' WHERE id=$1`, [agentId, deviceId])
  await pool.query(`INSERT INTO device_repos (id,"deviceId","userId","repoPath","remoteUrl") VALUES ($1,$2,$3,$4,$5)`, [repoId, deviceId, owner.id, remoteKey(remote), remote])
  await pool.query(`UPDATE agent_runs SET status='running',"deviceId"=$2,"deviceRepoId"=$3,"agentDefinition"=$4::jsonb WHERE id=$1`, [
    rootId, deviceId, repoId, JSON.stringify({ harness: 'claude_code', model: 'claude-sonnet-4-6' }),
  ])

  await bindBranchAccounts(pool,owner.id,[rootId])
  // Seed a distracting earlier coordinator_events row without control, AND a cross-tenant steer+compact row.
  const distractorId = randomUUID()
  const foreignEventId = randomUUID()
  await pool.query(
    `INSERT INTO coordinator_events (id, "userId", "issueId", kind, "dedupeKey", payload, tier, "deliveredAt", "createdAt")
     VALUES
       ($1, $2, $3, 'user_message', $4, '{"text":"distractor"}'::jsonb, 'background', now(), now() - interval '10 seconds'),
       ($5, $6, $3, 'user_message', $7, '{"threadSubmission":{"delivery":"steer","control":{"kind":"compact","instructions":"foreign"}}}'::jsonb, 'background', now(), now() - interval '9 seconds')`,
    [distractorId, owner.id, issueId, `corr-dist:${distractorId}`, foreignEventId, outsider.id, `corr-foreign:${foreignEventId}`],
  )

  const compactMsgId = randomUUID()
  const slashMsgId = randomUUID()
  const composedMsgId = randomUUID()
  const plainMsgId = randomUUID()
  const crossTenantMsgId = randomUUID()

  await pool.query(
    `INSERT INTO coordinator_events (id, "userId", "issueId", kind, "dedupeKey", payload, tier, "deliveredAt")
     VALUES
       ($1, $2, $3, 'user_message', $4, $5::jsonb, 'background', now()),
       ($6, $2, $3, 'user_message', $7, $8::jsonb, 'background', now()),
       ($9, $2, $3, 'user_message', $10, $11::jsonb, 'background', now()),
       ($12, $13, $3, 'user_message', $14, $15::jsonb, 'background', now())`,
    [
      compactMsgId, owner.id, issueId, `corr-c:${compactMsgId}`, JSON.stringify({ threadSubmission: { control: { kind: 'compact', instructions: 'keep schemas' } } }),
      slashMsgId, `corr-s:${slashMsgId}`, JSON.stringify({ threadSubmission: { control: { kind: 'slash', name: 'review', args: 'src/' } } }),
      composedMsgId, `corr-t:${composedMsgId}`, JSON.stringify({ threadSubmission: { control: { kind: 'client_composed' } } }),
      // Deliberately insert a coordinator_events row with crossTenantMsgId under `outsider.id` to verify userId scoping!
      crossTenantMsgId, outsider.id, `corr-x:${crossTenantMsgId}`, JSON.stringify({ threadSubmission: { delivery: 'steer', control: { kind: 'compact', instructions: 'hijack' } } }),
    ],
  )
  await pool.query(
    `INSERT INTO run_messages (id, "runId", "userId", text, origin, "mailboxWakeDepth", "createdAt")
     VALUES
       ($1, $2, $3, '/compact keep schemas', 'owner', 0, now() - interval '4 seconds'),
       ($4, $2, $3, '/review src/', 'owner', 0, now() - interval '3 seconds'),
       ($5, $2, $3, '/login', 'owner', 0, now() - interval '2 seconds'),
       ($6, $2, $3, 'plain follow up', 'owner', 0, now() - interval '1 second'),
       ($7, $2, $3, 'owner message sharing id with foreign event', 'owner', 0, now())`,
    [compactMsgId, rootId, owner.id, slashMsgId, composedMsgId, plainMsgId, crossTenantMsgId],
  )

  const work = await deviceWork(deviceId, [], { activeTurnSteer: true, runControlCommands: true })
  const byId = new Map(work.commands.filter((c): c is Extract<typeof c, { messageId: string }> => 'messageId' in c).map(c => [c.messageId, c]))

  assert.deepEqual(byId.get(compactMsgId), { kind: 'compact', runId: rootId, messageId: compactMsgId, instructions: 'keep schemas' })
  assert.deepEqual(byId.get(slashMsgId), { kind: 'input', runId: rootId, messageId: slashMsgId, text: '/review src/', slashCommand: { name: 'review', args: 'src/' } })
  assert.deepEqual(byId.get(composedMsgId), { kind: 'input', runId: rootId, messageId: composedMsgId, text: '/login', clientComposed: true })
  assert.equal(byId.get(plainMsgId)?.kind, 'input', 'plain message must not inherit steer or compact control from unrelated rows')
  assert.equal(byId.get(crossTenantMsgId)?.kind, 'input', 'owner message must never inherit steer or compact control from another user coordinator_events row')
  assert.equal('clientComposed' in (byId.get(crossTenantMsgId) ?? {}), false)

  // Also verify listIssueRunChains excludes spawned side threads so task composer never gets hijacked.
  const side = await spawnThread(owner, rootId, { relation: 'side', fromMessageId: plainMsgId })
  assert.ok(side)
  kept.push(side.id)
  const { listIssueRunChains } = await import('@/lib/threads/read')
  const chains = await listIssueRunChains(pool, issueId, [owner.id], 20)
  assert.deepEqual(chains.map(c => c.rootRunId), [rootId], 'listIssueRunChains must exclude side threads from task conversation roots')
})

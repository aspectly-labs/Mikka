import assert from 'node:assert/strict'
import { bindBranchAccounts } from './support/thread-branch-fixture'
import { randomUUID } from 'node:crypto'
import { mock, test } from 'node:test'
import { DatabaseError } from 'pg'
import { afterDatabaseCommit } from '../lib/db/commit-effects'
import { pool } from '../lib/db'
import { remoteKey } from '@mikka/protocol/repository'
import { ownLiveRuntime } from './support/live-runtime'
import { seedAgent, seedBoundBot, seedIssue, seedWorkRun, seedUser, seedWorkspace } from './support/workspace-admin-db.js'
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
const lists = await import('../lib/live/lists')
const panels = await import('../lib/live/panels')
mock.module(new URL('../lib/live/lists.ts', import.meta.url).href, { namedExports: {
  ...lists, async runListChanged(db: object, id: string, preview?: boolean) {
    const { rows: [run] } = await pool.query('SELECT "issueId" FROM agent_runs WHERE id=$1', [id])
    afterDatabaseCommit(db, 'test:list:' + id, () => { effects.push(`list:${id}:${run?.issueId}`) })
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
const {
  askSideQuestion, bindSlackThread, listThreadChildren, sharedThread, threadToAutomation,
} = await import('../lib/thread-lifecycle.js')
const {
  createThreadShare, revokeThreadShares, deleteThread, patchThread, restoreThread,
} = await import('../lib/thread-lifecycle-owner.js')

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

test('metadata edits preserve the original task, its access policy and directory entry', async () => {
  const { rootId, workspace, issueId, threadId } = await fixture()
  effects.length = 0
  await assert.rejects(patchThread(owner, rootId, { folder: 'invalid\0' }),
    error => error instanceof Error && error.cause instanceof DatabaseError && error.cause.code === '22021')
  assert.deepEqual(effects, [])
  const patched = await patchThread(owner, threadId, { tags: ['a', 'b'], folder: 'Review' })
  assert.ok(patched)
  assert.equal(patched.id, rootId)
  assert.equal(patched.issueId, issueId)
  assert.deepEqual(effects, [`list:${rootId}:${issueId}`, 'run:' + rootId])
  assert.deepEqual(patched.tags, ['a', 'b'])
  assert.equal(patched.folder, 'Review')
  assert.deepEqual((await pool.query(`SELECT "parentKind","parentId" FROM resource_access_policies WHERE kind='thread' AND id=$1`, [rootId])).rows[0], { parentKind: 'task', parentId: issueId })
  assert.equal(await patchThread(outsider, rootId, { tags: [] }), null)
  const { conversationDirectory } = await import('../lib/conversation-directory')
  const { rows: [task] } = await pool.query('SELECT "issuedIdentifier" FROM issues WHERE id=$1', [issueId])
  const page = await conversationDirectory(pool, owner, workspace.id, { search: task.issuedIdentifier.toLowerCase() })
  assert.deepEqual(page.items.map(item => item.id), [rootId])
  await pool.query(`UPDATE issues SET content='{"attrs":{"mikka":{"deletedAt":"2026-10-01"}}}' WHERE id=$1`, [issueId])
  assert.equal(await patchThread(owner, rootId, { folder: null }), null)
})

test('soft-delete hides the thread from operations and restores inside the window', async () => {
  const { rootId } = await fixture()
  assert.equal(await deleteThread(owner, rootId), true)
  assert.equal(await askSideQuestion(owner, rootId, { question: 'What changed?' }), null)
  assert.equal(await patchThread(owner, rootId, { tags: [] }), null)
  assert.equal(await deleteThread(owner, rootId), null)
  assert.equal(await restoreThread(owner, rootId), true)
  const { rows: [row] } = await pool.query(`SELECT "deletedAt" FROM agent_runs WHERE id=$1`, [rootId])
  assert.equal(row.deletedAt, null)
  // Past the recovery window restore is a no-op.
  await pool.query(`UPDATE agent_runs SET "deletedAt"=now()-interval '40 days',"deletedBy"=$2 WHERE id=$1`, [rootId, owner.id])
  assert.equal(await restoreThread(owner, rootId), false)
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
  const deviceId = randomUUID()
  await pool.query(`INSERT INTO devices (id,"ownerId",name,kind,enabled,"sessionOpenedAt") VALUES ($1,$2,'Foreman','local',true,now())`, [deviceId, owner.id])
  const { readDeviceForemanCommand, relayForeman } = await import('../lib/threads/device-relay')
  const device = { ownerId: owner.id, deviceId, tokenId: randomUUID() }
  assert.deepEqual(await relayForeman(device, { action: 'configure', model: 'local' }), { configured: true })
  const question = 'Which port?'
  const original = 'Use port 4100\n' + 'Keep the port. '.repeat(500) + 'Do not expose it.'
  const messageId = randomUUID()
  await pool.query(`INSERT INTO run_messages (id,"runId","userId",text,"createdAt") VALUES
    ($1,$2,$3,$5,now()-interval '1 second'), ($4,$2,$3,'Changed to port 4200',now())`,
    [messageId,rootId,owner.id,randomUUID(),original])
  const request = { messageId, question, idempotencyKey: randomUUID() }
  assert.equal(await askSideQuestion(outsider, rootId, request), null)
  const receipt = await askSideQuestion(owner, rootId, request)
  assert.ok(receipt?.threadId && !receipt.duplicate && receipt.threadId !== threadId)
  assert.deepEqual(await askSideQuestion(owner, rootId, request), { ...receipt, duplicate: true })
  const { deviceForemanCommand } = await import('@mikka/protocol/device')
  const job = deviceForemanCommand.parse(await readDeviceForemanCommand(device))
  assert.deepEqual([job.threadId, job.workspaceId, job.botId, job.message], [receipt.threadId, workspace.id, botId, question])
  const { enrichSideNoteEvents } = await import('../lib/thread-commands')
  const pending = [{ sourceRunId: rootId, systemEvent: { kind: 'side_note' as const, sideThreadId: job.threadId, question, status: 'pending' as const } }]
  assert.deepEqual(await enrichSideNoteEvents(pool, owner.id, pending), pending)
  const { quote } = job
  assert.equal(quote, original)
  const answer = 'Port ' + quote.match(/\d+/)?.[0] + '.'
  assert.deepEqual(await relayForeman(device, { action: 'finish', attemptId: job.attemptId,
    result: { kind: 'answer', text: answer } }), { accepted: true })
  assert.deepEqual(await enrichSideNoteEvents(pool, outsider.id, pending), pending)
  assert.deepEqual(await enrichSideNoteEvents(pool, owner.id, pending), [{ sourceRunId: rootId,
    systemEvent: { ...pending[0].systemEvent, status: 'answered', answer } }])
  const recent = { question: 'Which port now?', idempotencyKey: randomUUID() }
  const latest = await askSideQuestion(owner, rootId, recent)
  await pool.query(`INSERT INTO run_messages (id,"runId","userId",text) VALUES ($1,$2,$3,'Changed after acceptance')`, [randomUUID(), rootId, owner.id])
  assert.deepEqual(await askSideQuestion(owner, rootId, recent), { ...latest, duplicate: true })
  const next = await readDeviceForemanCommand(device)
  assert.ok(next)
  assert.equal(next.threadId, latest?.threadId)
  assert.equal(next.quote, 'Changed to port 4200')
  assert.doesNotMatch(next.quote, /Changed after acceptance/)
  assert.deepEqual(await relayForeman(device, { action: 'finish', attemptId: next.attemptId,
    result: { kind: 'execution', text: 'Change the port' } }), { accepted: true })
  const {rows:[blocked]} = await pool.query('SELECT outcome,worker_run_id FROM factory_thread_turns WHERE thread_id=$1',[next.threadId])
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

  const apiKeyId = await bindBranchAccounts(pool,owner.id,[rootId])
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

  const { queueRun } = await import('../lib/agent-runs')
  const { builtinAgentProfileSelection } = await import('../lib/factory/agent-profile-definition')
  const { runId } = await queueRun(owner.id, { issueId, agentId, repo: remote, apiKeyId, model: 'gpt-5.4',
    agentProfile: builtinAgentProfileSelection({ ownerId: owner.id, workspaceId: workspace.id }, { id: apiKeyId, harness: 'codex', model: 'gpt-5.4', source: { kind: 'api_key', keyId: apiKeyId } }),
    note: 'Trace helper X in the repository', readOnly: true, requestKey: randomUUID() })
  // Exercise continuation of an existing side relation independently of new-question intake.
  const { rows: [side] } = await pool.query(`UPDATE agent_runs SET "parentRunId"=$2,"threadRelation"='side'
    WHERE id=$1 RETURNING *`, [runId, rootId])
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
  const seat = await change(followUp.runId, { model: 'shared-model', source: { kind: 'subscription', connectionId } })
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

test('deviceWork correlates run_messages to owner coordinator_events without dropping control or bleeding across tenants', async () => {
  const { deviceWork } = await import('@/lib/device-link')
  const { agentId, issueId, rootId, workspace } = await fixture()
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

  const side = await seedWorkRun(pool, { userId: owner.id, agentId, workspaceId: workspace.id, issueId,
    parentRunId: rootId, threadRelation: 'side', sourceMessageId: plainMsgId })
  kept.push(side)
  const { listIssueRunChains } = await import('@/lib/threads/read')
  const chains = await listIssueRunChains(pool, issueId, [owner.id], 20)
  assert.deepEqual(chains.map(c => c.rootRunId), [rootId], 'listIssueRunChains must exclude side threads from task conversation roots')
})

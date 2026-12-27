// #438 A/C/F: masking checked by writing through the real code paths and reading the rows back.
// Uses an ephemeral local WORKSPACE_SECRETS_KEY and flips MIKKA_BYO_E2B_KEY on for this process only.
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { gunzipSync, gzipSync } from 'node:zlib'
import test from 'node:test'
import { dbUrl, seedBot, seedIssue, seedUser, seedWorkRun, seedWorkspace } from './support/workspace-admin-db'
import { createTestDatabase, dropTestDatabase } from './support/drop-test-database'

test('#438 masking write-then-read-back', { skip: !dbUrl }, async t => {
  const saved = { key: process.env.WORKSPACE_SECRETS_KEY, flag: process.env.MIKKA_BYO_E2B_KEY, edition: process.env.MIKKA_EDITION }
  process.env.MIKKA_EDITION = 'community'
  process.env.WORKSPACE_SECRETS_KEY = randomBytes(32).toString('hex')
  process.env.MIKKA_BYO_E2B_KEY = '1'
  const { Pool } = await import('pg')
  const pool = new Pool({ connectionString: dbUrl, max: 3 })
  const { pool: appPool } = await import('../lib/db')
  const { workspacePool } = await import('../lib/workspace-db')
  t.after(async () => {
    for (const [name, value] of [['WORKSPACE_SECRETS_KEY', saved.key], ['MIKKA_BYO_E2B_KEY', saved.flag], ['MIKKA_EDITION', saved.edition]] as const) if (value === undefined) delete process.env[name]; else process.env[name] = value
    await Promise.all([pool.end(), appPool.end(), workspacePool.end()])
  })
  const store = await import('../lib/secrets/store')
  const e2b = await import('../lib/secrets/e2b')
  const runtime = await import('../lib/secrets/runtime')
  const { hashDeviceToken } = await import('../lib/device-link')

  const admin = await seedUser(pool, 'admin')
  const ws = await seedWorkspace(pool, admin, [{ userId: admin, role: 'admin' }])
  const SECRET = 'sk_live_' + randomBytes(12).toString('hex')
  const E2B_KEY = 'e2b_' + randomBytes(16).toString('hex')
  await store.createWorkspaceSecret(admin, ws.id, { name: 'API_TOKEN', kind: 'secret', value: SECRET })
  await e2b.setE2BKey(admin, ws.id, { apiKey: E2B_KEY }, { verify: async () => ({ ok: true }) })

  await t.test('platform E2B billing preserves default secret isolation and masks outputs', async () => {
    const env = { WORKSPACE_SECRETS_KEY: process.env.WORKSPACE_SECRETS_KEY, MIKKA_BYO_E2B_KEY: '0' }
    const injected = await runtime.taskSecretInjection(ws.id, null, env)
    assert.equal(injected.env.API_TOKEN, undefined)
    assert.deepEqual(injected.secretNames, [])
    assert.deepEqual(injected.unavailable, ['API_TOKEN'])
    assert.deepEqual(injected.protectedSecrets, [])
    const mask = await runtime.workspaceSecretMasker(ws.id, env)
    assert.ok(!mask(SECRET).includes(SECRET))
    assert.deepEqual(await runtime.taskSecretInjection(ws.id, null, {}), { env: {}, secretNames: [], protectedSecrets: [], unavailable: [] })
  })

  // A cloud run keeps its persisted workspace and its original claim token's authority.
  const device = (await pool.query(`insert into devices (id,name,"ownerId",kind) values (gen_random_uuid(),'cloud',$1,'cloud') returning id`, [admin])).rows[0].id as string
  await pool.query(`insert into cloud_machines ("workspaceId","ownerId","operationId","deviceId") values ($1,$2,gen_random_uuid(),$3)`, [ws.id, admin, device])
  const token = 'dt_' + randomBytes(24).toString('hex')
  const claimTokenId = (await pool.query(`insert into device_tokens (id,"userId","tokenHash","boundDeviceId","boundWorkspaceId","expiresAt") values (gen_random_uuid(),$1,$2,$3,$4,now()+interval '1 hour') returning id`, [admin, hashDeviceToken(token), device, ws.id])).rows[0].id as string
  const agent = (await pool.query(`insert into agents (id,"userId",harness,name) values (gen_random_uuid(),$1,'codex','a') returning id`, [admin])).rows[0].id as string
  // Output writes belong to a claimed live run, including its active lease.
  const newRun = (issueId?: string) => seedWorkRun(pool, { userId: admin, workspaceId: ws.id, agentId: agent, issueId,
    deviceId: device, deviceTokenId: claimTokenId, status: 'running', leaseExpiresAt: new Date(Date.now() + 600_000) })
  const call = (method: string, path: string, body: unknown) => new Request(`http://localhost${path}`, { method, headers: { authorization: `Bearer ${token}`, 'x-mikka-device-session': '1', 'content-type': 'application/json' }, body: JSON.stringify(body) })
  await t.test('claimed subscription turns persist once, with no Mikka charge', async () => {
    const { POST } = await import('../app/v1/runs/[runId]/events/route')
    const send = async (runId: string, fromSeq: number, chunks: Record<string, unknown>[]) => {
      const response = await POST(call('POST', `/v1/runs/${runId}/events`, { fromSeq, chunks }), { params: Promise.resolve({ runId }) })
      assert.equal(response.status, 200)
    }
    const [runId, otherRunId] = await Promise.all([newRun(), newRun()])
    const threadFor = async (id: string) => (await pool.query<{ thread_id: string }>('SELECT thread_id FROM agent_runs WHERE id=$1', [id])).rows[0]!.thread_id
    const [threadId, otherThreadId] = await Promise.all([threadFor(runId), threadFor(otherRunId)])
    assert.notEqual(threadId, otherThreadId)
    const [connection, binding, messageId, nextMessageId] = Array.from({ length: 4 }, () => randomUUID())
    await pool.query(`INSERT INTO byos_connections (id,"ownerId","workspaceId",provider,state,epoch,"secretName","secretDigest","providerSubject")
      VALUES ($1,$2,$3,'codex','connected',1,$4,$5,'fixture')`, [connection, admin, ws.id, `fixture-${connection}`, 'a'.repeat(64)])
    await pool.query(`INSERT INTO byos_bindings (id,"ownerId","workspaceId","consumerId","connectionId","connectionRevision",route,"modelId")
      VALUES ($1,$2,$3,$4,$5,1,'codex_cli','gpt-5')`, [binding, admin, ws.id, agent, connection])
    await pool.query(`INSERT INTO byos_native_runs ("runId","bindingId") VALUES ($1,$2)`, [runId, binding])
    const usage = (inputTokens: number, outputTokens: number, model?: string) => ({ type: 'data-usage',
      data: { inputTokens: 999, outputTokens: 999, turnUsage: { inputTokens, outputTokens },
        costUsd: 12, billingSource: 'credits', runId: otherRunId, messageId: 'forged-attribution', model } })
    await send(runId, 1, [{ type: 'start', messageId }])
    const tail = [usage(23, 7, 'gpt-6-luna'), { type: 'start', messageId: nextMessageId }, usage(9, 2)]
    await send(runId, 2, tail)
    await send(runId, 2, tail)
    await send(otherRunId, 2, tail)
    await send(runId, 5, [{ type: 'data-usage', data: { inputTokens: 999, outputTokens: 999 } }])
    const { rows } = await pool.query(`SELECT "usageRunId","usageThreadId","usageMessageId",model,"billingSource",
      "costMicroUsd","freeMicroUsd"::int AS free,"purchasedMicroUsd"::int AS purchased,"holdMicroUsd"::int AS held,
      "inputTokens"::int AS input,"outputTokens"::int AS output FROM hosted_usage WHERE "usageRunId"=ANY($1::uuid[]) ORDER BY id`, [[runId, otherRunId]])
    const row = { usageRunId: runId, usageThreadId: threadId, billingSource: 'subscription',
      costMicroUsd: null, free: 0, purchased: 0, held: 0 }
    assert.deepEqual(rows, [{ ...row, usageMessageId: messageId, model: 'gpt-6-luna', input: 23, output: 7 },
      { ...row, usageMessageId: nextMessageId, model: 'unknown', input: 9, output: 2 }])

    // A gateway run owns its receipt even if the daemon's outbox arrives after
    // the run-bound token expires. Existing direct-run receipts stay readable.
    await pool.query(`INSERT INTO byos_native_runs ("runId","bindingId") VALUES ($1,$2)`, [otherRunId, binding])
    await pool.query(`INSERT INTO model_gateway_tokens ("tokenHash","runId","ownerId","workspaceId",harness,model,"sourceKind","expiresAt","deviceId")
      VALUES ($1,$2,$3,$4,'codex','gpt-5','subscription',now()-interval '1 minute',$5)`,
      [randomBytes(32).toString('hex'), otherRunId, admin, ws.id, device])
    const { db } = await import('../lib/db')
    const { recordExternalModelUsage } = await import('../lib/model-gateway/ledger')
    const gatewayReceipt = randomUUID()
    await recordExternalModelUsage(db, { id: gatewayReceipt, workspaceId: ws.id, ownerId: admin, runId: otherRunId,
      threadId: otherThreadId, model: 'gpt-5', messageId, source: 'subscription', cost: null,
      usage: { inputTokens: 23, outputTokens: 7, cacheReadTokens: null, cacheWriteTokens: null } })
    await send(otherRunId, 5, [usage(23, 7, 'gpt-5')])
    assert.deepEqual((await pool.query('SELECT id FROM hosted_usage WHERE "usageRunId"=$1', [otherRunId])).rows, [{ id: gatewayReceipt }])
  })
  await t.test('Claude subscription input includes both prompt-cache buckets', async () => {
    const { POST } = await import('../app/v1/runs/[runId]/events/route')
    const runId = await newRun()
    const [connection, binding, messageId] = Array.from({ length: 3 }, () => randomUUID())
    await pool.query(`INSERT INTO byos_connections (id,"ownerId","workspaceId",provider,state,epoch,"secretName","secretDigest","providerSubject")
      VALUES ($1,$2,$3,'claude','connected',1,$4,$5,'fixture')`, [connection, admin, ws.id, `fixture-${connection}`, 'a'.repeat(64)])
    await pool.query(`INSERT INTO byos_bindings (id,"ownerId","workspaceId","consumerId","connectionId","connectionRevision",route,"modelId")
      VALUES ($1,$2,$3,$4,$5,1,'claude_code_cli','claude-fixture')`, [binding, admin, ws.id, agent, connection])
    await pool.query('INSERT INTO byos_native_runs ("runId","bindingId") VALUES ($1,$2)', [runId, binding])
    const result = await POST(call('POST', `/v1/runs/${runId}/events`, { fromSeq: 1, chunks: [
      { type: 'start', messageId },
      { type: 'data-usage', data: { inputTokens: 10, outputTokens: 3, cacheReadTokens: 80, cacheWriteTokens: 20 } },
      { type: 'data-usage', data: { inputTokens: 7, outputTokens: 1 } },
    ] }), { params: Promise.resolve({ runId }) })
    assert.equal(result.status, 200)
    const { rows } = await pool.query(`SELECT "inputTokens"::int AS input,"outputTokens"::int AS output,
      "cacheReadTokens"::int AS read,"cacheWriteTokens"::int AS write FROM hosted_usage WHERE "usageRunId"=$1 ORDER BY id`, [runId])
    assert.deepEqual(rows, [{ input: 110, output: 3, read: 80, write: 20 }, { input: 7, output: 1, read: null, write: null }])
  })
  /** The row is committed before Next's `after()` (the wake-up) runs; outside a request it throws. */
  const afterOnly = (error: unknown) => { if (!String((error as Error)?.message).includes('outside a request scope')) throw error }
  const noPlain = (label: string, text: string) => {
    assert.ok(!text.includes(SECRET), `${label}: secret in plaintext`)
    assert.ok(!text.includes(SECRET.slice(0, 12)), `${label}: secret prefix in plaintext`)
    assert.ok(!text.includes(E2B_KEY), `${label}: E2B key in plaintext`)
  }

  await t.test('C: the workspace E2B key is masked like a secret', async () => {
    const mask = await runtime.workspaceSecretMasker(ws.id)
    assert.equal(mask(`key ${E2B_KEY}`), 'key [secret:E2B_API_KEY]')
  })

  await t.test('preparation telemetry and a replay keep the claimed Run preparing until a fresh execution event', async () => {
    const { persistRunEventBatch } = await import('../lib/secrets/run-events')
    const { identityMasker } = await import('../lib/secrets/mask')
    const runId = await newRun()
    const prepare = () => pool.query("UPDATE agent_runs SET status='preparing' WHERE id=$1", [runId])
    const status = async () => (await pool.query('SELECT status FROM agent_runs WHERE id=$1', [runId])).rows[0].status
    await prepare()
    const preparing = [{ type: 'data-run-state', transient: true, data: { state: 'preparing' } }]
    await persistRunEventBatch(runId, 1, preparing, identityMasker)
    assert.equal(await status(), 'preparing', 'reporting preparation must not announce execution')
    await persistRunEventBatch(runId, 2, [{ type: 'start', messageId: 'progress' },
      { type: 'data-run-stage', data: { stage: 'repository', ms: 15, ok: true } }], identityMasker)
    assert.equal(await status(), 'preparing', 'a message opened for repository timing is still preparation')
    const execution = [{ type: 'text-delta', id: 'turn', delta: 'Fixture reply' }]
    await persistRunEventBatch(runId, 4, execution, identityMasker)
    assert.equal(await status(), 'running', 'older daemons can establish execution with agent output')
    await prepare()
    await persistRunEventBatch(runId, 4, execution, identityMasker)
    assert.equal(await status(), 'preparing', 'a previously stored batch must not reapply its transition')
    await persistRunEventBatch(runId, 5, [{ type: 'data-run-state', transient: true, data: { state: 'running' } }], identityMasker)
    assert.equal(await status(), 'running', 'an explicit running state still establishes execution')
  })

  await t.test('only a live claim can persist progress from its admitted Goal and native session', async () => {
    const { POST } = await import('../app/v1/runs/[runId]/events/route')
    const { MIN_DAEMON_VERSION } = await import('@mikka/protocol/device')
    const runId = await newRun(), goalId = randomUUID(), sessionId = 'native-goal-session'
    const goal = { id: goalId, runId, objective: 'Verify the fixture', tokenBudget: 1_000 }
    await pool.query(`UPDATE agent_runs SET "sessionId"=$2,"agentDefinition"=$3 WHERE id=$1`,
      [runId, sessionId, JSON.stringify({ harness: 'codex', codexGoal: goal })])
    const siblingToken = `fixture-${randomUUID()}`
    await pool.query('INSERT INTO device_tokens (id,"userId","tokenHash") VALUES ($1,$2,$3)', [randomUUID(), admin, hashDeviceToken(siblingToken)])
    const { PATCH } = await import('../app/v1/runs/[runId]/route')
    const parameters = { params: Promise.resolve({ runId }) }
    const bodyRequest = (method: string, path: string, body: unknown, auth = token) => new Request(`http://localhost/v1/runs/${runId}${path}`, {
      method, headers: { authorization: `Bearer ${auth}`, 'x-mikka-device-session': '1', 'x-mikka-client-version': MIN_DAEMON_VERSION, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    const patch = (nativeId: string | null, auth = token) => PATCH(bodyRequest('PATCH', '', { state: 'running', sessionId: nativeId }, auth), parameters)
    assert.equal((await patch('different-native-session', siblingToken)).status, 404)
    assert.equal((await patch('different-native-session')).status, 204)
    assert.equal((await patch(null)).status, 204)
    assert.equal((await patch(sessionId)).status, 204)
    assert.equal((await pool.query('SELECT "sessionId" FROM agent_runs WHERE id=$1', [runId])).rows[0].sessionId, sessionId)
    const progress = { goalId, sessionId, status: 'complete', tokensUsed: 150, timeUsedSeconds: 10 }
    const send = (fromSeq: number, data = progress, auth = token) =>
      POST(bodyRequest('POST', '/events', { fromSeq, chunks: [{ type: 'data-codex-goal', data }] }, auth), parameters)
    assert.equal((await send(1, progress, siblingToken)).status, 400)
    assert.equal((await send(1, { ...progress, goalId: randomUUID() })).status, 400)
    assert.equal((await send(1, { ...progress, sessionId: 'different-native-session' })).status, 400)
    assert.equal((await send(1)).status, 200)
    assert.equal((await send(1)).status, 200)
    assert.equal((await send(3)).status, 200)
    assert.equal((await send(2, { ...progress, status: 'active', tokensUsed: 100 })).status, 200)
    const { readThreadChunks } = await import('../lib/thread-chunks')
    const { readLatestThreadHistory } = await import('../lib/thread-history-read')
    const full = await readThreadChunks([runId], null)
    const history = await readLatestThreadHistory([runId], undefined)
    assert.equal(full.chunks.length, 3)
    assert.equal(history.chunks.length, 3)
    for (const read of [full, history]) {
      assert.doesNotMatch(JSON.stringify(read), /native-goal-session|tokensUsed|data-codex-goal/)
    }
    const captureId = randomUUID()
    await pool.query(`INSERT INTO run_captures (id,"userId","runId",kind,"contentType",source,status,title)
      VALUES ($1,$2,$3,'video','video/mp4','cloud_computer','recording','Goal fixture')`, [captureId, admin, runId])
    const complete = await import('../app/v1/runs/[runId]/complete/route')
    const completion = (auth: string) => complete.POST(bodyRequest('POST', '/complete', { stopReason: 'goal_finished' }, auth), parameters)
    assert.equal((await completion(siblingToken)).status, 404)
    assert.equal((await pool.query('SELECT status FROM run_captures WHERE id=$1', [captureId])).rows[0].status, 'recording')
    await pool.query('UPDATE agent_runs SET "leaseExpiresAt"=now() WHERE id=$1', [runId])
    assert.equal((await patch(sessionId)).status, 404)
    assert.equal((await completion(token)).status, 404)
    assert.equal((await pool.query('SELECT status FROM run_captures WHERE id=$1', [captureId])).rows[0].status, 'recording')
    await pool.query('DELETE FROM run_captures WHERE id=$1', [captureId])
    assert.equal((await send(4)).status, 400)
    const { rows } = await pool.query('SELECT seq,data FROM run_goal_progress WHERE run_id=$1', [runId])
    assert.deepEqual(rows, [{ seq: 3, data: progress }])
  })

  await t.test('an owner Goal pause reaches only the admitted device lease until it settles', async () => {
    const issueId = await seedIssue(pool, admin, ws.id, { registered: true })
    const runId = await newRun(issueId), goalId = randomUUID(), sessionId = 'native-pause-fixture'
    const goal = { id: goalId, runId, objective: 'Verify and pause the fixture.', tokenBudget: 1_000 }
    await pool.query(`UPDATE agent_runs SET "sessionId"=$2,"agentDefinition"=$3 WHERE id=$1`,
      [runId, sessionId, { harness: 'codex', codexGoal: goal }])
    const { MIN_DAEMON_VERSION, CODEX_GOAL_HEADER } = await import('@mikka/protocol/device')
    const { POST } = await import('../app/v1/runs/[runId]/events/route')
    const { GET } = await import('../app/v1/devices/[deviceId]/commands/route')
    const { POST: complete } = await import('../app/v1/runs/[runId]/complete/route')
    const { requestThreadGoalPause } = await import('../lib/thread-goal-pause')
    const { desktopActionSchemas } = await import('../lib/desktop-rpc/schemas')
    const { readThreadGoal } = await import('../lib/thread-goal-view')
    const progress = async (fromSeq: number, status: 'active' | 'paused') => POST(new Request(`http://localhost/v1/runs/${runId}/events`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'x-mikka-device-session': '1', 'x-mikka-client-version': MIN_DAEMON_VERSION, 'content-type': 'application/json' },
      body: JSON.stringify({ fromSeq, chunks: [{ type: 'data-codex-goal', data: { goalId, sessionId, status, tokensUsed: 12, timeUsedSeconds: 1 } }] }),
    }), { params: Promise.resolve({ runId }) })
    assert.equal((await progress(1, 'active')).status, 200)
    assert.equal(desktopActionSchemas['agents.pauseThreadGoal'].safeParse([{ issueId, runId, goalId, expectedOwnerId: admin, expectedWorkspaceId: ws.id }]).success, true)
    await assert.rejects(requestThreadGoalPause(admin, randomUUID(), issueId, runId, goalId), { code: 'issueNotFound' })
    await assert.rejects(requestThreadGoalPause(admin, ws.id, issueId, runId, randomUUID()), { code: 'threadDeliveryUnavailable' })
    await pool.query(`UPDATE agent_runs SET "leaseExpiresAt"=clock_timestamp()+interval '2 seconds' WHERE id=$1`, [runId])
    const locker = await pool.connect()
    let pauseResult: Promise<unknown> | undefined
    try {
      await locker.query('BEGIN')
      await locker.query('SELECT id FROM agent_runs WHERE id=$1 FOR UPDATE', [runId])
      const { rows: [{ pid }] } = await locker.query('SELECT pg_backend_pid() AS pid')
      pauseResult = requestThreadGoalPause(admin, ws.id, issueId, runId, goalId).then(() => null, error => error)
      let blockedBeforeExpiry = false
      for (let attempt = 0; attempt < 100 && !blockedBeforeExpiry; attempt++) {
        const { rows: [{ blocked }] } = await pool.query(`SELECT EXISTS (SELECT 1 FROM pg_stat_activity a, agent_runs r
          WHERE r.id=$1 AND a.xact_start < r."leaseExpiresAt" AND $2=ANY(pg_blocking_pids(a.pid))) AS blocked`, [runId, pid])
        blockedBeforeExpiry = blocked
        if (!blocked) await delay(10)
      }
      assert.ok(blockedBeforeExpiry, 'Pause must start with a live lease and wait for the run lock')
      await pool.query(`SELECT pg_sleep(greatest(0, extract(epoch FROM "leaseExpiresAt" - clock_timestamp()))) FROM agent_runs WHERE id=$1`, [runId])
    } finally {
      await locker.query('ROLLBACK')
      locker.release()
    }
    assert.equal((await pauseResult as { code?: string } | null)?.code, 'threadDeliveryUnavailable')
    assert.equal((await readThreadGoal(pool, admin, ws.id, [runId]))?.status, 'active')
    await pool.query(`UPDATE agent_runs SET "leaseExpiresAt"=now()+interval '10 minutes' WHERE id=$1`, [runId])
    await requestThreadGoalPause(admin, ws.id, issueId, runId, goalId)
    assert.equal((await readThreadGoal(pool, admin, ws.id, [runId]))?.status, 'pausing')
    const siblingToken = `fixture-${randomUUID()}`
    await pool.query('INSERT INTO device_tokens (id,"userId","tokenHash") VALUES ($1,$2,$3)', [randomUUID(), admin, hashDeviceToken(siblingToken)])
    const commands = async (capable: boolean, auth = token) => {
      const request = new Request(`http://localhost/v1/devices/${device}/commands`, { headers: {
        authorization: `Bearer ${auth}`, 'x-mikka-device-session': '1', 'x-mikka-client-version': MIN_DAEMON_VERSION,
        ...(capable ? { [CODEX_GOAL_HEADER]: '1' } : {}),
      } })
      const response = await GET(request, { params: Promise.resolve({ deviceId: device }) })
      assert.equal(response.status, 200)
      const payload = await response.json()
      return payload.commands.filter((command: { runId: string; kind: string }) => command.runId === runId && command.kind === 'pause_goal')
    }
    assert.deepEqual(await commands(false), [])
    assert.deepEqual(await commands(true, siblingToken), [])
    assert.deepEqual(await commands(true), [{ kind: 'pause_goal', runId, goalId }])
    assert.equal((await progress(2, 'paused')).status, 200)
    assert.equal((await readThreadGoal(pool, admin, ws.id, [runId]))?.status, 'pausing')
    const request = new Request(`http://localhost/v1/runs/${runId}/complete`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'x-mikka-device-session': '1', 'x-mikka-client-version': MIN_DAEMON_VERSION, 'content-type': 'application/json' },
      body: JSON.stringify({ stopReason: 'goal_stopped' }),
    })
    const { createRequestScope, runRequestScope } = await import('../apps/api/src/context')
    const stopped = await runRequestScope(createRequestScope(request), () => complete(request, { params: Promise.resolve({ runId }) }))
    assert.equal(stopped.status, 204)
    await requestThreadGoalPause(admin, ws.id, issueId, runId, goalId)
    assert.deepEqual(await commands(true), [])
    assert.deepEqual(await readThreadGoal(pool, admin, ws.id, [runId]), { ...goal, status: 'paused', usage: { tokensUsed: 12, timeUsedSeconds: 1 } })
  })

  await t.test('mobile steps read masked tool output and source timing through a retried event batch', async () => {
    const events = await import('../app/v1/runs/[runId]/events/route')
    const { threadItems } = await import('../lib/issue-run-conversation')
    const runId = await newRun()
    const chunks = [
      { type: 'tool-input-available', toolCallId: 'command', toolName: 'bash', input: { command: 'print result' } },
      { type: 'tool-output-available', toolCallId: 'command', toolDurationMs: 1250,
        output: { stdout: `${SECRET} ${Buffer.from(SECRET).toString('base64')} ${E2B_KEY}` } },
    ]
    for (let retry = 0; retry < 2; retry++) {
      const response = await events.POST(call('POST', `/v1/runs/${runId}/events`, { fromSeq: 1, chunks }), { params: Promise.resolve({ runId }) })
      assert.equal(response.status, 200)
    }
    const { rows } = await pool.query('select chunk, "createdAt" as at from run_chunks where "runId"=$1 order by seq', [runId])
    assert.equal(rows.length, 2)
    const [item] = await threadItems(rows, [])
    assert.ok(item.kind === 'steps')
    assert.equal(item.steps[0].ms, 1250)
    assert.equal(item.steps[0].failed, false)
    const output = item.steps[0].output!
    noPlain('mobile tool output', output)
    assert.ok(!output.includes(Buffer.from(SECRET).toString('base64')))
    assert.equal(output, '{\n  "stdout": "[secret:API_TOKEN] [secret:API_TOKEN] [secret:E2B_API_KEY]"\n}')
  })

  await t.test('A: a secret (and its base64) split over deltas of one batch never reaches run_chunks or lastReply', async () => {
    const events = await import('../app/v1/runs/[runId]/events/route')
    for (const split of ['two', 'chars'] as const) {
      const runId = await newRun()
      const text = `here is ${SECRET} and b64 ${Buffer.from(SECRET).toString('base64')} done`
      const pieces = split === 'two' ? [text.slice(0, text.indexOf(SECRET) + 10), text.slice(text.indexOf(SECRET) + 10)] : [...text]
      let seq = 1
      const post = async (chunks: Record<string, unknown>[]) => {
        const response = await events.POST(call('POST', `/v1/runs/${runId}/events`, { fromSeq: seq, chunks }), { params: Promise.resolve({ runId }) })
        assert.equal(response.status, 200, await response.clone().text())
        seq += chunks.length
      }
      await post([{ type: 'text-start', id: 'p1' }, ...pieces.map(delta => ({ type: 'text-delta', id: 'p1', delta })), { type: 'text-end', id: 'p1' }])
      const { rows } = await pool.query(`select chunk from run_chunks where "runId"=$1 order by seq`, [runId])
      const stored = JSON.stringify(rows)
      noPlain(`${split} run_chunks`, stored)
      const joined = rows.map(row => row.chunk.type === 'text-delta' ? row.chunk.delta : '').join('')
      assert.equal(joined, 'here is [secret:API_TOKEN] and b64 [secret:API_TOKEN] done', split)
      const { rows: [run] } = await pool.query(`select "lastReply" from agent_runs where id=$1`, [runId])
      noPlain(`${split} lastReply`, run.lastReply)
      assert.equal(run.lastReply, 'here is [secret:API_TOKEN] and b64 [secret:API_TOKEN] done')
    }
  })

  await t.test('A: the raw value inside one delta is masked, and a re-sent batch does not append twice', async () => {
    const events = await import('../app/v1/runs/[runId]/events/route')
    const runId = await newRun()
    const send = (fromSeq: number, delta: string) => events.POST(call('POST', `/v1/runs/${runId}/events`, { fromSeq, chunks: [{ type: 'text-delta', id: 'p', delta }] }), { params: Promise.resolve({ runId }) })
    await send(1, `x ${SECRET} y`)
    await send(1, `x ${SECRET} y`)
    const { rows } = await pool.query(`select chunk->>'delta' as d from run_chunks where "runId"=$1 order by seq`, [runId])
    assert.deepEqual(rows.map(row => row.d), ['x [secret:API_TOKEN] y'])
    const { rows: [run] } = await pool.query(`select "lastReply" from agent_runs where id=$1`, [runId])
    assert.equal(run.lastReply, 'x [secret:API_TOKEN] y')
  })

  await t.test('binary tool output cannot block event delivery or subsequent text', async () => {
    const { persistRunEventBatch } = await import('../lib/secrets/run-events')
    const { identityMasker } = await import('../lib/secrets/mask')
    const runId = await newRun()
    const chunks = [
      { type: 'tool-output-available', toolCallId: 'binary', output: { parts: ['DIRC\u0000binary', 'literal \\u0000', 'emoji 🐱'] } },
      { type: 'text-delta', id: 'p', delta: 'Done\u0000 safely' },
    ]
    await persistRunEventBatch(runId, 1, chunks, identityMasker)
    await persistRunEventBatch(runId, 1, chunks, identityMasker)
    await persistRunEventBatch(runId, 3, [{ type: 'text-delta', id: 'p', delta: ' and delivered' }], identityMasker)
    const { rows } = await pool.query('select chunk from run_chunks where "runId"=$1 order by seq', [runId])
    assert.equal(rows.length, 3)
    assert.deepEqual(rows[0].chunk.output.parts, ['DIRC�binary', 'literal \\u0000', 'emoji 🐱'])
    const { rows: [run] } = await pool.query('select "lastReply" from agent_runs where id=$1', [runId])
    assert.equal(run.lastReply, 'Done� safely and delivered')
  })

  await t.test('F: PATCH error, checkpoint text, report, artifact, read back masked', async () => {
    const runId = await newRun()
    const runRoute = await import('../app/v1/runs/[runId]/route')
    const patch = await runRoute.PATCH(call('PATCH', `/v1/runs/${runId}`, { state: 'running', error: `boom ${SECRET}` }), { params: Promise.resolve({ runId }) })
    assert.equal(patch.status, 204)
    const { rows: [run] } = await pool.query(`select error from agent_runs where id=$1`, [runId])
    assert.equal(run.error, 'boom [secret:API_TOKEN]')

    // A failed run's reason (the terminal patch, just before /complete) is kept, masked;
    // the patch does not move the run's state, and the first reason wins.
    const failedRun = await newRun()
    const before = (await pool.query(`select status from agent_runs where id=$1`, [failedRun])).rows[0].status
    const failed = await runRoute.PATCH(call('PATCH', `/v1/runs/${failedRun}`, { state: 'failed', error: `docker create timed out ${SECRET}` }), { params: Promise.resolve({ runId: failedRun }) })
    assert.equal(failed.status, 204)
    await runRoute.PATCH(call('PATCH', `/v1/runs/${failedRun}`, { state: 'failed', error: 'a later reason' }), { params: Promise.resolve({ runId: failedRun }) })
    const { rows: [failedRow] } = await pool.query(`select error, status from agent_runs where id=$1`, [failedRun])
    assert.equal(failedRow.error, 'docker create timed out [secret:API_TOKEN]')
    assert.equal(failedRow.status, before)

    const checkpoint = await import('../app/v1/runs/[runId]/checkpoint/route')
    const diff = `--- a/.env\n+++ b/.env\n@@ -0,0 +1 @@\n+API_TOKEN=${SECRET}\n`
    const cp = await checkpoint.POST(call('POST', `/v1/runs/${runId}/checkpoint`, { baseCommit: 'a'.repeat(40), patch: gzipSync(diff).toString('base64'), files: 1, takenAt: new Date().toISOString() }), { params: Promise.resolve({ runId }) })
    assert.equal(cp.status, 200, await cp.clone().text())
    const { rows: [saved] } = await pool.query(`select patch, files, "takenAt" from run_checkpoints where "runId"=$1`, [runId])
    assert.deepEqual(await cp.json(), { runId, takenAt: saved.takenAt.toISOString() })
    noPlain('checkpoint', gunzipSync(saved.patch).toString('utf8'))
    assert.ok(gunzipSync(saved.patch).toString('utf8').includes('+API_TOKEN=[secret:API_TOKEN]'))

    const bomb = await checkpoint.POST(call('POST', `/v1/runs/${runId}/checkpoint`, { baseCommit: 'a'.repeat(40), patch: Buffer.from([0x1f, 0x8b, 8, 0, 1, 2, 3]).toString('base64'), files: 1, takenAt: new Date().toISOString() }), { params: Promise.resolve({ runId }) })
    assert.equal(bomb.status, 422, 'a gzip stream that cannot be inflated is refused, not stored unmasked')

    const worker = await import('../lib/mcp/worker')
    await worker.report({ id: runId, userId: admin, botId: null, issueId: null }, `done, used ${SECRET}`).catch(afterOnly)
    const { rows: reports } = await pool.query(`select * from coordinator_events where "userId"=$1`, [admin])
    assert.ok(reports.length > 0, 'report stored')
    noPlain('report', JSON.stringify(reports))
    assert.ok(JSON.stringify(reports).includes('[secret:API_TOKEN]'))

    const artifacts = await import('../lib/mcp/artifacts')
    const submitter = await artifacts.runSubmitter({ id: runId, userId: admin, issueId: null })
    await artifacts.submit(submitter, { title: `t ${SECRET}`, kind: 'markdown', content: `body ${SECRET}` }).catch(afterOnly)
    const { rows: arts } = await pool.query(`select a.title, v.* from artifacts a join artifact_versions v on v."artifactId"=a.id where a."userId"=$1`, [admin])
    assert.ok(arts.length > 0, 'artifact stored')
    noPlain('artifact', JSON.stringify(arts))
  })

  await t.test('F: a real DrizzleQueryError from the masked write path carries no params', async () => {
    const { persistRunEventBatch } = await import('../lib/secrets/run-events')
    const mask = await runtime.workspaceSecretMasker(ws.id)
    const missingRun = randomUUID()
    const error = await persistRunEventBatch(missingRun, 1, [{ type: 'data-x', data: `v ${SECRET}` }], mask).then(() => null, (e: unknown) => e)
    assert.ok(error, 'FK violation expected')
    const seen = `${String(error)} ${(error as Error).stack} ${JSON.stringify(error)} ${String((error as { cause?: unknown }).cause)}`
    assert.ok(!seen.includes(SECRET), 'masked before the query: the secret is not in the error')
  })

  await t.test('A: an unmasked lastReply built directly (stored text + new delta) is masked on rebuild', async () => {
    const { persistRunEventBatch } = await import('../lib/secrets/run-events')
    const mask = await runtime.workspaceSecretMasker(ws.id)
    const runId = await newRun()
    // Plaintext written straight into the row (as a pre-masking deploy would have), same part id.
    await pool.query(`update agent_runs set "lastReply"=$2, "lastReplyPart"='p1' where id=$1`, [runId, `here ${SECRET}`])
    await persistRunEventBatch(runId, 1, [{ type: 'text-delta', id: 'p1', delta: ' more' }, { type: 'text-end', id: 'p1' }], mask)
    const { rows: [run] } = await pool.query(`select "lastReply" from agent_runs where id=$1`, [runId])
    noPlain('lastReply', run.lastReply)
    assert.equal(run.lastReply, 'here [secret:API_TOKEN] more')
  })

  await t.test('subagent: step / needs from the model are masked in bot_subagents and subagent_events', async () => {
    const { SubagentStore } = await import('../lib/cloud-computer/subagents')
    const subagents = new SubagentStore(pool)
    const actor = { userId: admin, workspaceId: ws.id }
    const bot = await seedBot(pool, ws.id, admin)
    const created = await subagents.create(actor, bot, 'look up the order')
    await pool.query(`update bot_subagents set status='running' where id=$1`, [created.id])
    await subagents.update(actor, bot, created.id, 'needs_you', `typed ${SECRET} into the form`, { kind: 'approval', actionId: randomUUID(), summary: `confirm ${SECRET}` })
    const { rows: [row] } = await pool.query(`select step,needs from bot_subagents where id=$1`, [created.id])
    noPlain('bot_subagents', JSON.stringify(row))
    assert.match(row.step, /\[secret:API_TOKEN\]/)
    const { rows: events } = await pool.query(`select event from subagent_events where "subagentId"=$1`, [created.id])
    assert.ok(events.length > 0, 'an event was published')
    noPlain('subagent_events', JSON.stringify(events))
    assert.match(JSON.stringify(events), /\[secret:API_TOKEN\]/)
  })

  await t.test('subagent: a secret in the task itself is masked in every published subagent_event (D1)', async () => {
    const { SubagentStore } = await import('../lib/cloud-computer/subagents')
    const subagents = new SubagentStore(pool)
    const actor = { userId: admin, workspaceId: ws.id }
    const bot = await seedBot(pool, ws.id, admin)
    const created = await subagents.create(actor, bot, `deploy with ${SECRET} please`)
    await pool.query(`update bot_subagents set status='running' where id=$1`, [created.id])
    await subagents.update(actor, bot, created.id, 'needs_you', 'waiting on the form', { kind: 'approval', actionId: randomUUID(), summary: 'confirm the deploy' })
    const { rows: events } = await pool.query(`select event from subagent_events where "subagentId"=$1`, [created.id])
    assert.ok(events.length > 0, 'an event was published')
    noPlain('subagent_events (task)', JSON.stringify(events))
    for (const { event } of events) assert.match(String(event.data.task), /\[secret:API_TOKEN\]/)
  })

  await t.test('mailbox: a run\'s peer message is masked in run_messages and coordinator_events', async () => {
    // The write goes to a throwaway local _e2e database built from the tracked migrations, never to the shared test DB.
    const { maskWorkerMailboxInput } = await import('../lib/personal-mailbox-runtime')
    const { SessionMailbox } = await import('../lib/session-mailbox')
    const { execFileSync } = await import('node:child_process')
    const base = new URL(dbUrl!)
    const name = `mailbox_mask_${randomBytes(8).toString('hex')}_e2e`
    const throwaway = new URL(base); throwaway.pathname = `/${name}`
    await createTestDatabase(pool, name)
    const mailboxPool = new Pool({ connectionString: throwaway.toString(), max: 3 })
    try {
      execFileSync(process.execPath, ['scripts/setup-e2e-db.mjs'], { env: { ...process.env, E2E_DATABASE_URL: throwaway.toString() }, stdio: 'ignore' })
      const runId = await newRun()
      const input = await maskWorkerMailboxInput(runId, { to: '', key: randomUUID(), text: `use ${SECRET} for the deploy` }) as { to: string; key: string; text: string }
      // Same ids in the throwaway DB, so the run is live there too.
      await mailboxPool.query('insert into "user" (id,name,email,"emailVerified","createdAt","updatedAt") values($1,$1,$2,false,now(),now())', [admin, `${admin}@example.invalid`])
      await (await import('./helpers/task-workspace')).seedFixtureWorkspace(mailboxPool, admin, 'team', ws.id)
      await mailboxPool.query(`insert into devices (id,name,"ownerId",kind,enabled) values ($1,'cloud',$2,'cloud',true)`, [device, admin])
      await mailboxPool.query(`insert into device_tokens (id,"userId","tokenHash","boundDeviceId","boundWorkspaceId","expiresAt") values ($1,$2,$3,$4,$5,now()+interval '1 hour')`, [claimTokenId, admin, hashDeviceToken(token), device, ws.id])
      await mailboxPool.query(`insert into agents (id,"userId",harness,name) values ($1,$2,'codex','a')`, [agent, admin])
      await mailboxPool.query(`insert into agent_runs (id,"agentId","userId","deviceId","deviceTokenId","workspaceId",status,"leaseExpiresAt") values ($1,$2,$3,$4,$5,$6,'running',now()+interval '10 minutes')`, [runId, agent, admin, device, claimTokenId, ws.id])
      const mailbox = new SessionMailbox(mailboxPool, ws.id)
      const sender = await mailbox.run(admin, runId)
      const coordinator = await mailbox.conversation(admin, 'coordinator')
      await mailbox.send(sender, { ...input, to: coordinator.mailboxId })
      const { rows: messages } = await mailboxPool.query(`select text from run_messages where "senderMailboxId"=$1`, [sender.mailboxId])
      assert.equal(messages.length, 1)
      noPlain('run_messages', JSON.stringify(messages))
      assert.equal(messages[0].text, 'use [secret:API_TOKEN] for the deploy')
      const { rows: events } = await mailboxPool.query(`select payload from coordinator_events where "runId"=$1`, [runId])
      noPlain('coordinator_events', JSON.stringify(events))
    } finally {
      await dropTestDatabase(pool, name, mailboxPool)
    }
  })
})

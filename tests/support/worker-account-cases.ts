import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { TestContext } from 'node:test'
import { and, eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import type { Pool } from 'pg'
import { deviceForemanResponses } from '@mikka/protocol/device'
import { requestRunStop } from '../../lib/agent-runs'
import { readClaimContinuation } from '../../lib/computer/claim-continuation'
import { agentRuns, coordinatorEvents, factoryAttempts } from '../../lib/db/schema'
import { syncDirectTurn } from '../../lib/factory/direct-turn-store'
import { DEFAULT_WORKER_ROUTING } from '../../lib/factory/worker-contract'
import { saveWorkerRoute, stageWorkerId } from '../../lib/factory/worker-route'
import { changeOrder } from '../../lib/model-order'
import { writeTransaction } from '../../lib/operations/write-transaction'
import { persistRunCompletion } from '../../lib/run-publications'
import { threadModelKey, type ThreadModelChoice } from '../../lib/thread-model-choice'
import { threadModelMenu } from '../../lib/thread-model-menu'
import { relayForeman } from '../../lib/threads/device-relay'
import { replyFactoryThread, startFactoryThread } from '../../lib/threads/foreman-intake'
import { dispatchRun } from '../../workflows/coordinator/steps'
import { gatewayCatalog } from './gateway-catalog'
import { seedWorkerAssignments } from './worker-routing'
import { finishNativeDelegation, pairForeman, resumeNativeWorker } from './native-thread'

type Owner = { id: string; issueId: string; ws: { id: string }; botId: string; deviceId: string; agentId: string; connection: string }
type Source = Exclude<ThreadModelChoice['source'], {kind: 'local_cli'}>

async function configureWorker(pool: Pool, owner: Owner, source: Source) {
  const worker = {
    place: 'device' as const, deviceId: owner.deviceId, agentId: owner.agentId,
    harness: 'codex' as const, model: 'gpt-5', source,
  }
  await seedWorkerAssignments(pool, { ownerId: owner.id, workspaceId: owner.ws.id }, worker)
  return worker
}

async function prefer(pool: Pool, owner: Owner, source: Source) {
  if (source.kind === 'api_key') {
    await pool.query(`INSERT INTO model_api_keys(id,"ownerId",provider,protocol,ciphertext,iv,"keyVersion",last4,models,"responsesApi")
      VALUES($1,$2,'openai','openai','fixture','fixture',1,'test','["gpt-5"]',true)`, [source.keyId, owner.id])
  } else {
    const id = source.connectionId
    await pool.query(`INSERT INTO byos_connections (id,"ownerId","workspaceId",provider,state,epoch,"secretName","secretDigest","providerSubject","modelCatalog",quota)
      SELECT $1,"ownerId","workspaceId",provider,state,epoch,$3,$4,$5,"modelCatalog",quota
      FROM byos_connections WHERE id=$2 AND "ownerId"=$6`, [id, owner.connection, 'synthetic-'+id, 'b'.repeat(64), 'synthetic-'+id, owner.id])
    await pool.query(`INSERT INTO byos_bindings (id,"ownerId","workspaceId","consumerId","connectionId","connectionRevision",route,"modelId")
      VALUES ($1,$2,$3,'catalogue',$4,1,'codex_cpa','gpt-5')`, [randomUUID(), owner.id, owner.ws.id, id])
  }
  await changeOrder(pool, { ownerId: owner.id, workspaceId: owner.ws.id }, {
    kind: 'add', at: 0, entries: [{ harness: 'codex', model: 'gpt-5', source }],
  })
}

async function answerWithoutWorker(pool: Pool, owner: Owner, runId: string, threadId: string) {
  const { id: ownerId, deviceId, ws: { id: workspaceId } } = owner
  await pairForeman(ownerId, deviceId)
  await replyFactoryThread({ ownerId, workspaceId }, {
    expectedOwnerId: ownerId, expectedWorkspaceId: workspaceId, expectedTurnId: null, expectedLatestRunId: runId,
    threadId, requestId: randomUUID(), text: 'What was the last result?',
  })
  const actor = { ownerId, deviceId, tokenId: randomUUID() }
  const { job } = deviceForemanResponses.next.parse(await relayForeman(actor, { action: 'next' }))
  assert.ok(job && job.threadId === threadId)
  await relayForeman(actor, { action: 'finish', attemptId: job.attemptId, leaseId: job.leaseId,
    result: { kind: 'answer', text: 'The previous attempt failed.' } })
  const { rows } = await pool.query(`SELECT outcome,worker_run_id FROM factory_thread_turns
    WHERE attempt_id=$1 AND owner_id=$2 AND thread_id=$3`, [job.attemptId, ownerId, threadId])
  assert.deepEqual(rows, [{ outcome: 'answer', worker_run_id: null }])
}

async function disable(pool: Pool, owner: Owner, source: Source) {
  if (source.kind === 'api_key') {
    await pool.query(`UPDATE model_api_keys SET "modelsError"='invalid' WHERE id=$1 AND "ownerId"=$2`, [source.keyId, owner.id])
  } else {
    await pool.query('UPDATE byos_connections SET paused=true WHERE id=$1 AND "ownerId"=$2', [source.connectionId, owner.id])
  }
}

async function stoppedThread(pool: Pool, owner: Owner, first: Source, second: Source) {
  const { threadActionSession } = await import('./thread-action-request')
  const { getThreadModelMenu } = await import('../../app/actions/agents')
  const { id: ownerId, ws: { id: workspaceId }, botId, deviceId } = owner
  const scope = { ownerId, workspaceId }
  await pairForeman(ownerId, deviceId)
  const worker = await configureWorker(pool, owner, first)
  const message = 'Prepare a local draft.'
  const { threadId } = await startFactoryThread(scope, {
    expectedOwnerId: ownerId, expectedWorkspaceId: workspaceId, requestId: randomUUID(), botId, message,
    foremanModel: { id: 'device:' + deviceId + ':test-foreman' },
  })
  const db = drizzle(pool)
  const owned = and(eq(agentRuns.userId, ownerId), eq(agentRuns.workspaceId, workspaceId), eq(agentRuns.threadId, threadId))
  const read = async (id: string) => {
    const [run] = await db.select().from(agentRuns).where(and(owned, eq(agentRuns.id, id)))
    assert.ok(run?.agentDefinition)
    return run
  }
  const stop = async (id: string) => {
    const sessionId = randomUUID()
    await writeTransaction(pool, async client => {
      await drizzle(client).update(agentRuns).set({ status: 'running', startedAt: new Date(), sessionId,
        leaseExpiresAt: new Date(Date.now() + 60_000) }).where(and(owned, eq(agentRuns.id, id), eq(agentRuns.status, 'queued')))
      await syncDirectTurn(client, id, ownerId)
    })
    await requestRunStop(ownerId, id, 'exact')
    await persistRunCompletion(ownerId, id, { stopReason: 'cancelled' }, deviceId)
    assert.partialDeepStrictEqual(await read(id), { status: 'cancelled', sessionId })
    return sessionId
  }
  const { runId } = await finishNativeDelegation(ownerId, threadId, deviceId, message)
  const session = await threadActionSession(ownerId, workspaceId)
  const menuFor = (expectedLatestRunId: string) => session.run(() => getThreadModelMenu({ threadId, expectedLatestRunId }))
  assert.equal(await menuFor(runId), null)
  const original = await read(runId)
  assert.deepEqual(original.agentDefinition?.modelDispatch?.entry?.source, first)
  const sessionId = await stop(runId)
  await prefer(pool, owner, second)
  await writeTransaction(pool, client => saveWorkerRoute(client, scope, stageWorkerId('execute')!,
    { ...DEFAULT_WORKER_ROUTING, ...worker, source: second }))
  const resumed = await read((await resumeNativeWorker(ownerId, runId, 'Continue the stopped draft.')).runId)
  assert.equal(resumed.continuesRunId, runId)
  assert.deepEqual(resumed.agentDefinition?.modelDispatch?.entry?.source, first)
  assert.deepEqual(resumed.agentDefinition?.executionIdentity, original.agentDefinition?.executionIdentity)
  assert.equal((await readClaimContinuation({ run: resumed, harness: 'codex', standalone: true })).resumeSessionId, sessionId)
  await stop(resumed.id)
  if (first.kind === 'api_key' && second.kind === 'api_key') {
    await pool.query(`UPDATE model_api_keys SET name='Project' WHERE id=ANY($1::uuid[]) AND "ownerId"=$2`,
      [[first.keyId, second.keyId],ownerId])
    const before = await menuFor(resumed.id)
    assert.deepEqual(before?.current.source, first)
    for (const id of [first.keyId,second.keyId]) assert.ok(before?.options.some(option =>
      option.source.kind === 'api_key' && option.source.keyId === id && option.label === 'Project ····test …' + id.slice(-6)))
  }
  await disable(pool, owner, first)
  await assert.rejects(resumeNativeWorker(ownerId, resumed.id, 'Try again.'), { code: 'executionAccountUnavailable' })
  assert.equal((await db.select({ id: agentRuns.id }).from(agentRuns).where(owned)).length, 2)
  const choice = { model: 'gpt-5', source: second }
  const menu = await menuFor(resumed.id)
  assert.deepEqual(menu?.current.source, first)
  assert.ok(menu?.options.every(option => threadModelKey(option) !== threadModelKey({ model: 'gpt-5', source: first })))
  assert.ok(menu?.options.some(option => threadModelKey(option) === threadModelKey(choice)))
  assert.equal(await menuFor(runId), null)
  assert.equal(await threadModelMenu(ownerId, workspaceId, null, runId), null)
  const requestId = randomUUID()
  const send = (selected: ThreadModelChoice) =>
    resumeNativeWorker(ownerId, resumed.id, 'Continue with the selected account.', requestId, selected)
  const switched = await read((await send(choice)).runId)
  assert.equal((await send(choice)).runId, switched.id)
  await assert.rejects(send({ model: 'gpt-5', source: first }), { code: 'submissionConflict' })
  assert.equal(switched.continuesRunId, resumed.id)
  assert.deepEqual(switched.agentDefinition?.modelDispatch?.entry?.source, second)
  assert.notDeepEqual(switched.agentDefinition?.executionIdentity, original.agentDefinition?.executionIdentity)
  const claimed = await readClaimContinuation({ run: switched, harness: 'codex', standalone: true })
  assert.equal(claimed.earlier?.id, resumed.id)
  assert.equal(claimed.resumeSessionId, undefined)
}

export async function workerAccountCases(t: TestContext, pool: Pool, person: () => Promise<Owner>,
  end: (id: string, status: string) => Promise<unknown>) {
  for (const kind of ['subscription', 'api_key'] as const) await t.test(
    'a stopped standalone Worker retains its ' + kind + ' until the owner selects another in this thread', async accountTest => {
      if (kind === 'api_key') gatewayCatalog(accountTest)
      const owner = await person()
      const source = (id: string): Source => kind === 'api_key' ? { kind, keyId: id } : { kind, connectionId: id }
      const first = source(kind === 'api_key' ? randomUUID() : owner.connection)
      if (first.kind === 'api_key') await prefer(pool, owner, first)
      await stoppedThread(pool, owner, first, source(randomUUID()))
    })
  for (const kind of ['subscription', 'api_key'] as const) await t.test(
    'a Worker changes its ' + kind + ' only on an explicit owner selection', async accountTest => {
      if (kind === 'api_key') gatewayCatalog(accountTest)
      const owner = await person()
      const source = (id: string): Source => kind === 'api_key' ? { kind, keyId: id } : { kind, connectionId: id }
      const first = source(kind === 'api_key' ? randomUUID() : owner.connection)
      const second = source(randomUUID())
      if (first.kind === 'api_key') await prefer(pool, owner, first)
      await configureWorker(pool, owner, first)
      const initial = await dispatchRun(owner.id, { issueId: owner.issueId,
        repo: 'octo/repo', requestKey: 'account:' + randomUUID() }, undefined, owner.botId)
      assert.ok('runId' in initial && initial.runId, JSON.stringify(initial))
      const { runId } = initial
      const db = drizzle(pool)
      const owned = and(eq(agentRuns.userId, owner.id), eq(agentRuns.workspaceId, owner.ws.id))
      const read = async (id: string) => {
        const [run] = await db.select({ dispatch: sql`${agentRuns.agentDefinition}->'modelDispatch'`,
          device: agentRuns.deviceId, agent: agentRuns.agentId, thread: agentRuns.threadId,
        }).from(agentRuns).where(and(owned, eq(agentRuns.id, id)))
        assert.ok(run?.thread)
        return run
      }
      const origin = await read(runId)
      assert.partialDeepStrictEqual(origin.dispatch, { entry: { source: first } })
      await end(runId, 'failed')
      await prefer(pool, owner, second)
      await disable(pool, owner, first)
      await answerWithoutWorker(pool, owner, runId, origin.thread!)
      const unavailable = { code: 'executionAccountUnavailable' }
      await assert.rejects(resumeNativeWorker(owner.id, runId, 'Try again.'), unavailable)
      await assert.rejects(resumeNativeWorker(owner.id, runId, 'Use the first account.', randomUUID(),
        { model: 'gpt-5', source: first }), { code: 'threadModelUnavailable' })
      assert.deepEqual(await db.select({ id: agentRuns.id }).from(agentRuns).where(owned), [{ id: runId }])
      const requestId = randomUUID(), choice = { model: 'gpt-5', source: second }
      const next = await resumeNativeWorker(owner.id, runId, 'Switch to the selected account.', requestId, choice)
      const selected = await read(next.runId)
      assert.deepEqual(selected, { ...origin, dispatch: selected.dispatch })
      assert.partialDeepStrictEqual(selected.dispatch, { entry: { source: second }, mode: 'picked' })
      const [event] = await db.select({ payload: coordinatorEvents.payload }).from(factoryAttempts)
        .innerJoin(coordinatorEvents, sql`${coordinatorEvents.id}::text=${factoryAttempts.output}->>'requestEpoch'`)
        .where(and(eq(factoryAttempts.runId, next.runId), eq(coordinatorEvents.userId, owner.id)))
      assert.partialDeepStrictEqual(event?.payload.threadSubmission, {
        mode: 'continuation', requestId, requestedRunId: runId, modelActor: 'human', modelKey: threadModelKey(choice),
      })
      await end(next.runId, 'succeeded')
      const again = await resumeNativeWorker(owner.id, next.runId, 'Use it again.')
      assert.deepEqual(await read(again.runId), selected)
    })
}

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { TestContext } from 'node:test'
import { and, eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import type { Pool } from 'pg'
import { deviceForemanResponses } from '@mikka/protocol/device'
import { agentRuns, coordinatorEvents, factoryAttempts } from '../../lib/db/schema'
import { changeOrder } from '../../lib/model-order'
import { forkThread, sendThreadMessage } from '../../lib/thread-continue'
import { threadModelKey, type ThreadModelChoice } from '../../lib/thread-model-choice'
import { relayForeman } from '../../lib/threads/device-relay'
import { replyFactoryThread } from '../../lib/threads/foreman-intake'
import { dispatchRun } from '../../workflows/coordinator/steps'
import { gatewayCatalog } from './gateway-catalog'
import { pairForeman, resumeNativeWorker } from './native-thread'

type Owner = { id: string; issueId: string; ws: { id: string }; botId: string; deviceId: string; connection: string }
type Source = ThreadModelChoice['source']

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

export async function workerAccountCases(t: TestContext, pool: Pool, person: () => Promise<Owner>,
  end: (id: string, status: string) => Promise<unknown>) {
  for (const kind of ['subscription', 'api_key'] as const) await t.test(
    'a Worker changes its ' + kind + ' only on an explicit owner selection', async accountTest => {
      if (kind === 'api_key') gatewayCatalog(accountTest)
      const owner = await person()
      const source = (id: string): Source => kind === 'api_key' ? { kind, keyId: id } : { kind, connectionId: id }
      const first = source(kind === 'api_key' ? randomUUID() : owner.connection)
      const second = source(randomUUID())
      if (first.kind === 'api_key') await prefer(pool, owner, first)
      const initial = await dispatchRun(owner.id, { model: { harness: 'codex' }, issueId: owner.issueId,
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
      if (first.kind === 'api_key') {
        await pool.query(`UPDATE model_api_keys SET "modelsError"='invalid' WHERE id=$1 AND "ownerId"=$2`, [first.keyId, owner.id])
      } else {
        await pool.query('UPDATE byos_connections SET paused=true WHERE id=$1 AND "ownerId"=$2', [first.connectionId, owner.id])
      }
      await answerWithoutWorker(pool, owner, runId, origin.thread!)
      const unavailable = { code: 'executionAccountUnavailable' }
      await assert.rejects(sendThreadMessage(owner.id, runId, 'Retry on original account.',
        { source: 'human', sessionId: randomUUID(), retryRunId: runId }, randomUUID(), undefined, undefined, undefined, false), unavailable)
      await assert.rejects(forkThread(owner.id, owner.ws.id, { mode: 'summary', text: 'Continue a branch.', runId, requestId: randomUUID() }), unavailable)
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

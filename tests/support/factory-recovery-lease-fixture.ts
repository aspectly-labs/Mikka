// Real Factory store and host Decision receipt against the owning suite's
// isolated Postgres and loopback provider. Only observable wall time advances.
import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import type { Pool } from 'pg'
import { DECISIONS_PATH } from '../../lib/coordinator/decision'
import { createFactoryCheckRecovery, type FactoryCheckRecoveryDependencies } from '../../lib/factory/check-recovery'
import { factoryBinding } from '../../lib/factory/dispatch'
import { factoryEventId } from '../../lib/factory/event-id'
import type { createFactoryStore, FactorySnapshot } from '../../lib/factory/store'

type Reservation = { status: string; token: string; tries: number; expiresAt: string }
type Invoke = NonNullable<FactoryCheckRecoveryDependencies['invoke']>

export async function exerciseFactoryRecoveryLease(t: TestContext, f: {
  db: Pool
  store: ReturnType<typeof createFactoryStore>
  failedReview: () => Promise<{ snapshot: FactorySnapshot }>
  modelInvoke: Invoke
  chooseRetry: () => void
  onResponse: (hook?: () => void) => void
}) {
  async function fixture(c: TestContext) {
    const { snapshot } = await f.failedReview()
    const binding = factoryBinding(snapshot.task)
    const reservationId = factoryEventId('check-recovery-invocation-v2', binding.attemptId)
    const lease = async () => (await f.db.query<{ result: Reservation }>(
      'SELECT result FROM factory_events WHERE "taskId"=$1 AND "eventId"=$2', [binding.taskId, reservationId],
    )).rows[0].result
    f.chooseRetry()
    c.mock.timers.enable({ apis: ['Date'], now: Date.now() })
    c.after(() => f.onResponse())
    const assertUnchanged = async () => {
      const { rows: [task] } = await f.db.query('SELECT revision,stage,status FROM factory_tasks WHERE id=$1', [binding.taskId])
      assert.deepEqual(task, { revision: snapshot.task.revision, stage: snapshot.task.stage, status: snapshot.task.status })
    }
    return { lease, binding, assertUnchanged, recover: (invoke: Invoke) => {
      const run = createFactoryCheckRecovery(f.db, f.store, { invoke })
      return () => run('owner', { binding })
    } }
  }

  function timeout(c: TestContext, ms: number) {
    const old = process.env.MIKKA_DECISION_TIMEOUT_MS
    process.env.MIKKA_DECISION_TIMEOUT_MS = String(ms)
    c.after(() => {
      if (old === undefined) delete process.env.MIKKA_DECISION_TIMEOUT_MS
      else process.env.MIKKA_DECISION_TIMEOUT_MS = old
    })
  }

  for (const [name, budget, latency, finalize] of [
    ['fast response', 30_000, 5, 0],
    ['response near the default deadline, then finalize', 30_000, 29_900, 1_000],
    ['response near a configured longer deadline, then finalize', 45_000, 44_900, 1_000],
  ] as const) await t.test('Factory recovery lease: ' + name, async c => {
    const { lease, recover } = await fixture(c)
    timeout(c, budget)
    f.onResponse(() => c.mock.timers.tick(latency))
    let calls = 0
    const run = recover(async (...args) => {
      calls++
      const receipt = await f.modelInvoke(...args)
      assert.ok(receipt)
      assert.equal(Date.parse(receipt.execution.completedAt) - Date.parse(receipt.execution.startedAt), latency)
      c.mock.timers.tick(finalize)
      return receipt
    })
    const applied = await run()
    assert.ok('task' in applied, 'reason' in applied ? applied.reason : '')
    assert.equal(applied.task.stage, 'review')
    assert.equal(applied.task.status, 'pending')
    assert.deepEqual(await run(), applied)
    const holder = await lease()
    assert.deepEqual([holder.status, holder.tries, calls], ['completed', 1, 1])
  })

  await t.test('Factory recovery lease: the actual Decision transport still aborts a timed-out request and spends only its own try', async c => {
    const { lease, binding, recover, assertUnchanged } = await fixture(c)
    timeout(c, 25)
    let requestCount = 0
    let abortReason: unknown
    c.mock.method(globalThis, 'fetch', async (request: RequestInfo | URL, init?: RequestInit) => {
      // Observe the actual relative transport timer with a nonresponding local
      // fixture, not a real model, delayed network, or handcrafted null result.
      assert.equal(String(request), 'https://litellm.example' + DECISIONS_PATH)
      requestCount++
      const signal = init?.signal
      assert.ok(signal)
      return new Promise<Response>((_, reject) => {
        const expire = () => { abortReason = signal.reason; reject(signal.reason) }
        if (signal.aborted) expire()
        else signal.addEventListener('abort', expire, { once: true })
      })
    })
    const outcome = await recover(f.modelInvoke)()
    assert.deepEqual(outcome, { pending: true, reason: 'model_unavailable', binding })
    assert.ok(abortReason instanceof DOMException)
    assert.equal(abortReason.name, 'TimeoutError')
    const r = await lease()
    assert.deepEqual([requestCount, r.status, r.tries], [1, 'model_unavailable', 1])
    await assertUnchanged()
  })

  await t.test('Factory recovery lease: a result at the exclusive persisted deadline cannot apply', async c => {
    const { lease, binding, recover, assertUnchanged } = await fixture(c)
    const run = recover(async (...args) => {
      const receipt = await f.modelInvoke(...args)
      c.mock.timers.setTime(Date.parse((await lease()).expiresAt))
      return receipt
    })
    assert.deepEqual(await run(), { pending: true, reason: 'decision_stale', binding })
    const holder = await lease()
    assert.deepEqual([holder.status, holder.tries], ['invoking', 1])
    await assertUnchanged()
  })

  await t.test('Factory recovery lease: live claimant is shared; only the replacing token can apply after expiry', async c => {
    const { lease, binding, recover, assertUnchanged } = await fixture(c)
    timeout(c, 30_000)
    const entries = [0, 1].map(() => ({ ready: Promise.withResolvers<void>(), release: Promise.withResolvers<void>(), executionId: '' }))
    let calls = 0
    const run = recover(async (...args) => {
      const slot = entries[calls++]
      assert.ok(slot, 'no third invocation for one live reservation or a replay')
      const receipt = await f.modelInvoke(...args)
      assert.ok(receipt)
      slot.executionId = receipt.execution.executionId
      slot.ready.resolve()
      await slot.release.promise
      return receipt
    })
    const first = run()
    let second: ReturnType<typeof run> | undefined
    try {
      await Promise.race([entries[0].ready.promise, first.then(() => { throw Error('first invocation returned before its receipt') })])
      const original = await lease()
      c.mock.timers.tick(20_000)
      let duplicateCalls = 0
      const standby = recover(async () => { duplicateCalls++; return null })
      assert.deepEqual(await standby(), { pending: true, reason: 'decision_in_progress', binding })
      assert.equal(duplicateCalls, 0, 'a live 20-second decision does not spend a second try')
      assert.deepEqual(await lease(), original)
      c.mock.timers.setTime(Date.parse(original.expiresAt) - 1)
      assert.deepEqual(await run(), { pending: true, reason: 'decision_in_progress', binding })
      assert.deepEqual(await lease(), original)
      assert.equal(calls, 1)
      c.mock.timers.tick(1)
      second = run()
      await Promise.race([entries[1].ready.promise, second.then(() => { throw Error('replacement returned before its receipt') })])
      const replacement = await lease()
      assert.notEqual(replacement.token, original.token)
      assert.equal(replacement.tries, 2)
      entries[0].release.resolve()
      assert.deepEqual(await first, { pending: true, reason: 'decision_stale', binding })
      assert.deepEqual(await lease(), replacement, 'a late loser cannot mutate the new reservation')
      await assertUnchanged()
      entries[1].release.resolve()
      const applied = await second
      assert.ok('task' in applied)
      const proof = applied.attempts.find(a => a.id === applied.task.attemptId)?.output.recovery as { execution: { executionId: string } }
      assert.equal(proof.execution.executionId, entries[1].executionId)
      assert.deepEqual(await run(), applied)
      assert.equal((await lease()).tries, 2)
      assert.equal(calls, 2)
    } finally {
      for (const slot of entries) slot.release.resolve()
      await Promise.allSettled(second ? [first, second] : [first])
    }
  })
}

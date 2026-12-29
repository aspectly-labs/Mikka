import assert from 'node:assert/strict'
import test from 'node:test'
import type { Pool } from 'pg'
import { pendingFactoryRun, pendingFactoryReconciliation } from './reconcile-pending'

test('Factory eligibility uses the unchanged scoped reconciliation sweep and bound parameters', async () => {
  const calls: { sql: string; values: unknown[] }[] = []
  const rows = [{ id: 'existing-pending-task' }]
  const pool = { query: async (sql: string, values: unknown[]) => {
    calls.push({ sql, values })
    return { rows }
  } } as unknown as Pick<Pool, 'query'>
  assert.equal(await pendingFactoryReconciliation(pool, 'first-owner', 'first-bot'), rows)
  assert.equal(await pendingFactoryReconciliation(pool, 'second-owner', null), rows)
  assert.deepEqual(calls.map(call => call.values), [['first-owner', 'first-bot'], ['second-owner', null]])
  await pendingFactoryRun(pool, 'second-owner', 'bot', 'target-run')
  const [sweep,,run] = calls
  assert.match(sweep.sql, /t\."userId"=\$1 AND t\."botId" IS NOT DISTINCT FROM \$2::uuid AND t\."issueId" IS NOT NULL/)
  assert.match(sweep.sql, /ORDER BY t\."updatedAt" LIMIT 50$/)
  for (const call of [sweep,run]) {
    assert.match(call.sql, /t.stage IN \('spec','execute','review','monitor'\)/)
    assert.match(call.sql, /r\."userId"=t\."userId" AND r\."issueId"=t\."issueId"/)
    assert.match(call.sql, /'request_epoch'/)
    assert.doesNotMatch(call.sql, /target-run|owner/)
  }
  assert.equal(run.values[0], 'target-run')
  assert.ok(run.values.includes('second-owner'))
  assert.ok(run.values.includes('bot'))
})

test('Factory eligibility propagates the current store failure', async () => {
  const denied = new Error('fixture store refusal')
  const pool = { query: async () => { throw denied } } as unknown as Pick<Pool, 'query'>
  await assert.rejects(pendingFactoryReconciliation(pool, 'owner', 'bot'), error => error === denied)
})

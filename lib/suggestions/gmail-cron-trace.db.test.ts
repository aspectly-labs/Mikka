import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { context, propagation, trace } from '@opentelemetry/api'
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace-base'
import { mock, test } from 'node:test'
import { disposableDatabase } from '../../tests/helpers/e2e-target.mjs'
import { seedUser } from '../../tests/support/workspace-admin-db'
import { seedCoordinator } from '../../tests/support/coordinator-bot'

const target = process.env.E2E_DATABASE_URL
assert.ok(target && disposableDatabase(process.env, target)
  && process.env.MIKKA_DATABASE_URL === target && process.env.DATABASE_URL === target,
  'requires the isolated loopback database')

const prefix = 'mikka.cron.suggestions_reconcile.'
const privateMarker = 'GmailFixturePrivateContent'

test('authenticated Gmail backfill retains closed decision failures on the Cron span and leaves the pass due', async t => {
  let status = 503
  let calls = 0
  const decision = createServer((request, response) => {
    request.resume()
    if (request.url !== '/v1/decisions') { response.writeHead(404).end(); return }
    calls++
    response.writeHead(status, { 'content-type': 'application/json', 'x-litellm-call-id': 'synthetic-invalid', 'x-litellm-response-cost': '0.000001' })
    response.end(JSON.stringify({ model: 'mikka-decision', answers: [], privateMarker }))
  })
  t.after(async () => {
    decision.closeAllConnections()
    if (decision.listening) await new Promise<void>(resolve => decision.close(() => resolve()))
  })
  await new Promise<void>((resolve, reject) => {
    decision.once('error', reject)
    decision.listen(0, '127.0.0.1', resolve)
  })
  const address = decision.address()
  assert.ok(address && typeof address === 'object')
  const env = t.mock.method(console, 'error', () => {})
  process.env.MIKKA_EDITION = 'cloud'
  process.env.MIKKA_LITELLM_URL = `http://127.0.0.1:${address.port}`
  process.env.MIKKA_LITELLM_MASTER_KEY = 'synthetic-loopback-decision'
  process.env.CRON_SECRET = 'synthetic-loopback-cron'
  let userId: string | undefined
  let workspaceId: string | undefined
  // Composio's hosted transport is replaced at the adapter. Eligibility, Gmail
  // decoding, scoring, the Decisions HTTP call and database writes stay real.
  mock.module('@/lib/composio', { namedExports: {
    getComposio: () => ({ connectedAccounts: { list: async ({ userIds }: { userIds: string[] }) => ({
      items: userIds[0] === userId ? [{ id: privateMarker, status: 'ACTIVE', toolkit: { slug: 'gmail' } }] : [],
    }) } }),
    runComposioAction: async () => ({ accountId: privateMarker, data: { messages: [{ id: privateMarker, subject: privateMarker, snippet: privateMarker }] } }),
  } })
  mock.module('./github-redelivery', { namedExports: { redeliverFailedGitHubWebhooks: async () => ({ configured: true, scanned: 0, failed: 0, redelivered: 0, errors: 0 }) } })
  mock.module('./sources', { namedExports: { ensureComposioTriggers: async () => {} } })
  const [{ pool }, { workspacePool }, { GET }, { createApiHandler }, { beginRequestTrace }, { createTracerProvider, SafeExporter }] = await Promise.all([
    import('@/lib/db'), import('@/lib/workspace-db'), import('@/app/api/cron/suggestions-reconcile/route'),
    import('@/apps/api/src/application'), import('@/apps/api/runtime/request-trace'), import('@/lib/tracing/node'),
  ])
  const memory = new InMemorySpanExporter()
  const provider = createTracerProvider({ exporter: new SafeExporter(memory), sampleRate: 1, environment: 'dev', serverless: false })
  provider.register()
  t.after(async () => {
    await provider.shutdown()
    trace.disable(); context.disable(); propagation.disable()
    if (workspaceId) {
      await pool.query('DELETE FROM hosted_usage WHERE "workspaceId"=$1', [workspaceId])
      await pool.query('DELETE FROM workspace_credit_grants WHERE "workspaceId"=$1', [workspaceId])
    }
    if (userId) {
      await pool.query('DELETE FROM suggestion_trigger_checks WHERE "userId"=$1', [userId])
      await pool.query('DELETE FROM "user" WHERE id=$1', [userId])
    }
    await (await import('@/lib/builtin-gateway/runtime')).builtinGateway()?.stop()
    await Promise.all([pool.end(), workspacePool.end()])
  })
  userId = await seedUser(pool, 'gmail-cron-trace')
  const seeded = await seedCoordinator(userId)
  workspaceId = seeded.workspaceId
  await pool.query('INSERT INTO suggestion_trigger_checks ("userId","checkedAt","reconciledAt") VALUES ($1,now(),NULL)', [userId])
  const path = '/api/cron/suggestions-reconcile'
  const app = createApiHandler([{ path, template: path, source: 'app/api/cron/suggestions-reconcile/route.ts', methods: ['GET'], load: async () => ({ GET }) }], beginRequestTrace)
  let attempted = false
  async function expectFailure(...reasons: string[]) {
    if (attempted) {
      // Each case models a different hourly sweep, not an immediate second request.
      // Verify the preceding failure really entered backoff before advancing this fixture's clock.
      const retry = await pool.query(`UPDATE suggestion_trigger_checks SET "reconcileAfter"=clock_timestamp()-interval '1 second'
        WHERE "userId"=$1 AND "reconcileLeaseToken" IS NULL AND "reconcileAfter">clock_timestamp() RETURNING "userId"`, [userId])
      assert.equal(retry.rowCount, 1)
    }
    attempted = true
    memory.reset()
    const response = await app.fetch(new Request('http://127.0.0.1' + path, { headers: { authorization: 'Bearer synthetic-loopback-cron' } }))
    assert.equal(response.status, 502)
    const result = await response.json()
    assert.deepEqual(result.failed, { gmail: 1 })
    assert.doesNotMatch(JSON.stringify(result), /gmail_ingest_|decision_unavailable|invalid_response|points_exhausted|55P03/)
    const state: { rows: { reconciledAt: Date | null; stored: number }[] } = await pool.query(
      `SELECT "reconciledAt", (SELECT count(*)::int FROM suggestions WHERE "userId"=$1) AS stored
        FROM suggestion_trigger_checks WHERE "userId"=$1`, [userId])
    assert.deepEqual(state.rows, [{ reconciledAt: null, stored: 0 }])
    await provider.forceFlush()
    const spans = memory.getFinishedSpans()
    const job = spans.find(span => span.name === 'cron:suggestions-reconcile')
    assert.ok(job)
    assert.equal(job.attributes[prefix + 'failed_gmail'], 1)
    assert.deepEqual(
      Object.entries(job.attributes).filter(([key]) => key.startsWith(prefix + 'gmail_ingest_')).sort(),
      ['failed', ...reasons].map(reason => [prefix + 'gmail_ingest_' + reason, true]).sort(),
    )
    assert.ok(spans.every(span => !JSON.stringify(span.attributes).includes(privateMarker)))
  }
  await t.test('an unfunded workspace is refused before contacting Decisions', async () => {
    await expectFailure('billing_refused', 'billing_code_points_exhausted')
    assert.equal(calls, 0)
  })
  await pool.query(
    `INSERT INTO workspace_credit_grants (id,"workspaceId",points,bucket,reason,"externalId") VALUES ($1,$2,100,'purchased','test',$3)`,
    [randomUUID(), workspaceId, randomUUID()],
  )
  await t.test('a held reservation lock times out before contacting Decisions and leaves no hold', async () => {
    const holder = await pool.connect()
    try {
      await holder.query('BEGIN')
      await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`hosted:${workspaceId}`])
      await expectFailure('billing_refused', 'billing_code_55P03')
      assert.equal(calls, 0)
      assert.equal((await pool.query('SELECT id FROM hosted_usage WHERE "workspaceId"=$1', [workspaceId])).rowCount, 0)
    } finally {
      try { await holder.query('ROLLBACK') } finally { holder.release() }
    }
  })
  await t.test('provider failures keep their existing outcomes', async () => {
    await expectFailure('decision_unavailable')
    status = 200
    await expectFailure('invalid_response')
    assert.equal(calls, 2)
  })
  assert.ok(env.mock.calls.every(call => !JSON.stringify(call.arguments).includes(privateMarker)))
})

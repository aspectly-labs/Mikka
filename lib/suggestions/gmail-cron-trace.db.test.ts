import assert from 'node:assert/strict'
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
  process.env.MIKKA_EDITION = 'community'
  process.env.MIKKA_LITELLM_URL = `http://127.0.0.1:${address.port}`
  process.env.MIKKA_LITELLM_MASTER_KEY = 'synthetic-loopback-decision'
  process.env.CRON_SECRET = 'synthetic-loopback-cron'
  let userId: string | undefined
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
    if (userId) {
      await pool.query('DELETE FROM suggestion_trigger_checks WHERE "userId"=$1', [userId])
      await pool.query('DELETE FROM "user" WHERE id=$1', [userId])
    }
    await (await import('@/lib/builtin-gateway/runtime')).builtinGateway()?.stop()
    await Promise.all([pool.end(), workspacePool.end()])
  })
  userId = await seedUser(pool, 'gmail-cron-trace')
  await seedCoordinator(userId)
  await pool.query('INSERT INTO suggestion_trigger_checks ("userId","checkedAt","reconciledAt") VALUES ($1,now(),NULL)', [userId])
  const path = '/api/cron/suggestions-reconcile'
  const app = createApiHandler([{ path, template: path, source: 'app/api/cron/suggestions-reconcile/route.ts', methods: ['GET'], load: async () => ({ GET }) }], beginRequestTrace)
  const failures: Array<[number, string]> = [[503, 'decision_unavailable'], [200, 'invalid_response']]
  const observed = []
  for (const [code] of failures) {
    status = code
    memory.reset()
    const response = await app.fetch(new Request('http://127.0.0.1' + path, { headers: { authorization: 'Bearer synthetic-loopback-cron' } }))
    assert.equal(response.status, 502)
    const result = await response.json()
    assert.deepEqual(result.failed, { gmail: 1 })
    assert.doesNotMatch(JSON.stringify(result), /gmail_ingest_|decision_unavailable|invalid_response/)
    const state: { rows: { reconciledAt: Date | null; stored: number }[] } = await pool.query(
      `SELECT "reconciledAt", (SELECT count(*)::int FROM suggestions WHERE "userId"=$1) AS stored
        FROM suggestion_trigger_checks WHERE "userId"=$1`, [userId])
    assert.deepEqual(state.rows, [{ reconciledAt: null, stored: 0 }])
    await provider.forceFlush()
    const spans = memory.getFinishedSpans()
    const job = spans.find(span => span.name === 'cron:suggestions-reconcile')
    assert.ok(job)
    assert.equal(job.attributes[prefix + 'failed_gmail'], 1)
    observed.push(Object.entries(job.attributes).filter(([key]) => key.startsWith(prefix + 'gmail_ingest_')).sort())
    assert.ok(spans.every(span => !JSON.stringify(span.attributes).includes(privateMarker)))
  }
  assert.equal(calls, 2)
  assert.ok(env.mock.calls.every(call => !JSON.stringify(call.arguments).includes(privateMarker)))
  assert.deepEqual(observed, failures.map(([, reason]) =>
    [[prefix + `gmail_ingest_${reason}`, true], [prefix + 'gmail_ingest_failed', true]].sort()))
})

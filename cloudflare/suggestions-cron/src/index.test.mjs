import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { QUARTER_HOUR } from '@mikka/protocol/cron-schedule'
import worker from './index.mjs'

const SCHEDULE = '0 * * * *'
const RECONCILE = '/api/cron/reconcile'
const ONE_PAST_HOUR = Date.UTC(2026, 0, 1, 0, 1)
const env = { MIKKA_URL: 'https://mikka.example.test/mikka/', CRON_SECRET: 'worker-test-cron-secret' }

function recorder(status = 200, summary = {}) {
  const calls = []
  const fetcher = async (url, init) => {
    calls.push({ url, ...init })
    return Response.json(summary, { status })
  }
  return { calls, fetcher }
}

test('wrangler uses one native quarter-hour trigger for all existing production cadences', () => {
  const source = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8')
  const config = JSON.parse(source.replace(/^\s*\/\/.*$/gm, ''))
  assert.equal(config.main, 'src/index.mjs')
  assert.equal(config.workers_dev, false)
  assert.equal(config.preview_urls, false)
  assert.equal(config.routes, undefined)
  assert.deepEqual(config.triggers.crons, ['0,15,30,45 * * * *'])
  assert.equal(config.triggers.crons[0], QUARTER_HOUR)
  assert.deepEqual(config.vars, {}, 'deployment supplies MIKKA_URL; source has no production target')
})

test('scheduled execution reports its failure to Cloudflare and serves no public HTTP route', async t => {
  const { fetcher } = recorder(401)
  t.mock.method(globalThis, 'fetch', fetcher)
  await assert.rejects(worker.scheduled({ cron: SCHEDULE, scheduledTime: ONE_PAST_HOUR }, env), /401/)
  assert.equal(worker.fetch().status, 404)
})

test('scheduled dispatch uses the event timestamp even when wall time has advanced', async t => {
  t.mock.method(console, 'log', () => {})
  t.mock.method(Date, 'now', () => Date.UTC(2026, 0, 1, 0, 31))
  const { calls, fetcher } = recorder()
  t.mock.method(globalThis, 'fetch', fetcher)
  await worker.scheduled({ cron: QUARTER_HOUR, scheduledTime: Date.UTC(2026, 0, 1, 0, 0) }, env)
  assert.deepEqual(calls.map(call => new URL(call.url).pathname.replace('/mikka', '')),
    [RECONCILE, '/api/cron/ops-monitor', '/api/cron/briefings', '/api/cron/subscriptions', '/api/cron/suggestions-reconcile'])
})

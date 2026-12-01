#!/usr/bin/env node
// G10-002 account-export performance evidence. Runs only against the isolated
// loopback *_e2e database required by tests/support/workspace-admin-db.ts.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'

const dbUrl = process.env.E2E_DATABASE_URL
if (!dbUrl || !new URL(dbUrl).pathname.endsWith('_e2e') || process.env.MIKKA_DATABASE_URL !== dbUrl || process.env.DATABASE_URL !== dbUrl) throw new Error('isolated loopback *_e2e database required')
const database = new Pool({ connectionString: dbUrl, max: 4 })
const { streamAccountExport, reserveExport } = await import('../../lib/account/export.ts')
const { createTenantScope } = await import('../../lib/tenant-scope.ts')

async function user(label) {
  const id = `${label}-${randomUUID()}`
  await database.query('insert into "user"(id,name,email,"emailVerified","createdAt","updatedAt") values($1,$2,$3,true,now(),now())', [id, id, `${id}@example.invalid`])
  const workspace = randomUUID()
  await database.query('insert into mikka_workspaces(id,"userId",name,slug,kind) values($1,$2,\'Personal\',$3,\'personal\')', [workspace, id, `personal-${workspace}`])
  await database.query('insert into mikka_workspace_members("workspaceId","userId",name,email,role,status) values($1,$2,$2,$3,\'admin\',\'active\')', [workspace, id, `${id}@example.invalid`])
  return { id, workspace }
}
async function seedMetadata(account, count) {
  const agent = randomUUID()
  await database.query('insert into agents(id,"userId",harness,name) values($1,$2,\'codex\',$3)', [agent, account.id, `perf-agent-${count}`])
  await database.query(`insert into agent_runs(id,"userId","agentId","workspaceId",status,prompt)
    select gen_random_uuid(),$1,$2,$3,'succeeded','g10-perf-'||g from generate_series(1,$4) g`, [account.id, agent, account.workspace, count])
  return { agent }
}
async function measure(account) {
  global.gc?.()
  const before = process.memoryUsage().heapUsed
  let peak = before, bytes = 0
  const started = performance.now()
  const stream = streamAccountExport(createTenantScope({ id: account.id }, 'account-export'), new Date(), {
    database, signal: new AbortController().signal, assertCurrent: async () => {},
  })
  const reader = stream.getReader()
  const first = await reader.read()
  const ttfbMs = performance.now() - started
  if (!first.done) bytes += first.value.byteLength
  for (;;) {
    const next = await reader.read()
    if (next.done) break
    bytes += next.value.byteLength
    peak = Math.max(peak, process.memoryUsage().heapUsed)
  }
  reader.releaseLock()
  return { bytes, ttfbMs: Number(ttfbMs.toFixed(2)), durationMs: Number((performance.now() - started).toFixed(2)), heapDeltaBytes: Math.max(0, peak - before) }
}
async function concurrencyEvidence(account) {
  const first = reserveExport(account.id, new Date())
  const second = reserveExport(account.id, new Date())
  const results = await Promise.all([first, second])
  return { outcomes: results.map(result => result.ok ? 'reserved' : `retry:${result.retryAfterMinutes}`), reserved: results.filter(result => result.ok).length }
}

const suffix = randomUUID().slice(0, 8)
const one = await user(`g10-perf-1x-${suffix}`)
const ten = await user(`g10-perf-10x-${suffix}`)
try {
  await seedMetadata(one, 10)
  await seedMetadata(ten, 100)
  const baseline = await measure(one)
  const scaled = await measure(ten)
  const concurrency = await concurrencyEvidence(one)
  const heapRatio = scaled.heapDeltaBytes / Math.max(1, baseline.heapDeltaBytes)
  const ttfbRatio = scaled.ttfbMs / Math.max(1, baseline.ttfbMs)
  const evidence = {
    version: 1,
    revision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    measuredAt: new Date().toISOString(),
    metadataRows: { "1x": 10, "10x": 100 },
    baseline, scaled, heapRatio: Number(heapRatio.toFixed(2)), ttfbRatio: Number(ttfbRatio.toFixed(2)), concurrency,
  }
  assert.equal(concurrency.reserved, 1, 'same-account concurrent export requests must reserve exactly once')
  assert.ok(heapRatio < 5, `peak working heap grew ${heapRatio}x for 10x metadata`)
  assert.ok(scaled.heapDeltaBytes - baseline.heapDeltaBytes < 24 * 1024 * 1024, 'peak working heap must stay page-budget-bound')
  assert.ok(ttfbRatio < 5, `metadata TTFB grew ${ttfbRatio}x for 10x metadata`)
  console.log(JSON.stringify(evidence, null, 2))
} finally {
  for (const account of [one, ten]) {
    await database.query('delete from account_data_exports where "userId"=$1', [account.id])
    await database.query('delete from agent_runs where "userId"=$1', [account.id])
    await database.query('delete from agents where "userId"=$1', [account.id])
    await database.query('delete from mikka_workspace_members where "userId"=$1', [account.id])
    await database.query('delete from mikka_workspaces where "userId"=$1', [account.id])
    await database.query('delete from "user" where id=$1', [account.id])
  }
  await database.end()
}

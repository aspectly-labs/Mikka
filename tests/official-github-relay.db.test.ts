import assert from 'node:assert/strict'
import { createHmac, randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { channel } from 'node:diagnostics_channel'
import { after, before, beforeEach, describe, mock, test } from 'node:test'
import { Pool } from 'pg'
import { claimOfficialGitHubRelay, cleanOfficialGitHubRelays, finishOfficialGitHubRelay, nextOfficialGitHubRelay,
  openOfficialGitHubRelay, recordOfficialGitHubRelay } from '../lib/github/official-relay-store'
import { reconcileOfficialGitHubRelays, recoverOfficialGitHubRelays } from '../lib/github/official-relay-recovery'
import { verifyGitHubSignature } from '../lib/suggestions/github-webhook'
import { isE2eTarget } from './helpers/e2e-target.mjs'
import { measured } from './helpers/read-metrics'

const target = process.env.E2E_DATABASE_URL
const valid = isE2eTarget(target) && target === process.env.MIKKA_DATABASE_URL && target === process.env.DATABASE_URL
if (process.env.REQUIRE_DB === '1' && !valid) throw new Error('Official relay DB tests require matching isolated loopback _e2e URLs')
const env = { MIKKA_EDITION: 'cloud', MIKKA_DEPLOYMENT_STAGE: 'preview', MIKKA_CLOUD_BACKEND_URL: 'https://broker.example.test',
  GITHUB_APP_ID: '501', GITHUB_WEBHOOK_SECRET: 'official-relay-owner-fixture-secret', WORKSPACE_SECRETS_KEY: randomBytes(32).toString('hex') }
const sign = (body: string, secret = env.GITHUB_WEBHOOK_SECRET) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`
const delivery = (id = 'fixture-one', body = '{"installation":{"id":17},"private":"signed-fixture"}') =>
  ({ event: 'pull_request', deliveryId: id, body, signature: sign(body) })

/** Observe the original completion statements and real release, without
 * replacing SQL results or the transaction owner's COMMIT/rollback logic. */
function observeCompletion(database: Pool, afterUpdate: () => void, afterRelease: () => void = () => {}) {
  const observed = { selected: 0, updated: 0, released: 0 }
  const wrapped = new Proxy(database, { get(target, key) {
    if (key === 'connect') return async () => {
      const client = await target.connect()
      let completion = false
      return new Proxy(client, { get(raw, property) {
        if (property === 'query') return async (...args: unknown[]) => {
          const result = await Reflect.apply(raw.query, raw, args)
          const text = args[0]
          if (typeof text === 'string' && text.startsWith('SELECT id FROM official_github_relay_receipts')) {
            assert.equal(result.rowCount, 1, 'the original completion SELECT must lock the actual receipt')
            observed.selected++
          }
          if (typeof text === 'string' && text.startsWith("UPDATE official_github_relay_receipts SET state='delivered'")) {
            assert.equal(result.rowCount, 1, 'the original fenced completion UPDATE must change the actual receipt')
            completion = true; observed.updated++; afterUpdate()
          }
          return result
        }
        if (property === 'release') return (...args: unknown[]) => {
          const result = Reflect.apply(raw.release, raw, args)
          if (completion) { observed.released++; afterRelease() }
          return result
        }
        const value = Reflect.get(raw, property, raw)
        return typeof value === 'function' ? value.bind(raw) : value
      } })
    }
    const value = Reflect.get(target, key, target)
    return typeof value === 'function' ? value.bind(target) : value
  } })
  return { database: wrapped, observed }
}

describe('official relay durable recovery with PostgreSQL and actual HTTP', { skip: !valid }, () => {
  let pool: Pool, origin: string
  let handle: (request: IncomingMessage, response: ServerResponse) => Promise<void>
  let seen: { deliveryId: string; body: string }[] = []
  const server = createServer((request, response) => { void handle(request, response).catch(() => { response.destroy() }) })
  const send: typeof fetch = (input, init) => {
    assert.equal(String(input), `${env.MIKKA_CLOUD_BACKEND_URL}/mikka/cloud/v1/github/webhook`)
    assert.equal(init?.credentials, 'omit')
    assert.equal(init?.redirect, 'error')
    assert.deepEqual([...new Headers(init?.headers).keys()].sort(), ['content-type', 'x-github-delivery', 'x-github-event', 'x-hub-signature-256'])
    return fetch(`${origin}/mikka/cloud/v1/github/webhook`, init)
  }
  before(async () => {
    pool = new Pool({ connectionString: target, max: 6 })
    await pool.query('SELECT id FROM official_github_relay_receipts LIMIT 0')
    server.listen(0, '127.0.0.1'); await once(server, 'listening')
    const address = server.address(); assert.ok(address && typeof address !== 'string'); origin = `http://127.0.0.1:${address.port}`
  })
  beforeEach(async () => {
    await pool.query('TRUNCATE official_github_relay_receipts')
    seen = []
    handle = async (request, response) => {
      let body = ''
      for await (const chunk of request) body += String(chunk)
      assert.equal(request.method, 'POST')
      assert.equal(request.url, '/mikka/cloud/v1/github/webhook')
      assert.equal(request.headers.authorization, undefined)
      assert.equal(request.headers.cookie, undefined)
      assert.equal(verifyGitHubSignature(body, String(request.headers['x-hub-signature-256']), env.GITHUB_WEBHOOK_SECRET), true)
      seen.push({ deliveryId: String(request.headers['x-github-delivery']), body })
      response.writeHead(204); response.end()
    }
  })
  after(async () => {
    server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    await pool.query('TRUNCATE official_github_relay_receipts'); await pool.end()
  })

  test('commits encrypted signed bytes before returning; exact concurrent duplicates share one immutable receipt', async () => {
    const input = delivery()
    const receipts = await Promise.all(Array.from({ length: 8 }, () => recordOfficialGitHubRelay(pool, input, env)))
    assert.equal(new Set(receipts.map(row => row!.id)).size, 1)
    assert.equal(receipts.filter(row => row!.created).length, 1)
    const row = (await pool.query('SELECT * FROM official_github_relay_receipts')).rows[0]
    assert.equal(row.state, 'pending'); assert.equal(row.attempts, 0)
    const persisted = JSON.stringify(row)
    assert.equal(persisted.includes('signed-fixture'), false)
    assert.equal(persisted.includes(input.signature), false)
    assert.equal(seen.length, 0, 'recording does not send before/after COMMIT')
    const other = new Pool({ connectionString: target })
    try { assert.equal((await other.query('SELECT count(*)::int AS n FROM official_github_relay_receipts')).rows[0].n, 1) }
    finally { await other.end() }
    await assert.rejects(recordOfficialGitHubRelay(pool, { ...input, event: 'push' }, env), { detail: 'conflict' })
    await assert.rejects(recordOfficialGitHubRelay(pool, delivery(input.deliveryId, '{"changed":true}'), env), { detail: 'conflict' })
    await assert.rejects(recordOfficialGitHubRelay(pool, input, { ...env, MIKKA_CLOUD_BACKEND_URL: 'https://different.example.test' }), { detail: 'conflict' })
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM official_github_relay_receipts')).rows[0].n, 1)
  })

  test('invalid signature/configuration/payload and a real SQL failure never return a committed receipt', async () => {
    for (const input of [{ ...delivery(), signature: sign(delivery().body, 'other-secret') }, delivery('bad/header'), delivery('too-large', JSON.stringify({ value: 'x'.repeat(1_000_000) })), delivery('array', '[]')]) {
      await assert.rejects(recordOfficialGitHubRelay(pool, input, env), { detail: 'payload' })
    }
    await assert.rejects(recordOfficialGitHubRelay(pool, delivery(), { ...env, WORKSPACE_SECRETS_KEY: '' }), { detail: 'configuration' })
    await assert.rejects(recordOfficialGitHubRelay(pool, delivery(), { ...env, MIKKA_DEPLOYMENT_STAGE: 'development' }), { detail: 'configuration' })
    assert.equal(await recordOfficialGitHubRelay(pool, delivery(), { ...env, MIKKA_EDITION: 'community' }), null)
    await pool.query(`CREATE FUNCTION relay_fixture_reject() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture_commit_refused'; END $$;
      CREATE CONSTRAINT TRIGGER relay_fixture_reject AFTER INSERT ON official_github_relay_receipts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION relay_fixture_reject()`)
    try { await assert.rejects(recordOfficialGitHubRelay(pool, delivery(), env), /writeCommitUnconfirmed/) }
    finally { await pool.query('DROP TRIGGER relay_fixture_reject ON official_github_relay_receipts; DROP FUNCTION relay_fixture_reject()') }
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM official_github_relay_receipts')).rows[0].n, 0)
    assert.equal(seen.length, 0)
  })

  test('the receipt deadline releases a late real pool checkout without sending a late write', async () => {
    const waiting = new Pool({ connectionString: target, max: 1 })
    const held = await waiting.connect()
    const started = Date.now()
    const pending = recordOfficialGitHubRelay(waiting, delivery('pool-deadline'), env, { deadline: started + 150 })
      .then(() => 'fulfilled', () => 'rejected')
    try {
      const result = await Promise.race([pending, new Promise<string>(resolve => setTimeout(() => resolve('still-waiting'), 800))])
      assert.equal(result, 'rejected', 'the deadline must bound an actual exhausted pool')
    } finally {
      held.release()
      await pending
      await waiting.end()
    }
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM official_github_relay_receipts')).rows[0].n, 0,
      'a connection returned after cancellation must not begin or commit the receipt')
    assert.equal(seen.length, 0)
  })

  test('the completion deadline cancels a real blocked PostgreSQL statement before its lock is released', async () => {
    await recordOfficialGitHubRelay(pool, delivery('finish-deadline'), env)
    const row = await claimOfficialGitHubRelay(pool, 'preview'); assert.ok(row)
    const locker = await pool.connect()
    const waiting = new Pool({ connectionString: target, max: 1, application_name: 'relay-completion-deadline-fixture' })
    let pending: Promise<string> | undefined
    try {
      await locker.query('BEGIN')
      await locker.query('SELECT id FROM official_github_relay_receipts WHERE id=$1 FOR UPDATE', [row.id])
      pending = finishOfficialGitHubRelay(waiting, row, null, { deadline: Date.now() + 300 })
        .then(() => 'fulfilled', () => 'rejected')
      let blocked = false
      for (let attempt = 0; attempt < 30; attempt++) {
        const { rows: [state] } = await pool.query<{ blocked: boolean }>(`SELECT EXISTS(
          SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock'
          AND cardinality(pg_blocking_pids(pid))>0) AS blocked`, ['relay-completion-deadline-fixture'])
        if (state.blocked) { blocked = true; break }
        await new Promise(resolve => setTimeout(resolve, 5))
      }
      assert.equal(blocked, true, 'the original database query must actually be waiting on our row lock')
      const result = await Promise.race([pending, new Promise<string>(resolve => setTimeout(() => resolve('still-waiting'), 900))])
      assert.equal(result, 'rejected', 'the caller deadline must cancel the blocked statement, not await the old two-second lock timeout')
      const { rows: [state] } = await pool.query<{ active: number }>(`SELECT count(*)::int AS active FROM pg_stat_activity
        WHERE application_name=$1 AND state='active'`, ['relay-completion-deadline-fixture'])
      assert.equal(state.active, 0, 'the server query must stop before the held row is unlocked')
    } finally {
      await locker.query('ROLLBACK'); locker.release()
      await pending
      await waiting.end()
    }
    const saved = (await pool.query('SELECT state,ciphertext,lease_token FROM official_github_relay_receipts WHERE id=$1', [row.id])).rows[0]
    assert.equal(saved.state, 'pending'); assert.ok(saved.ciphertext); assert.equal(saved.lease_token, row.leaseToken)
    assert.equal(seen.length, 0)
  })

  test('a failed HTTP receipt does not block the next one, and payloads clear only after a successful fenced completion', async () => {
    await recordOfficialGitHubRelay(pool, delivery('first'), env)
    await recordOfficialGitHubRelay(pool, delivery('second'), env)
    const normal = handle
    handle = async (request, response) => {
      if (request.headers['x-github-delivery'] === 'first') { request.resume(); response.writeHead(503); response.end('fixture-sensitive-provider-response'); return }
      await normal(request, response)
    }
    const result = await recoverOfficialGitHubRelays({ database: pool, env, send })
    assert.equal(result.claimed, 2); assert.equal(result.failed, 1); assert.equal(result.delivered, 1)
    assert.deepEqual(seen, [{ deliveryId: 'second', body: delivery('second').body }])
    const rows = (await pool.query('SELECT delivery_id,state,ciphertext,iv,key_version,last_outcome FROM official_github_relay_receipts ORDER BY delivery_id')).rows
    assert.equal(rows[0].state, 'pending'); assert.ok(rows[0].ciphertext); assert.equal(rows[0].last_outcome, 'response')
    assert.equal(rows[1].state, 'delivered'); assert.equal(rows[1].ciphertext, null); assert.equal(rows[1].iv, null); assert.equal(rows[1].key_version, null)
    assert.equal(JSON.stringify(rows).includes('fixture-sensitive-provider-response'), false)
    assert.equal((await recordOfficialGitHubRelay(pool, delivery('second'), env))!.created, false)
  })

  test('leases fence concurrent workers, process loss and an earlier owner that returns late', async () => {
    await recordOfficialGitHubRelay(pool, delivery(), env)
    const claims = await Promise.all(Array.from({ length: 5 }, () => claimOfficialGitHubRelay(pool, 'preview')))
    const first = claims.find(Boolean)!; assert.equal(claims.filter(Boolean).length, 1)
    await pool.query("UPDATE official_github_relay_receipts SET created_at=now()-interval '1 minute',expires_at=now()+interval '23 hours',lease_until=now()-interval '1 second',next_attempt_at=now()-interval '1 second' WHERE id=$1", [first.id])
    const second = await claimOfficialGitHubRelay(pool, 'preview'); assert.ok(second); assert.notEqual(first.leaseToken, second.leaseToken)
    assert.equal(await finishOfficialGitHubRelay(pool, first, null), false)
    assert.equal(await finishOfficialGitHubRelay(pool, first, 'network'), false)
    assert.equal(await finishOfficialGitHubRelay(pool, second, null), true)
    assert.equal(await finishOfficialGitHubRelay(pool, second, null), false)
  })

  test('current App, stage, target and signature remain authoritative after a claim; no configuration drift retargets bytes', async () => {
    await recordOfficialGitHubRelay(pool, delivery(), env)
    const row = await claimOfficialGitHubRelay(pool, 'preview'); assert.ok(row)
    for (const changed of [{ GITHUB_APP_ID: '502' }, { MIKKA_DEPLOYMENT_STAGE: 'production' }, { MIKKA_CLOUD_BACKEND_URL: 'https://other.example.test' }]) {
      assert.throws(() => openOfficialGitHubRelay(row, { ...env, ...changed }), { detail: 'configuration' })
    }
    assert.throws(() => openOfficialGitHubRelay(row, { ...env, GITHUB_WEBHOOK_SECRET: 'rotated-fixture-secret' }), { detail: 'payload' })
    assert.throws(() => openOfficialGitHubRelay({ ...row, ciphertext: `${row.ciphertext.slice(0, -4)}AAAA` }, env), { detail: 'payload' })
    assert.deepEqual(openOfficialGitHubRelay(row, env), delivery())
    assert.equal(seen.length, 0)
    const production = await recoverOfficialGitHubRelays({ database: pool, env: { ...env, MIKKA_DEPLOYMENT_STAGE: 'production' }, send })
    assert.equal(production.claimed, 0)
  })

  test('a completion blocked on the row lock rechecks lease expiry after acquiring that lock', async () => {
    await recordOfficialGitHubRelay(pool, delivery(), env)
    const row = await claimOfficialGitHubRelay(pool, 'preview'); assert.ok(row)
    const { rows: [lease] } = await pool.query<{ lease_until: Date }>("UPDATE official_github_relay_receipts SET lease_until=now()+interval '600 milliseconds',next_attempt_at=now()+interval '600 milliseconds' WHERE id=$1 RETURNING lease_until", [row.id])
    const locker = await pool.connect()
    let completion: Promise<boolean> | undefined
    try {
      await locker.query('BEGIN')
      await locker.query('SELECT id FROM official_github_relay_receipts WHERE id=$1 FOR UPDATE', [row.id])
      completion = finishOfficialGitHubRelay(pool, row, null)
      const until = Date.now() + 500
      let waiting = false
      while (Date.now() < until) {
        const { rows: [state] } = await pool.query<{ waiting: boolean }>(`SELECT EXISTS(SELECT 1 FROM pg_stat_activity
          WHERE datname=current_database() AND cardinality(pg_blocking_pids(pid))>0 AND query LIKE '%official_github_relay_receipts%') AS waiting`)
        if (state.waiting) { waiting = true; break }
        await new Promise(resolve => setTimeout(resolve, 5))
      }
      assert.equal(waiting, true, 'real PostgreSQL observes the completion waiting on our held row lock')
      await new Promise(resolve => setTimeout(resolve, Math.max(0, lease.lease_until.getTime() - Date.now() + 50)))
      await locker.query('COMMIT')
      assert.equal(await completion, false, 'an expired holder cannot mark success after a lock wait')
      assert.equal((await pool.query('SELECT state FROM official_github_relay_receipts')).rows[0].state, 'pending')
    } finally {
      await locker.query('ROLLBACK'); locker.release()
      await completion?.catch(() => {})
    }
  })

  test('hourly recovery finishes in one transaction only when its stage has no receipts', async t => {
    const { wakeTransport } = await import('../lib/workflow-wake')
    const resume = wakeTransport.resume
    const hints: string[] = []
    wakeTransport.resume = async token => { hints.push(token) }
    t.after(() => { wakeTransport.resume = resume })
    const idle = async (empty: boolean) => {
      let checkouts = 0
      const acquired = () => { checkouts++ }
      pool.on('acquire', acquired)
      const pass = await measured(() => reconcileOfficialGitHubRelays({ database: pool, env, send }))
        .finally(() => pool.off('acquire', acquired))
      assert.deepEqual(pass.value, { enabled: true, claimed: 0, delivered: 0, failed: 0, deferred: 0, expired: 0, purged: 0 })
      if (empty) {
        assert.equal(pass.statements, 4)
        assert.equal(checkouts, 1)
      }
      await new Promise(resolve => setImmediate(resolve))
      assert.deepEqual(hints.splice(0), empty ? [] : ['due-timer:official-github-relay'])
    }

    await idle(true)
    await recordOfficialGitHubRelay(pool, delivery('production-only'), { ...env, MIKKA_DEPLOYMENT_STAGE: 'production' })
    await idle(true)
    const saved = await recordOfficialGitHubRelay(pool, delivery('preview'), env)
    const locker = await pool.connect()
    try {
      await locker.query('BEGIN')
      await locker.query('SELECT id FROM official_github_relay_receipts WHERE id=$1 FOR UPDATE', [saved!.id])
      await idle(false) // SKIP LOCKED must still leave a wake for this receipt.
    } finally { await locker.query('ROLLBACK'); locker.release() }
    const lease = await claimOfficialGitHubRelay(pool, 'preview'); assert.ok(lease)
    await idle(false) // Future attempt under a live lease.
    assert.equal(await finishOfficialGitHubRelay(pool, lease, null), true)
    await idle(false) // The retention deadline still needs a wake.
    assert.equal(seen.length, 0)
  })

  test('expiry and housekeeping are bounded, stage-bound and erase ciphertext without reviving a stale lease', async () => {
    await recordOfficialGitHubRelay(pool, delivery(), env)
    const row = await claimOfficialGitHubRelay(pool, 'preview'); assert.ok(row)
    await pool.query("UPDATE official_github_relay_receipts SET created_at=now()-interval '25 hours',expires_at=now()-interval '2 hours',next_attempt_at=now()-interval '2 hours',lease_until=now()-interval '2 hours' WHERE id=$1", [row.id])
    assert.equal(await cleanOfficialGitHubRelays(pool, 'production'), null)
    assert.deepEqual(await cleanOfficialGitHubRelays(pool, 'preview'), { expired: 1, purged: 0 })
    const terminal = (await pool.query('SELECT * FROM official_github_relay_receipts')).rows[0]
    assert.equal(terminal.state, 'expired'); assert.equal(terminal.ciphertext, null); assert.equal(terminal.iv, null); assert.equal(terminal.key_version, null)
    assert.equal(await finishOfficialGitHubRelay(pool, row, null), false)
    assert.ok((await nextOfficialGitHubRelay(pool, 'preview'))! > Date.now())
    await pool.query("UPDATE official_github_relay_receipts SET created_at=now()-interval '9 days',expires_at=now()-interval '8 days',completed_at=now()-interval '8 days',retention_until=now()-interval '1 day' WHERE id=$1", [row.id])
    assert.deepEqual(await cleanOfficialGitHubRelays(pool, 'preview'), { expired: 0, purged: 1 })
    assert.equal(await nextOfficialGitHubRelay(pool, 'preview'), null)
    assert.equal(seen.length, 0)
  })

  test('the original HTTP request is cancelled at the caller deadline, leaves a retry, and cannot complete after returning', async () => {
    await recordOfficialGitHubRelay(pool, delivery(), env)
    let started!: () => void, closed!: () => void
    const arrived = new Promise<void>(resolve => { started = resolve })
    const disconnected = new Promise<void>(resolve => { closed = resolve })
    handle = async (request, response) => { request.resume(); response.on('close', closed); started() }
    const begin = Date.now()
    const pending = recoverOfficialGitHubRelays({ database: pool, env, send, deadline: begin + 500 })
    await arrived
    const result = await pending
    await Promise.race([disconnected, new Promise((_, reject) => setTimeout(() => reject(new Error('fixture socket did not close')), 2_000))])
    assert.equal(result.failed, 1); assert.equal(result.delivered, 0); assert.ok(Date.now() - begin < 2_500)
    const row = (await pool.query('SELECT state,ciphertext,lease_token,last_outcome FROM official_github_relay_receipts')).rows[0]
    assert.equal(row.state, 'pending'); assert.ok(row.ciphertext); assert.ok(row.lease_token); assert.equal(row.last_outcome, null)
    assert.equal(result.deferred, 1, 'no completion or reschedule may be written after the caller deadline')
  })

  test('a native process killed after COMMIT but before any arm leaves work a fresh processor can deliver', async () => {
    const code = `import {Pool} from 'pg';import {recordOfficialGitHubRelay} from './lib/github/official-relay-store.ts';
      const pool=new Pool({connectionString:process.env.E2E_DATABASE_URL});
      await recordOfficialGitHubRelay(pool,${JSON.stringify(delivery('killed-after-commit'))},${JSON.stringify(env)});
      process.stdout.write('COMMITTED\\n');await new Promise(()=>{});`
    const child = spawn(process.execPath, ['--import', './scripts/server-test.mjs', '--import', 'tsx', '--input-type=module', '-e', code], { cwd: process.cwd(), env: process.env, stdio: ['ignore', 'pipe', 'pipe'] })
    const exit = once(child, 'exit')
    try {
      await new Promise<void>((resolve, reject) => {
        child.stdout.on('data', data => { if (String(data).includes('COMMITTED')) resolve() })
        child.once('error', reject); child.once('exit', () => reject(new Error('fixture writer exited before commit')))
      })
      assert.equal(seen.length, 0)
      child.kill('SIGKILL'); assert.equal((await exit)[1], 'SIGKILL')
      const fresh = new Pool({ connectionString: target })
      try {
        const result = await recoverOfficialGitHubRelays({ database: fresh, env, send })
        assert.equal(result.delivered, 1); assert.deepEqual(seen.map(row => row.deliveryId), ['killed-after-commit'])
      } finally { await fresh.end() }
    } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') }
  })

  test('the database rejects malformed scope, secret, lease and terminal combinations', async () => {
    const saved = await recordOfficialGitHubRelay(pool, delivery(), env)
    for (const change of ["stage='other'", "app_id='0'", "event='bad/header'", "request_hash='x'", 'attempts=-1',
      'key_version=NULL', 'ciphertext=NULL', "iv='invalid'", 'lease_token=gen_random_uuid()', "state='delivered'",
      "next_attempt_at='infinity'", "expires_at=created_at+interval '25 hours'"]) {
      await assert.rejects(pool.query(`UPDATE official_github_relay_receipts SET ${change} WHERE id=$1`, [saved!.id]), { code: '23514' }, change)
    }
    assert.equal((await pool.query('SELECT state FROM official_github_relay_receipts')).rows[0].state, 'pending')
    assert.equal(seen.length, 0)
  })

  test('a pass caps HTTP work at four rows and an earlier arrival advances the indexed next due time', async () => {
    const saved = await recordOfficialGitHubRelay(pool, delivery('later'), env)
    await pool.query("UPDATE official_github_relay_receipts SET next_attempt_at=now()+interval '1 hour' WHERE id=$1", [saved!.id])
    const later = await nextOfficialGitHubRelay(pool, 'preview'); assert.ok(later! > Date.now())
    for (let count = 0; count < 6; count++) await recordOfficialGitHubRelay(pool, delivery(`ready-${count}`), env)
    assert.ok((await nextOfficialGitHubRelay(pool, 'preview'))! < later!)
    const first = await recoverOfficialGitHubRelays({ database: pool, env, send })
    assert.equal(first.claimed, 4); assert.equal(first.delivered, 4); assert.equal(seen.length, 4)
    const second = await recoverOfficialGitHubRelays({ database: pool, env, send })
    assert.equal(second.claimed, 2); assert.equal(second.delivered, 2); assert.equal(seen.length, 6)
    assert.equal(await nextOfficialGitHubRelay(pool, 'preview'), later)
  })

  test('an accepted HTTP delivery with a lost completion is retried with identical identity and signed bytes', async () => {
    await recordOfficialGitHubRelay(pool, delivery('remote-accepted'), env)
    const old = await claimOfficialGitHubRelay(pool, 'preview'); assert.ok(old)
    const original = openOfficialGitHubRelay(old, env)
    const { relayOfficialGitHubWebhook } = await import('../lib/github/official-cloud-relay')
    await relayOfficialGitHubWebhook(original, { env, send })
    assert.equal(seen.length, 1)
    // The process died before its completion write. A real expired SQL lease,
    // not a made-up success receipt, gives the next processor ownership.
    await pool.query("UPDATE official_github_relay_receipts SET created_at=now()-interval '1 minute',expires_at=now()+interval '23 hours',lease_until=now()-interval '1 second',next_attempt_at=now()-interval '1 second' WHERE id=$1", [old.id])
    const result = await recoverOfficialGitHubRelays({ database: pool, env, send })
    assert.equal(result.delivered, 1); assert.equal(seen.length, 2); assert.deepEqual(seen[0], seen[1])
    assert.equal(await finishOfficialGitHubRelay(pool, old, null), false)
  })

  test('a non-settling response cancellation respects the deadline and a late result cannot mark the receipt delivered', async () => {
    await recordOfficialGitHubRelay(pool, delivery(), env)
    let complete!: () => void
    const observedSignals: AbortSignal[] = []
    const blocked = new Promise<void>(resolve => { complete = resolve })
    const response = new Response(new ReadableStream({ cancel: () => blocked }))
    const started = Date.now()
    const result = await recoverOfficialGitHubRelays({ database: pool, env, deadline: started + 250, send: async (_input, init) => { if (init?.signal) observedSignals.push(init.signal); return response } })
    assert.equal(result.failed, 1); assert.equal(result.delivered, 0); assert.equal(observedSignals.length, 1); assert.equal(observedSignals[0].aborted, true)
    assert.ok(Date.now() - started < 2_000)
    complete(); await new Promise(resolve => setImmediate(resolve))
    const row = (await pool.query('SELECT state,ciphertext,lease_token FROM official_github_relay_receipts')).rows[0]
    assert.equal(row.state, 'pending'); assert.ok(row.ciphertext); assert.ok(row.lease_token)
    assert.equal(result.deferred, 1)
  })

  test('the caller cancellation remains authoritative when the wall clock is still before its deadline', async t => {
    for (const [entry, recover] of [['processor', recoverOfficialGitHubRelays], ['hourly fallback', reconcileOfficialGitHubRelays]] as const) await t.test(entry, async () => {
      await pool.query('TRUNCATE official_github_relay_receipts')
      await recordOfficialGitHubRelay(pool, delivery('clock-boundary'), env)
      const realNow = Date.now.bind(Date), started = performance.now(), deadline = realNow() + 250
      let complete!: () => void, observed: AbortSignal | undefined
      const blocked = new Promise<void>(resolve => { complete = resolve })
      const response = new Response(new ReadableStream({ cancel: () => blocked }))
      // Reproduce the observed timer/Date.now boundary without shortening the
      // existing 250ms deadline or letting a late completion count as delivery.
      const clock = mock.method(Date, 'now', () => observed?.aborted ? deadline - 1 : realNow())
      try {
        const result = await recover({ database: pool, env, deadline,
          send: async (_input, init) => { observed = init?.signal ?? undefined; return response } })
        assert.ok(observed); assert.equal(observed.aborted, true)
        assert.equal(result.claimed, 1); assert.equal(result.failed, 1)
        assert.equal(result.delivered, 0); assert.equal(result.deferred, 1)
        assert.ok(performance.now() - started < 2_000)
      } finally { clock.mock.restore(); complete() }
      await new Promise(resolve => setImmediate(resolve))
      const row = (await pool.query('SELECT state,ciphertext,lease_token FROM official_github_relay_receipts')).rows[0]
      assert.equal(row.state, 'pending'); assert.ok(row.ciphertext); assert.ok(row.lease_token)
    })
  })

  test('caller cancellation during the actual completion statement defers the receipt before releasing its row lock', async t => {
    await recordOfficialGitHubRelay(pool, delivery('cancel-during-completion'), env)
    const caller = new AbortController(), locker = await pool.connect()
    const waiting = new Pool({ connectionString: target, max: 1, application_name: 'relay-recovery-completion-cancel-fixture' })
    const events: { stage: string; at: number; backendPID?: number; outcome?: string; sqlState?: string }[] = []
    let completionPID: number | undefined, completionSettled = false
    const diagnostic = (message: unknown) => {
      const event = message as { stage: string; backendPID?: number; outcome?: string }
      if (event.backendPID === completionPID) events.push({ stage: event.stage, at: performance.now(), backendPID: event.backendPID, outcome: event.outcome })
    }
    const lifecycle = channel('mikka.personal-mailbox.lifecycle')
    lifecycle.subscribe(diagnostic)
    const observed = new Proxy(waiting, { get(target, key) {
      if (key === 'connect') return async () => {
        const client = await target.connect()
        let completion = false
        return new Proxy(client, { get(raw, property) {
          if (property === 'query') return (...args: unknown[]) => {
            if (typeof args[0] !== 'string' || !args[0].startsWith('SELECT id FROM official_github_relay_receipts')) return Reflect.apply(raw.query, raw, args)
            completion = true
            completionPID = (raw as unknown as { processID: number }).processID
            events.push({ stage: 'query.started', at: performance.now(), backendPID: completionPID })
            raw.once('end', () => events.push({ stage: 'client.end', at: performance.now(), backendPID: completionPID }))
            return Reflect.apply(raw.query, raw, args).then((value: unknown) => {
              completionSettled = true; events.push({ stage: 'query.fulfilled', at: performance.now(), backendPID: completionPID }); return value
            }, (error: unknown) => {
              completionSettled = true; events.push({ stage: 'query.rejected', at: performance.now(), backendPID: completionPID, sqlState: (error as { code?: string }).code }); throw error
            })
          }
          if (property === 'release') return (...args: unknown[]) => {
            if (completion) events.push({ stage: 'client.release', at: performance.now(), backendPID: completionPID })
            return Reflect.apply(raw.release, raw, args)
          }
          const value = Reflect.get(raw, property, raw)
          return typeof value === 'function' ? value.bind(raw) : value
        } })
      }
      const value = Reflect.get(target, key, target)
      return typeof value === 'function' ? value.bind(target) : value
    } })
    let locked!: () => void
    const rowLocked = new Promise<void>(resolve => { locked = resolve })
    const pending = recoverOfficialGitHubRelays({ database: observed, env, signal: caller.signal,
      send: async (input, init) => {
        const response = await send(input, init)
        await locker.query('BEGIN')
        await locker.query('SELECT id FROM official_github_relay_receipts FOR UPDATE')
        locked()
        return response
      } }).then(value => ({ value, error: null }), error => ({ value: null, error }))
    try {
      assert.equal(await Promise.race([rowLocked.then(() => true), pending.then(() => false)]), true,
        'the actual HTTP delivery must acquire the row before cancellation')
      let blocked = false
      for (let attempt = 0; attempt < 30; attempt++) {
        const { rows: [state] } = await pool.query<{ blocked: boolean }>(`SELECT EXISTS(
          SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock'
          AND cardinality(pg_blocking_pids(pid))>0) AS blocked`, ['relay-recovery-completion-cancel-fixture'])
        if (state.blocked) { blocked = true; break }
        await new Promise(resolve => setTimeout(resolve, 5))
      }
      assert.equal(blocked, true, 'the real completion SQL must wait on the held row')
      caller.abort()
      const result = await Promise.race([pending, new Promise<null>(resolve => setTimeout(() => resolve(null), 900))])
      assert.ok(result, 'the processor must settle while the row lock is still held')
      assert.equal(result.error, null); assert.ok(result.value)
      assert.equal(result.value.claimed, 1); assert.equal(result.value.delivered, 0)
      assert.equal(result.value.failed, 0); assert.equal(result.value.deferred, 1)
      const { rows: [state] } = await pool.query<{ active: number }>(`SELECT count(*)::int AS active FROM pg_stat_activity
        WHERE application_name=$1 AND state='active'`, ['relay-recovery-completion-cancel-fixture'])
      t.diagnostic(JSON.stringify({ events, completionSettled, active: state.active }))
      assert.equal(state.active, 0, 'the completion query must stop before unlocking its row')
      assert.equal(completionSettled, true, 'the original SQL result must settle before reporting known cancellation')
      const settledAt = events.findIndex(event => event.stage === 'query.rejected' || event.stage === 'query.fulfilled')
      assert.ok(settledAt >= 0 && settledAt < events.findIndex(event => event.stage === 'client.release'),
        'the checked-out connection must remain owned until its original SQL settles')
    } finally {
      caller.abort(); await locker.query('ROLLBACK'); locker.release()
      await pending; await waiting.end()
      lifecycle.unsubscribe(diagnostic)
    }
    const saved = (await pool.query('SELECT state,ciphertext,lease_token FROM official_github_relay_receipts')).rows[0]
    assert.equal(saved.state, 'pending'); assert.ok(saved.ciphertext); assert.ok(saved.lease_token)
    assert.equal(seen.length, 1)
    await pool.query("UPDATE official_github_relay_receipts SET created_at=now()-interval '1 minute',expires_at=now()+interval '23 hours',lease_until=now()-interval '1 second',next_attempt_at=now()-interval '1 second'")
    const recovered = await recoverOfficialGitHubRelays({ database: pool, env, send })
    assert.equal(recovered.delivered, 1); assert.equal(seen.length, 2); assert.deepEqual(seen[0], seen[1])
  })

  test('an elapsed caller deadline before its timer fires rolls back real completion and remains retryable', async t => {
    for (const [entry, recover] of [['processor', recoverOfficialGitHubRelays], ['hourly fallback', reconcileOfficialGitHubRelays]] as const) await t.test(entry, async () => {
      await pool.query('TRUNCATE official_github_relay_receipts'); seen = []
      await recordOfficialGitHubRelay(pool, delivery('clock-before-timer'), env)
      const actual = new Pool({ connectionString: target, max: 1, application_name: 'relay-clock-before-timer-fixture' })
      const realNow = Date.now.bind(Date), started = performance.now(), deadline = realNow() + 250
      let advance = false, signal: AbortSignal | undefined
      const owner = observeCompletion(actual, () => {
        assert.ok(signal); assert.equal(signal.aborted, false, 'the actual timer must not already cover this edge')
        advance = true
      })
      const clock = mock.method(Date, 'now', () => advance ? deadline + 1 : realNow())
      try {
        const outcome = await recover({ database: owner.database, env, deadline,
          send: (input, init) => { signal = init?.signal ?? undefined; return send(input, init) } })
          .then(value => ({ value, error: null }), error => ({ value: null, error }))
        assert.equal(advance, true); assert.ok(signal); assert.equal(signal.aborted, false)
        assert.equal(outcome.error, null); assert.ok(outcome.value)
        assert.equal(outcome.value.claimed, 1); assert.equal(outcome.value.delivered, 0)
        assert.equal(outcome.value.failed, 0); assert.equal(outcome.value.deferred, 1)
        assert.ok(performance.now() - started < 2_000)
        assert.deepEqual(owner.observed, { selected: 1, updated: 1, released: 1 })
      } finally { clock.mock.restore(); await actual.end() }
      const saved = (await pool.query('SELECT state,ciphertext,lease_token FROM official_github_relay_receipts')).rows[0]
      assert.equal(saved.state, 'pending'); assert.ok(saved.ciphertext); assert.ok(saved.lease_token)
      const { rows: [state] } = await pool.query<{ active: number }>(`SELECT count(*)::int AS active FROM pg_stat_activity
        WHERE application_name=$1 AND state='active'`, ['relay-clock-before-timer-fixture'])
      assert.equal(state.active, 0); assert.equal(seen.length, 1)
      await pool.query("UPDATE official_github_relay_receipts SET created_at=now()-interval '1 minute',expires_at=now()+interval '23 hours',lease_until=now()-interval '1 second',next_attempt_at=now()-interval '1 second'")
      assert.equal((await recoverOfficialGitHubRelays({ database: pool, env, send })).delivered, 1)
      assert.equal(seen.length, 2); assert.deepEqual(seen[0], seen[1])
    })
  })

  test('an unconfirmed completion COMMIT remains an error with its actual pending receipt', async () => {
    await recordOfficialGitHubRelay(pool, delivery('completion-commit-refused'), env)
    await pool.query(`CREATE FUNCTION relay_fixture_reject_completion() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture_completion_commit_refused'; END $$;
      CREATE CONSTRAINT TRIGGER relay_fixture_reject_completion AFTER UPDATE ON official_github_relay_receipts
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.state='delivered') EXECUTE FUNCTION relay_fixture_reject_completion()`)
    try {
      await assert.rejects(recoverOfficialGitHubRelays({ database: pool, env, send }),
        { message: 'writeCommitUnconfirmed', commitState: 'unconfirmed' })
      const saved = (await pool.query('SELECT state,ciphertext,lease_token FROM official_github_relay_receipts')).rows[0]
      assert.equal(saved.state, 'pending'); assert.ok(saved.ciphertext); assert.ok(saved.lease_token)
      assert.equal(seen.length, 1)
    } finally { await pool.query('DROP TRIGGER relay_fixture_reject_completion ON official_github_relay_receipts; DROP FUNCTION relay_fixture_reject_completion()') }
  })

  test('a real completion followed by a release timeout remains a committed cleanup error', async () => {
    await recordOfficialGitHubRelay(pool, delivery('completion-release-failed'), env)
    const actual = new Pool({ connectionString: target, max: 1, application_name: 'relay-completion-release-fixture' })
    let signal: AbortSignal | undefined
    const owner = observeCompletion(actual, () => {}, () => { throw new DOMException('fixture_release_timeout', 'TimeoutError') })
    try {
      await assert.rejects(recoverOfficialGitHubRelays({ database: owner.database, env,
        send: (input, init) => { signal = init?.signal ?? undefined; return send(input, init) } }),
      { message: 'writeTransactionCleanupUncertain', commitState: 'committed' })
      assert.ok(signal); assert.equal(signal.aborted, false)
      assert.deepEqual(owner.observed, { selected: 1, updated: 1, released: 1 })
      const saved = (await pool.query('SELECT state,ciphertext,lease_token FROM official_github_relay_receipts')).rows[0]
      assert.equal(saved.state, 'delivered'); assert.equal(saved.ciphertext, null); assert.equal(saved.lease_token, null)
      assert.equal(seen.length, 1)
    } finally { await actual.end() }
  })

  test('expiry and terminal housekeeping each stop at one hundred rows without touching another deployment stage', async () => {
    for (let count = 0; count < 101; count++) await recordOfficialGitHubRelay(pool, delivery(`expiry-${count}`), env)
    await recordOfficialGitHubRelay(pool, delivery('other-stage'), { ...env, MIKKA_DEPLOYMENT_STAGE: 'production' })
    await pool.query("UPDATE official_github_relay_receipts SET created_at=now()-interval '25 hours',expires_at=now()-interval '1 hour',next_attempt_at=now()-interval '1 hour' WHERE stage='preview'")
    assert.deepEqual(await cleanOfficialGitHubRelays(pool, 'preview'), { expired: 100, purged: 0 })
    assert.deepEqual(await cleanOfficialGitHubRelays(pool, 'preview'), { expired: 1, purged: 0 })
    await pool.query("UPDATE official_github_relay_receipts SET created_at=now()-interval '9 days',expires_at=now()-interval '8 days',completed_at=now()-interval '8 days',retention_until=now()-interval '1 day' WHERE stage='preview'")
    assert.deepEqual(await cleanOfficialGitHubRelays(pool, 'preview'), { expired: 0, purged: 100 })
    assert.deepEqual(await cleanOfficialGitHubRelays(pool, 'preview'), { expired: 0, purged: 1 })
    assert.deepEqual((await pool.query('SELECT delivery_id,state FROM official_github_relay_receipts')).rows, [{ delivery_id: 'other-stage', state: 'pending' }])
    assert.equal(seen.length, 0)
  })

  test('the actual authenticated hourly HTTP route recovers after lost starts even when the suggestions backfill fails', async () => {
    const previous = new Map<string, string | undefined>()
    for (const [key, value] of Object.entries({ ...env, CRON_SECRET: 'fixture-relay-cron-secret' })) { previous.set(key, process.env[key]); process.env[key] = value }
    previous.set('MIKKA_DEPLOYMENT_ID', process.env.MIKKA_DEPLOYMENT_ID); delete process.env.MIKKA_DEPLOYMENT_ID
    const { armDueTimer, dueTimerTransport } = await import('../lib/due-timer')
    const { wakeTransport } = await import('../lib/workflow-wake')
    const transport = { start: dueTimerTransport.start, holder: dueTimerTransport.holder, resume: wakeTransport.resume }
    const hints: unknown[] = []
    dueTimerTransport.holder = async () => null
    dueTimerTransport.start = async kind => { hints.push({ kind }); throw new Error('fixture-workflow-unavailable') }
    wakeTransport.resume = async (token, payload) => { hints.push({ token, payload }); throw new Error('fixture-token-missing') }
    mock.module(new URL('../lib/suggestions/reconcile.ts', import.meta.url).href, { namedExports: { reconcileSuggestions: async () => { throw new Error('fixture-old-branch') } } })
    const originalFetch = globalThis.fetch
    const fetchMock = mock.method(globalThis, 'fetch', (input: string | URL | Request, init?: RequestInit) =>
      String(input) === `${env.MIKKA_CLOUD_BACKEND_URL}/mikka/cloud/v1/github/webhook` ? originalFetch(`${origin}/mikka/cloud/v1/github/webhook`, init) : originalFetch(input, init))
    const errors = mock.method(console, 'error', () => {})
    try {
      await recordOfficialGitHubRelay(pool, delivery('cron-recovered'), env)
      await recordOfficialGitHubRelay(pool, delivery('different-stage'), { ...env, MIKKA_DEPLOYMENT_STAGE: 'production' })
      await armDueTimer('official-github-relay')
      await armDueTimer('official-github-relay')
      assert.equal(seen.length, 0)
      const { GET } = await import('../app/api/cron/suggestions-reconcile/route')
      const broker = handle
      handle = async (request, response) => {
        if (request.method !== 'GET') return broker(request, response)
        const result = await GET(new Request(`${origin}${request.url}`, { headers: request.headers.authorization ? { authorization: request.headers.authorization } : {} }))
        response.writeHead(result.status, Object.fromEntries(result.headers)); response.end(await result.text())
      }
      const denied = await originalFetch(`${origin}/api/cron/suggestions-reconcile`)
      assert.equal(denied.status, 401); await denied.body?.cancel(); assert.equal(seen.length, 0)
      const response = await originalFetch(`${origin}/api/cron/suggestions-reconcile?stage=production&recipient=https://unrelated.example.test&kind=other`, {
        headers: { authorization: 'Bearer fixture-relay-cron-secret' },
      })
      assert.equal(response.status, 502, 'the backfill failure remains visible')
      const result = await response.json()
      assert.equal(result.officialGitHubRelay.delivered, 1)
      assert.deepEqual(result.outcome, { suggestions: 'failed', officialGitHubRelay: 'ok' })
      assert.deepEqual(seen.map(row => row.deliveryId), ['cron-recovered'])
      assert.equal((await pool.query("SELECT state FROM official_github_relay_receipts WHERE delivery_id='different-stage'")).rows[0].state, 'pending')
      assert.deepEqual(hints, Array.from({ length: 3 }, () => [
        { token: 'due-timer:official-github-relay', payload: {} }, { kind: 'official-github-relay' },
      ]).flat(), 'only the fixed kind and empty wake payload cross the Workflow boundary')
      assert.equal(JSON.stringify(errors.mock.calls).includes('fixture-old'), false)
      let releaseHint!: () => void
      const heldHint = new Promise<void>(resolve => { releaseHint = resolve })
      wakeTransport.resume = async () => { await heldHint }
      const pendingResponse = originalFetch(`${origin}/api/cron/suggestions-reconcile`, {
        headers: { authorization: 'Bearer fixture-relay-cron-secret' },
      })
      try {
        const response = await Promise.race([pendingResponse, new Promise<null>(resolve => setTimeout(() => resolve(null), 800))])
        assert.ok(response, 'a non-settling optional Workflow hint must not delay the actual HTTP response')
        assert.equal(response.status, 502, 'the two original branch failures remain visible')
        assert.equal((await response.json()).officialGitHubRelay.claimed, 0)
      } finally {
        releaseHint()
        const finalResponse = await pendingResponse
        if (!finalResponse.bodyUsed) await finalResponse.body?.cancel()
      }
    } finally {
      fetchMock.mock.restore(); errors.mock.restore()
      dueTimerTransport.start = transport.start; dueTimerTransport.holder = transport.holder; wakeTransport.resume = transport.resume
      for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
      await (await import('../lib/db')).pool.end()
    }
  })
})

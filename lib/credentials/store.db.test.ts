import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { CredentialStore } from './store'
import { hashNonce } from '@mikka/credential-security/access'
import { CredentialError } from '@mikka/protocol/credential-contracts'
import { fillCredential } from '@mikka/credential-security/fill'
import type { Kms } from '@mikka/credential-security/kms'
import { disposableDatabase } from '../../tests/helpers/e2e-target.mjs'

const databaseURL = process.env.CREDENTIAL_TEST_DATABASE_URL ?? process.env.E2E_DATABASE_URL
if (databaseURL && process.env.CREDENTIAL_TEST_RETAIN_RESOURCES !== '1') throw new Error('Credential database tests require explicit resource retention')
if (process.env.REQUIRE_DB === '1' && !databaseURL) throw new Error('Credential test database is required')
test('real PostgreSQL: owner/workspace binding, one-use forms/leases, revocation and opaque responses', { skip: !databaseURL }, async () => {
  process.env.BETTER_AUTH_SECRET = randomBytes(32).toString('hex')
  const target = new URL(databaseURL!)
  const isolated = target.pathname === '/credential_test' || disposableDatabase(process.env, databaseURL)
  if (!isolated) throw new Error('Use the isolated credential test database')
  const schema = `credential_${randomBytes(8).toString('hex')}`, admin = new Pool({ connectionString: databaseURL })
  await admin.query(`CREATE SCHEMA ${schema}`)
  const pool = new Pool({ connectionString: databaseURL, options: `-c search_path=${schema}` })
  try {
    await pool.query(`CREATE TABLE "user"(id text PRIMARY KEY); CREATE TABLE bots(id uuid PRIMARY KEY,"ownerId" text,"workspaceId" uuid); CREATE TABLE bot_subagents(id uuid PRIMARY KEY,"ownerId" text,"workspaceId" uuid,"botId" uuid,status text); CREATE TABLE agent_runs(id uuid,"userId" text,"botId" uuid,"stopRequestedAt" timestamptz,status text,"leaseExpiresAt" timestamptz)`)
    await pool.query(await readFile(new URL('../../drizzle/20261029012027_account_credential_vault.sql', import.meta.url), 'utf8'))
    await pool.query(await readFile(new URL('../../drizzle/20261030204833_workspace_audit_events.sql', import.meta.url), 'utf8'))
    const a = { userId: 'owner-a', workspaceId: randomUUID(), botId: randomUUID(), subagentId: randomUUID() }
    const b = { userId: 'owner-b', workspaceId: a.workspaceId, botId: randomUUID(), subagentId: randomUUID() }
    await pool.query(`INSERT INTO "user"(id) VALUES('owner-a'),('owner-b')`)
    for (const caller of [a, b]) {
      await pool.query('INSERT INTO bots VALUES($1,$2,$3)', [caller.botId, caller.userId, caller.workspaceId])
      await pool.query(`INSERT INTO bot_subagents VALUES($1,$2,$3,$4,'needs_you')`, [caller.subagentId, caller.userId, caller.workspaceId, caller.botId])
    }
    const kms: Kms = { generate: async () => ({ plaintext: randomBytes(32), wrapped: 'synthetic-kms-context-tested-in-unit-suite' }), decrypt: async () => { throw new Error('Must not decrypt in rejected paths') } }
    const fixturePassword = randomBytes(24).toString('base64url')
    const store = new CredentialStore(pool, kms), origin = 'https://example.com'
    const browserTarget = { targetId: 'test-page', origin, endpoint: 'https://123.e2b.app/rpc?token=private', expiresAt: Date.now() + 120000 }
    const challenge = await store.challenge(a, origin)
    const input = { nonce: challenge.nonce, origin, username: 'test-account', password: fixturePassword }
    await assert.rejects(store.save({ ...a, userId: b.userId }, input), CredentialError)
    await assert.rejects(store.save({ ...a, workspaceId: randomUUID() }, input), CredentialError)
    const saved = await store.save(a, input)
    assert.deepEqual(saved, { status: 'saved', origin })
    await assert.rejects(store.save(a, input), CredentialError)
    assert.deepEqual(await store.lease(b, origin, browserTarget), { status: 'needs_login', origin })
    const metadata = await store.list(a)
    assert.equal(metadata.length, 1)
    assert(!JSON.stringify(metadata).includes('credentialId'))
    assert(!JSON.stringify(metadata).includes(input.password))

    const run = { userId: a.userId, workspaceId: a.workspaceId, botId: a.botId, runId: randomUUID() }
    await pool.query(`INSERT INTO agent_runs VALUES($1,$2,$3,NULL,'running',now()+interval '1 hour')`, [run.runId, run.userId, run.botId])
    await assert.rejects(store.lease({ ...run, workspaceId: randomUUID() }, origin, browserTarget, undefined, true), CredentialError)
    assert.equal((await pool.query('SELECT 1 FROM credential_fill_leases')).rowCount, 0)
    const runLease = await store.lease(run, origin, browserTarget, undefined, true)
    assert(runLease.status === 'ready')
    const binding = await pool.query(`SELECT user_id, workspace_id, bot_id, subagent_id, run_id, origin,
      target->>'targetId' AS page, target->>'credentialMode' AS mode FROM credential_fill_leases WHERE nonce_hash=$1`, [hashNonce(runLease.lease)])
    assert.deepEqual(binding.rows, [{
      user_id: run.userId, workspace_id: run.workspaceId, bot_id: run.botId, subagent_id: null, run_id: run.runId,
      origin, page: browserTarget.targetId, mode: 'password',
    }])

    const otherBot = { ...a, botId: randomUUID(), subagentId: randomUUID() }
    await pool.query('INSERT INTO bots VALUES($1,$2,$3)', [otherBot.botId, a.userId, a.workspaceId])
    await pool.query(`INSERT INTO bot_subagents VALUES($1,$2,$3,$4,'running')`, [otherBot.subagentId, a.userId, a.workspaceId, otherBot.botId])
    const lease = await store.lease(otherBot, origin, browserTarget)
    assert.equal(lease.status, 'ready')
    if (lease.status !== 'ready') throw new Error()
    const guard = { begin: async () => { throw new CredentialError() }, end: async () => {} }
    await assert.rejects(fillCredential(pool, lease.lease, { kms, guard }), CredentialError)
    await assert.rejects(fillCredential(pool, lease.lease, { kms, guard }), CredentialError)
    const retry = await store.lease(otherBot, origin, browserTarget, undefined, true)
    if (retry.status !== 'ready') throw new Error()
    const retryTarget = (await pool.query('SELECT target FROM credential_fill_leases WHERE nonce_hash=$1', [hashNonce(retry.lease)])).rows[0].target
    assert.equal(retryTarget.credentialMode, 'password')
    await assert.rejects(fillCredential(pool, retry.lease, { kms, guard }), CredentialError)
    const issueCodeLease = async () => {
      const { nonce } = await store.challenge(a, origin)
      return store.otpLease(a, { nonce, origin, code: '123456' }, browserTarget)
    }
    const codeLease = await issueCodeLease()
    await assert.rejects(fillCredential(pool, codeLease, { kms, guard }), CredentialError)
    assert.equal((await pool.query(`SELECT count(*)::int AS count FROM credential_fill_leases WHERE input_kind='otp' AND input_envelope IS NOT NULL`)).rows[0].count, 0)
    await assert.rejects(fillCredential(pool, codeLease, { kms, guard }), CredentialError)
    const expired = await store.lease(a, origin, browserTarget)
    if (expired.status !== 'ready') throw new Error()
    await pool.query(`UPDATE credential_fill_leases SET expires_at=now()-interval '1 second' WHERE nonce_hash=$1`, [hashNonce(expired.lease)])
    await assert.rejects(fillCredential(pool, expired.lease, { kms, guard }), CredentialError)

    // Replacing this login keeps its identity and expires the original session in place.
    const session = (await pool.query(`INSERT INTO browser_sessions(credential_id,wrapped_dek,nonce,ciphertext,expires_at)
      SELECT credential_id,wrapped_dek,nonce,ciphertext,now()+interval '1 hour' FROM credential_secrets RETURNING credential_id,nonce`)).rows[0]
    // An independent connection must see each committed replacement, even when the session has already expired.
    const replaceLogin = async () => {
      const { nonce } = await store.challenge(run, origin)
      assert.deepEqual(await store.save(run, { ...input, nonce, password: randomBytes(24).toString('base64url') }), { status: 'saved', origin })
      const updated = await admin.query(`SELECT s.nonce, b.expires_at::text AS expiry
        FROM "${schema}".credential_secrets s JOIN "${schema}".browser_sessions b USING (credential_id)
        WHERE s.credential_id=$1 AND b.nonce=$2 AND b.expires_at<=now()`, [session.credential_id, session.nonce])
      assert.equal(updated.rowCount, 1)
      return updated.rows[0]
    }
    const first = await replaceLogin()
    assert.notEqual(first.nonce, session.nonce)
    assert.ok(first.expiry)
    const second = await replaceLogin()
    assert.notEqual(second.nonce, first.nonce)
    assert.equal(second.expiry, first.expiry)

    // Only the owner can expire the session and clear a pending code. Earlier claims keep their timestamps.
    await pool.query(`UPDATE browser_sessions SET expires_at=now()+interval '1 hour' WHERE credential_id=$1`, [session.credential_id])
    const pendingCode = await issueCodeLease()
    const leaseTimes = async () => (await pool.query('SELECT consumed_at::text, expires_at::text FROM credential_fill_leases WHERE nonce_hash=$1', [hashNonce(lease.lease)])).rows[0]
    const firstClaim = await leaseTimes()
    assert.ok(firstClaim.consumed_at)
    const leasesBeforeRevocation = (await pool.query('SELECT count(*)::int AS count FROM credential_fill_leases')).rows[0].count
    assert.deepEqual(await store.remove(b, origin, input.username), { status: 'revoked' })
    assert.equal((await store.list(a)).length, 1)
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM browser_sessions WHERE expires_at>now()')).rows[0].count, 1)
    assert.equal((await pool.query('SELECT 1 FROM credential_fill_leases WHERE nonce_hash=$1 AND consumed_at IS NULL AND input_envelope IS NOT NULL', [hashNonce(pendingCode)])).rowCount, 1)
    assert.deepEqual(await store.remove(a, origin, input.username), { status: 'revoked' })
    assert.equal((await admin.query(`SELECT 1 FROM "${schema}".credentials WHERE id=$1 AND revoked_at IS NOT NULL`, [session.credential_id])).rowCount, 1)
    assert.equal((await store.list(a)).length, 0)
    assert.deepEqual(await store.lease(a, origin, browserTarget), { status: 'needs_login', origin })
    assert.equal((await pool.query('SELECT * FROM credential_secrets')).rowCount, 1)
    assert.equal((await pool.query('SELECT * FROM browser_sessions')).rowCount, 1)
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM browser_sessions WHERE expires_at>now()')).rows[0].count, 0)
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM credential_fill_leases')).rows[0].count, leasesBeforeRevocation)
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM credential_fill_leases WHERE consumed_at IS NULL OR input_envelope IS NOT NULL')).rows[0].count, 0)
    assert.deepEqual(await leaseTimes(), firstClaim)
  } finally {
    await pool.end()
    await admin.end()
  }
})

test('real PostgreSQL: observed credential lease inserts once and stays guarded', { skip: !databaseURL }, async () => {
  process.env.BETTER_AUTH_SECRET = randomBytes(32).toString('hex')
  const targetUrl = new URL(databaseURL!)
  const isolated = targetUrl.pathname === '/credential_test' || disposableDatabase(process.env, databaseURL)
  if (!isolated) throw new Error('Use the isolated credential test database')
  const schema = `credential_${randomBytes(8).toString('hex')}`, admin = new Pool({ connectionString: databaseURL })
  await admin.query(`CREATE SCHEMA ${schema}`)
  const pool = new Pool({ connectionString: databaseURL, options: `-c search_path=${schema}` })
  try {
    await pool.query(`CREATE TABLE "user"(id text PRIMARY KEY); CREATE TABLE bots(id uuid PRIMARY KEY,"ownerId" text,"workspaceId" uuid); CREATE TABLE bot_subagents(id uuid PRIMARY KEY,"ownerId" text,"workspaceId" uuid,"botId" uuid,status text,"targetId" text,epoch integer); CREATE TABLE agent_runs(id uuid,"userId" text,"botId" uuid,"stopRequestedAt" timestamptz,status text,"leaseExpiresAt" timestamptz); CREATE TABLE workspace_computer_policies("workspaceId" uuid PRIMARY KEY, permission text NOT NULL, version integer NOT NULL)`)
    await pool.query(await readFile(new URL('../../drizzle/20261029012027_account_credential_vault.sql', import.meta.url), 'utf8'))
    await pool.query(await readFile(new URL('../../drizzle/20261030204833_workspace_audit_events.sql', import.meta.url), 'utf8'))
    const actor = { userId: 'fixture-owner', workspaceId: randomUUID(), botId: randomUUID(), subagentId: randomUUID() }
    await pool.query('INSERT INTO "user"(id) VALUES($1)', [actor.userId])
    await pool.query('INSERT INTO bots VALUES($1,$2,$3)', [actor.botId, actor.userId, actor.workspaceId])
    await pool.query(`INSERT INTO bot_subagents VALUES($1,$2,$3,$4,'running','fixture-target',1)`, [actor.subagentId, actor.userId, actor.workspaceId, actor.botId])
    await pool.query(`INSERT INTO workspace_computer_policies VALUES($1,'allow',1)`, [actor.workspaceId])
    let key: Buffer | undefined, decrypts = 0, ended = false, inserted = 0
    const kms: Kms = {
      async generate() { key = randomBytes(32); return { plaintext: Buffer.from(key), wrapped: 'synthetic-key' } },
      async decrypt() { decrypts++; if (!key) throw new Error('missing fixture key'); return Buffer.from(key) },
    }
    const fixturePassword = randomBytes(24).toString('base64url')
    const store = new CredentialStore(pool, kms), origin = 'https://example.com'
    const challenge = await store.challenge(actor, origin)
    await store.save(actor, { nonce: challenge.nonce, origin, username: 'fixture-user', password: fixturePassword })
    const target = { targetId: 'fixture-target', origin, endpoint: 'https://fixture.e2b.app/', expiresAt: Date.now() + 60000, observedInput: { loaderId: 'fixture-loader', backendNodeId: 7, credentialRole: 'password' as const, epoch: 1, permissionVersion: 1 } }
    const cdp = { async attach() {}, async origin() {}, async call() { return { frameTree: { frame: { url: origin, loaderId: 'fixture-loader' } } } }, async insertAtObservedInput(_origin: string, _loader: string, _node: number, _role: string, value: string) { assert.equal(value, fixturePassword); inserted++ }, close() {} }
    const guard = { async begin() {
      const observer = await pool.connect()
      try {
        await observer.query('BEGIN')
        await assert.rejects(observer.query('SELECT id FROM bot_subagents WHERE id=$1 FOR UPDATE NOWAIT', [actor.subagentId]), (error: unknown) => (error as { code?: string }).code === '55P03')
      } finally { await observer.query('ROLLBACK'); observer.release() }
      return { cdpUrl: 'wss://fixture.e2b.app/', targetId: 'fixture-target', guardToken: 'fixture' }
    }, async end() { ended = true } }
    const lease = await store.lease(actor, origin, target, undefined, true)
    if (lease.status !== 'ready') throw new Error('fixture lease not issued')
    assert.deepEqual(await fillCredential(pool, lease.lease, { kms, guard, connect: (async () => cdp) as never }), { status: 'guarded', origin })
    assert.equal(inserted, 1); assert.equal(decrypts, 1); assert.equal(ended, false)
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM browser_sessions')).rows[0].count, 0)
    await assert.rejects(fillCredential(pool, lease.lease, { kms, guard, connect: (async () => cdp) as never }), CredentialError)
    // Pause after the lease is durably claimed on a real independent client.
    // A password update must fence this already-claimed old revision too.
    const beforeUpdate = await store.lease(actor, origin, target, undefined, true)
    if (beforeUpdate.status !== 'ready') throw new Error('fixture lease not issued')
    let signalClaimed!: () => void, resumeClaim!: () => void
    const claimed = new Promise<void>(resolve => { signalClaimed = resolve })
    const resume = new Promise<void>(resolve => { resumeClaim = resolve })
    const delayedPool = {
      async query(sql: string, values: unknown[]) {
        const result = await pool.query(sql, values)
        if (sql.startsWith('WITH candidate')) { signalClaimed(); await resume }
        return result
      },
      connect: () => pool.connect(),
    }
    const oldFill = fillCredential(delayedPool as never, beforeUpdate.lease, { kms, guard, connect: (async () => cdp) as never })
    const refused = assert.rejects(oldFill, CredentialError)
    await claimed
    try {
      const updateChallenge = await store.challenge(actor, origin)
      await store.save(actor, { nonce: updateChallenge.nonce, origin, username: 'fixture-user', password: randomBytes(24).toString('base64url') })
    } finally { resumeClaim() }
    await refused
    assert.equal(decrypts, 1); assert.equal(inserted, 1)
    const stale = await store.lease(actor, origin, target, undefined, true)
    if (stale.status !== 'ready') throw new Error('fixture lease not issued')
    await pool.query('UPDATE workspace_computer_policies SET version=2 WHERE "workspaceId"=$1', [actor.workspaceId])
    await assert.rejects(fillCredential(pool, stale.lease, { kms, guard, connect: (async () => cdp) as never }), CredentialError)
    assert.equal(decrypts, 1); assert.equal(inserted, 1)
    const revocable = await store.lease(actor, origin, { ...target, observedInput: { ...target.observedInput, permissionVersion: 2 } }, undefined, true)
    if (revocable.status !== 'ready') throw new Error('fixture lease not issued')
    assert.deepEqual(await store.remove(actor, origin, 'fixture-user'), { status: 'revoked' })
    await assert.rejects(fillCredential(pool, revocable.lease, { kms, guard, connect: (async () => cdp) as never }), CredentialError)
    assert.equal(decrypts, 1); assert.equal(inserted, 1)
  } finally {
    await pool.end()
    await admin.end()
  }
})

test('real PostgreSQL: settings save a login without a browser, only for its owner', { skip: !databaseURL }, async () => {
  const targetUrl = new URL(databaseURL!)
  const isolated = targetUrl.pathname === '/credential_test' || disposableDatabase(process.env, databaseURL)
  if (!isolated) throw new Error('Use the isolated credential test database')
  const schema = `credential_${randomBytes(8).toString('hex')}`, admin = new Pool({ connectionString: databaseURL })
  await admin.query(`CREATE SCHEMA ${schema}`)
  const pool = new Pool({ connectionString: databaseURL, options: `-c search_path=${schema}` })
  try {
    await pool.query(`CREATE TABLE "user"(id text PRIMARY KEY); CREATE TABLE bots(id uuid PRIMARY KEY,"ownerId" text,"workspaceId" uuid); CREATE TABLE bot_subagents(id uuid PRIMARY KEY,"ownerId" text,"workspaceId" uuid,"botId" uuid,status text); CREATE TABLE agent_runs(id uuid,"userId" text,"botId" uuid,"stopRequestedAt" timestamptz,status text,"leaseExpiresAt" timestamptz)`)
    await pool.query(await readFile(new URL('../../drizzle/20261029012027_account_credential_vault.sql', import.meta.url), 'utf8'))
    await pool.query(await readFile(new URL('../../drizzle/20261030204833_workspace_audit_events.sql', import.meta.url), 'utf8'))
    const owner = { userId: 'owner-a', workspaceId: randomUUID(), auditActor: { type: 'user' as const, id: 'owner-a', name: 'Owner A' } }
    const other = { userId: 'owner-b', workspaceId: owner.workspaceId }
    await pool.query(`INSERT INTO "user"(id) VALUES('owner-a'),('owner-b')`)
    const ownerBot = { ...owner, botId: randomUUID(), subagentId: randomUUID() }
    const otherBot = { ...other, botId: randomUUID(), subagentId: randomUUID() }
    for (const caller of [ownerBot, otherBot]) {
      await pool.query('INSERT INTO bots VALUES($1,$2,$3)', [caller.botId, caller.userId, caller.workspaceId])
      await pool.query(`INSERT INTO bot_subagents VALUES($1,$2,$3,$4,'running')`, [caller.subagentId, caller.userId, caller.workspaceId, caller.botId])
    }
    let generated = 0
    const kms: Kms = { generate: async () => { generated++; return { plaintext: randomBytes(32), wrapped: 'synthetic-key' } }, decrypt: async () => { throw new Error('Saving never decrypts') } }
    const store = new CredentialStore(pool, kms)
    const password = randomBytes(24).toString('base64url'), replacement = randomBytes(24).toString('base64url')

    // The site is canonicalized; anything that is not https is refused before any key is made.
    await assert.rejects(store.saveDirect(owner, { origin: 'http://example.com', username: 'fixture-user', password }), (error: unknown) => error instanceof CredentialError && error.code === 'credential_origin_invalid')
    await assert.rejects(store.saveDirect(owner, { origin: 'https://example.com', username: 'fixture-user', password: 'two\nlines' }), CredentialError)
    assert.equal(generated, 0)
    const saved = await store.saveDirect(owner, { origin: 'https://Example.com/login?next=1', username: 'fixture-user', password })
    assert.equal(saved.status, 'saved')
    assert.equal(saved.origin, 'https://example.com')
    assert(!JSON.stringify(saved).includes(password))
    assert.equal((await store.list(owner)).length, 1)
    assert.equal((await store.list(other)).length, 0)

    // Saved from settings, it is usable by the owner's bots and by nobody else's.
    const browserTarget = { targetId: 'fixture-page', origin: 'https://example.com', endpoint: 'https://fixture.e2b.app/', expiresAt: Date.now() + 120000 }
    assert.equal((await store.lease(ownerBot, 'https://example.com', browserTarget)).status, 'ready')
    assert.deepEqual(await store.lease(otherBot, 'https://example.com', browserTarget), { status: 'needs_login', origin: 'https://example.com' })

    // Saving the same site and account again replaces the secret and expires its saved sessions.
    await pool.query(`INSERT INTO browser_sessions(credential_id,wrapped_dek,nonce,ciphertext,expires_at) SELECT credential_id,wrapped_dek,nonce,ciphertext,now()+interval '1 hour' FROM credential_secrets`)
    const before = (await pool.query('SELECT nonce FROM credential_secrets WHERE credential_id=$1', [saved.id])).rows[0].nonce
    const again = await store.saveDirect(owner, { origin: 'https://example.com', username: 'fixture-user', password: replacement })
    assert.equal(again.id, saved.id)
    assert.notEqual((await pool.query('SELECT nonce FROM credential_secrets WHERE credential_id=$1', [saved.id])).rows[0].nonce, before)
    const sessionExpiry = async () => (await pool.query('SELECT expires_at::text FROM browser_sessions WHERE credential_id=$1 AND expires_at<=now()', [saved.id])).rows[0]?.expires_at
    const expiredAt = await sessionExpiry()
    assert.ok(expiredAt)

    // A new password for an existing login, by id: the owner only, never a revoked login.
    await assert.rejects(store.replacePassword(other, saved.id, replacement), (error: unknown) => error instanceof CredentialError && error.status === 404)
    await assert.rejects(store.replacePassword(owner, randomUUID(), replacement), CredentialError)
    const replaced = await store.replacePassword(owner, saved.id, password)
    assert.deepEqual({ id: replaced.id, origin: replaced.origin }, { id: saved.id, origin: 'https://example.com' })
    await store.remove(owner, 'https://example.com', 'fixture-user')
    assert.equal(await sessionExpiry(), expiredAt)
    await assert.rejects(store.replacePassword(owner, saved.id, password), CredentialError)

    // Saving it again after removal restores the same login.
    const restored = await store.saveDirect(owner, { origin: 'https://example.com', username: 'fixture-user', password })
    assert.equal(restored.id, saved.id)
    assert.equal((await store.list(owner)).length, 1)

    const audits = (await pool.query(`SELECT action, "workspaceId"::text AS workspace, "targetId" AS target FROM workspace_audit_events ORDER BY "createdAt"`)).rows
    assert.deepEqual(audits.map(row => row.action), ['credential.created', 'credential.replaced', 'credential.replaced', 'credential.revoked', 'credential.replaced'])
    assert(audits.every(row => row.workspace === owner.workspaceId && row.target === saved.id))
    assert(!JSON.stringify(audits).includes(password) && !JSON.stringify(audits).includes(replacement))

    // Both real writers queue behind the same native lock. Revocation was
    // queued first, while replacement has already read the still-active id.
    const blocker = await pool.connect()
    const blockerPid = (await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
    const waitForQueuedWriters = async (pid: number, count: number) => {
      const deadline = Date.now() + 5000
      for (;;) {
        const waiting = (await admin.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])).rows[0].n
        if (waiting >= count) return
        assert(Date.now() < deadline, 'credential writers did not reach the native lock barrier')
        await new Promise(resolve => setTimeout(resolve, 10))
      }
    }
    const origin = 'https://example.com'
    const snapshot = (await pool.query('SELECT nonce,ciphertext FROM credential_secrets WHERE credential_id=$1', [saved.id])).rows[0]
    await pool.query(`UPDATE browser_sessions SET expires_at=now()+interval '1 hour' WHERE credential_id=$1`, [saved.id])
    const openLease = await store.lease(ownerBot, origin, browserTarget)
    assert.equal(openLease.status, 'ready')
    const generatedBefore = generated
    let revocation: ReturnType<CredentialStore['remove']> | undefined
    let lateReplacement: Promise<{ value?: unknown; error?: unknown }> | undefined
    try {
      await blocker.query('BEGIN')
      await blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`credentials:${owner.userId}:${origin}`])
      revocation = store.remove(owner, origin, 'fixture-user')
      await waitForQueuedWriters(blockerPid, 1)
      lateReplacement = store.replacePassword(owner, saved.id, replacement).then(value => ({ value }), error => ({ error }))
      await waitForQueuedWriters(blockerPid, 2)
    } finally {
      await blocker.query('ROLLBACK')
      blocker.release()
    }
    assert.deepEqual(await revocation, { status: 'revoked' })
    const rejected = await lateReplacement
    assert(rejected?.error instanceof CredentialError && rejected.error.status === 404, 'a late password replacement must not reactivate a revoked login')
    assert.equal(generated, generatedBefore, 'rejected replacement must not call KMS')
    assert.deepEqual((await pool.query('SELECT nonce,ciphertext FROM credential_secrets WHERE credential_id=$1', [saved.id])).rows[0], snapshot)
    assert.equal((await store.list(owner)).length, 0)
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM browser_sessions WHERE expires_at>now()')).rows[0].n, 0)
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM credential_fill_leases WHERE consumed_at IS NULL')).rows[0].n, 0)
    assert.deepEqual((await pool.query('SELECT action FROM workspace_audit_events ORDER BY "createdAt",id')).rows.map(row => row.action), [...audits.map(row => row.action), 'credential.revoked'])

    // An explicit add can still restore a saved login; an old id cannot
    // instead write a different record re-created under the same site/account.
    const addedAgain = await store.saveDirect(owner, { origin, username: 'fixture-user', password })
    assert.equal(addedAgain.id, saved.id)
    const replacementId = randomUUID()
    const identityBlocker = await pool.connect()
    const identityPid = (await identityBlocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
    const generatedBeforeIdentityChange = generated
    let staleIdWrite: Promise<{ value?: unknown; error?: unknown }> | undefined
    try {
      await identityBlocker.query('BEGIN')
      await identityBlocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`credentials:${owner.userId}:${origin}`])
      staleIdWrite = store.replacePassword(owner, saved.id, replacement).then(value => ({ value }), error => ({ error }))
      await waitForQueuedWriters(identityPid, 1)
      await identityBlocker.query('DELETE FROM credentials WHERE id=$1', [saved.id])
      await identityBlocker.query('INSERT INTO credentials(id,user_id,origin,username) VALUES($1,$2,$3,$4)', [replacementId, owner.userId, origin, 'fixture-user'])
      await identityBlocker.query('COMMIT')
    } finally {
      await identityBlocker.query('ROLLBACK')
      identityBlocker.release()
    }
    const changedIdentity = await staleIdWrite
    assert(changedIdentity?.error instanceof CredentialError && changedIdentity.error.status === 404, 'an old id must not update a same-name replacement record')
    assert.equal(generated, generatedBeforeIdentityChange)
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM credential_secrets WHERE credential_id=$1', [replacementId])).rows[0].n, 0)
  } finally {
    await pool.end()
    await admin.query(`DROP SCHEMA ${schema} CASCADE`)
    await admin.end()
  }
})

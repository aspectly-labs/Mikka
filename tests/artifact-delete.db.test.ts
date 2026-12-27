// DELETE /api/artifacts/<id> (资料库, R-51) against a real PostgreSQL:
// the owner deletes their own artifact with its versions, share links and stored
// files; someone else's, one outside a workspace token's workspace, and one
// already deleted are all 404 and nothing changes.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mock, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { dbUrl, seedAgent, seedBot, seedRun, seedUser, seedWorkspace } from './support/workspace-admin-db'
import { enterprisePrincipal } from '../lib/enterprise/principal'

type Caller = { id: string; [key: symbol]: string }
let caller: Caller | null = null
let selectedWorkspace: string | undefined
mock.module('@/lib/server-runtime/headers', { namedExports: { headers: async () => new Headers(), cookies: async () => ({ get: (key: string) => key === 'mikka-workspace' && selectedWorkspace ? { value: selectedWorkspace } : undefined }) } })
const removed: string[] = []
let failRemoval = false
let holdRemoval: ((signal: AbortSignal) => Promise<void>) | undefined
mock.module('@/lib/api-auth', { namedExports: {
  auth: { api: { getSession: async () => caller ? {
    user: { ...caller, name: 'Artifact fixture', email: `${caller.id}@example.invalid`, image: null, [enterprisePrincipal]: { kind: 'session', sessionId: 'artifact-delete-fixture' } },
    session: { id: 'artifact-delete-fixture' },
  } : null } },
} })
mock.module(new URL('../lib/artifacts/storage.ts', import.meta.url).href, { namedExports: {
  deleteArtifactObject: async (key: string, signal: AbortSignal) => {
    if (failRemoval) throw new Error('storage down')
    await holdRemoval?.(signal)
    removed.push(key)
  },
} })

mock.module('@/lib/intl/i18n-server', { namedExports: { getLocale: async () => 'en', getTranslations: async () => Object.assign((code: string) => code, { has: () => true }) } })

test('only the owner deletes an artifact; anything else is 404', { skip: !dbUrl }, async t => {
  const { Pool } = await import('pg')
  const pool = new Pool({ connectionString: dbUrl, max: 2 })
  const { DELETE } = await import('../app/api/artifacts/[artifactId]/route')
  const { tokenWorkspace } = await import('../lib/tokens/principal')
  const { pool: appPool } = await import('../lib/db')
  const { workspacePool } = await import('../lib/workspace-db')
  const users: string[] = []
  t.after(async () => {
    await pool.query('DELETE FROM artifacts WHERE "userId" = ANY($1)', [users])
    await pool.query('DELETE FROM account_storage_retirements WHERE "userId" = ANY($1)', [users])
    await pool.query('DELETE FROM agent_runs WHERE "userId" = ANY($1)', [users])
    await pool.query('DELETE FROM agents WHERE "userId" = ANY($1)', [users])
    await Promise.all([pool.end(), appPool.end(), workspacePool.end()])
  })

  const person = async () => {
    const id = await seedUser(pool, 'artifact-delete')
    users.push(id)
    return id
  }
  /** An artifact a Bot's thread in this workspace handed over: one inline version, one in storage, one share link. */
  const artifact = async (userId: string, workspaceId: string) => {
    const run = await seedRun(pool, { userId, agentId: await seedAgent(pool, userId), botId: await seedBot(pool, workspaceId, userId) })
    const id = randomUUID()
    await pool.query('INSERT INTO artifacts (id,"userId",kind,title,"runId","latestVersion") VALUES ($1,$2,$3,$4,$5,2)', [id, userId, 'markdown', 'Notes', run])
    await pool.query(`INSERT INTO artifact_versions (id,"artifactId",version,"storageKey","inlineContent",sha256,size,"authorName") VALUES
      ($1,$3,1,$4,'# v1','a',4,'Bot'), ($2,$3,2,$5,NULL,'b',4,'Bot')`, [randomUUID(), randomUUID(), id, `${userId}/${id}/v1.md`, `${userId}/${id}/v2.md`])
    await pool.query('INSERT INTO artifact_shares (id,"artifactId","createdBy","tokenHash") VALUES ($1,$2,$3,$4)', [randomUUID(), id, userId, randomUUID()])
    return id
  }
  const send = (artifactId: string, origin = 'http://localhost') => DELETE(
    new Request(`http://localhost/api/artifacts/${artifactId}`, { method: 'DELETE', headers: { origin } }),
    { params: Promise.resolve({ artifactId }) },
  )
  const rows = async (id: string) => (await pool.query(`SELECT (SELECT count(*)::int FROM artifacts WHERE id=$1) AS artifacts,
    (SELECT count(*)::int FROM artifact_versions WHERE "artifactId"=$1) AS versions, (SELECT count(*)::int FROM artifact_shares WHERE "artifactId"=$1) AS shares`, [id])).rows[0]

  const owner = await person()
  const home = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }])
  const other = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }])
  selectedWorkspace = home.id

  await t.test('the owner deletes it with its versions, share links and stored file; again is 404', async () => {
    const id = await artifact(owner, home.id)
    assert.equal((await send(id)).status, 401)
    caller = { id: owner }
    assert.equal((await send(id, 'https://foreign.test')).status, 403)
    assert.equal((await send(id, 'mikka://')).status, 403)
    assert.deepEqual(await rows(id), { artifacts: 1, versions: 2, shares: 1 })
    const response = await send(id)
    assert.equal(response.status, 204)
    assert.deepEqual(await rows(id), { artifacts: 0, versions: 0, shares: 0 })
    assert.deepEqual(removed, [`${owner}/${id}/v2.md`], 'only the version kept in storage has a file to remove')
    const { rows: left } = await pool.query('SELECT 1 FROM account_storage_retirements WHERE "userId"=$1', [owner])
    assert.equal(left.length, 0, 'a removed file is no longer recorded')
    assert.equal((await send(id)).status, 404, 'deleting it again is 404')
  })

  await t.test('a transient object-store failure leaves artifact cleanup due for reconciliation', async () => {
    const { reconcileDue } = await import('../lib/reconcile-due')
    const { sweepArtifactRetirements } = await import('../lib/artifacts/retirement')
    const id = await artifact(owner, home.id)
    caller = { id: owner }
    const due = () => reconcileDue(pool, { factoryLifecycle: false })
    assert.equal((await due()).artifactRetirements, false)
    failRemoval = true
    try { assert.equal((await send(id)).status, 204) } finally { failRemoval = false }
    assert.equal((await rows(id)).artifacts, 0)
    const { rows: left } = await pool.query('SELECT "storageKey" FROM account_storage_retirements WHERE "userId"=$1', [owner])
    assert.deepEqual(left.map(row => row.storageKey), [`${owner}/${id}/v2.md`])
    const pending = await due()
    assert.equal(pending.deletions, false)
    assert.equal(pending.artifactRetirements, true, 'the existing reconcile can retry the retained removal')
    const removals = removed.length
    assert.deepEqual(await sweepArtifactRetirements(), { scanned: 1, removed: 1 })
    assert.deepEqual(removed.slice(removals), [`${owner}/${id}/v2.md`])
    assert.equal((await due()).artifactRetirements, false)
    assert.deepEqual(await sweepArtifactRetirements(), { scanned: 0, removed: 0 })
  })

  await t.test('untyped historical and avatar intents are ineligible for artifact cleanup', async () => {
    const { reconcileDue } = await import('../lib/reconcile-due')
    const { sweepArtifactRetirements } = await import('../lib/artifacts/retirement')
    const avatar = `avatars/${owner}/${randomUUID()}.png`
    const historical = `${owner}/${randomUUID()}/v1.md`
    await pool.query('INSERT INTO account_storage_retirements("userId","storageKey") VALUES($1,$2),($1,$3)', [owner, avatar, historical])
    const before = removed.length
    assert.equal((await reconcileDue(pool, { factoryLifecycle: false })).artifactRetirements, false)
    assert.deepEqual(await sweepArtifactRetirements(), { scanned: 0, removed: 0 })
    assert.equal(removed.length, before)
    const { rows } = await pool.query('SELECT "storageKey" FROM account_storage_retirements WHERE "userId"=$1 ORDER BY "storageKey"', [owner])
    assert.deepEqual(rows.map(row => row.storageKey), [avatar, historical].sort())
  })

  await t.test('a failed reconcile backs off without delaying another due artifact', async () => {
    const { reconcileDue } = await import('../lib/reconcile-due')
    const { sweepArtifactRetirements } = await import('../lib/artifacts/retirement')
    const id = await artifact(owner, home.id), key = `${owner}/${id}/v2.md`
    caller = { id: owner }
    failRemoval = true
    try {
      assert.equal((await send(id)).status, 204)
      assert.deepEqual(await sweepArtifactRetirements(), { scanned: 1, removed: 0 })
    } finally { failRemoval = false }
    const { rows: [retained] } = await pool.query(`SELECT "artifactRetryAt" > clock_timestamp()+interval '59 minutes' AS backed_off
      FROM account_storage_retirements WHERE "userId"=$1 AND "storageKey"=$2`, [owner, key])
    assert.equal(retained?.backed_off, true)
    assert.equal((await reconcileDue(pool, { factoryLifecycle: false })).artifactRetirements, false)
    assert.deepEqual(await sweepArtifactRetirements(), { scanned: 0, removed: 0 })

    const another = await artifact(owner, home.id)
    failRemoval = true
    try { assert.equal((await send(another)).status, 204) } finally { failRemoval = false }
    assert.deepEqual(await sweepArtifactRetirements(), { scanned: 1, removed: 1 })
    assert.ok(removed.includes(`${owner}/${another}/v2.md`))
    assert.equal(removed.includes(key), false)
  })

  await t.test('an in-progress account deletion fence does not stall another account’s artifact', async () => {
    const { sweepArtifactRetirements } = await import('../lib/artifacts/retirement')
    const nextOwner = await person()
    const nextHome = await seedWorkspace(pool, nextOwner, [{ userId: nextOwner, role: 'admin' }])
    const busyId = await artifact(owner, home.id), nextId = await artifact(nextOwner, nextHome.id)
    const busyKey = `${owner}/${busyId}/v2.md`, nextKey = `${nextOwner}/${nextId}/v2.md`
    failRemoval = true
    try {
      caller = { id: owner }
      assert.equal((await send(busyId)).status, 204)
      caller = { id: nextOwner }
      selectedWorkspace = nextHome.id
      assert.equal((await send(nextId)).status, 204)
    } finally { failRemoval = false; selectedWorkspace = home.id }
    await pool.query(`UPDATE account_storage_retirements SET "artifactRetryAt"=now()-interval '1 minute'
      WHERE "userId"=$1 AND "storageKey"=$2`, [owner, busyKey])
    const erasing = await pool.connect()
    await erasing.query('BEGIN')
    await erasing.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`mikka-account-write:${owner}`])
    const before = removed.length, sweep = sweepArtifactRetirements()
    let outcome
    try { outcome = await Promise.race([sweep, delay(1000, 'waiting', { ref: false })]) }
    finally { await erasing.query('ROLLBACK'); erasing.release(); await sweep }
    assert.deepEqual(outcome, { scanned: 2, removed: 1 })
    assert.deepEqual(removed.slice(before), [nextKey])
    assert.deepEqual(await sweepArtifactRetirements(), { scanned: 1, removed: 1 })
    assert.deepEqual(removed.slice(before), [nextKey, busyKey])
  })

  await t.test('a held object request honors cancellation and a concurrent sweep skips its locked key', async () => {
    const { sweepArtifactRetirements } = await import('../lib/artifacts/retirement')
    const id = await artifact(owner, home.id), key = `${owner}/${id}/v2.md`
    caller = { id: owner }
    failRemoval = true
    try { assert.equal((await send(id)).status, 204) } finally { failRemoval = false }

    const entered = Promise.withResolvers<void>(), cancel = new AbortController()
    let attempts = 0
    holdRemoval = signal => {
      attempts++
      entered.resolve()
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    }
    const running = sweepArtifactRetirements(cancel.signal)
    try {
      assert.equal(await Promise.race([entered.promise, delay(1000, 'not-started', { ref: false })]), undefined)
      assert.deepEqual(await sweepArtifactRetirements(), { scanned: 1, removed: 0 })
      assert.equal(attempts, 1)
      cancel.abort()
      assert.deepEqual(await Promise.race([running, delay(1000, 'not-cancelled', { ref: false })]), { scanned: 1, removed: 0 })
    } finally { cancel.abort(); holdRemoval = undefined; await running }
    assert.equal(removed.includes(key), false)
  })

  await t.test("someone else's artifact is 404 and stays", async () => {
    const id = await artifact(owner, home.id)
    caller = { id: await person() }
    assert.equal((await send(id)).status, 404)
    assert.deepEqual(await rows(id), { artifacts: 1, versions: 2, shares: 1 })
  })

  await t.test("a token for another workspace is 404, even for the owner's own artifact", async () => {
    const id = await artifact(owner, home.id)
    caller = { id: owner, [tokenWorkspace]: other.id }
    assert.equal((await send(id)).status, 404)
    assert.deepEqual(await rows(id), { artifacts: 1, versions: 2, shares: 1 })
    caller = { id: owner, [tokenWorkspace]: home.id }
    assert.equal((await send(id)).status, 204, 'a token for its own workspace deletes it')
    assert.equal((await rows(id)).artifacts, 0)
  })

  await t.test('an unknown or malformed id is 404', async () => {
    caller = { id: owner }
    assert.equal((await send(randomUUID())).status, 404)
    assert.equal((await send('not-an-id')).status, 404)
  })
})

// 设置 › 密钥与环境 + BYO E2B key against a real PostgreSQL. Uses a random per-run WORKSPACE_SECRETS_KEY only.
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import test from 'node:test'
import { measured } from './helpers/read-metrics'
import { inRequest } from './support/thread-action-request'
import { dbUrl, seedAgent, seedPersonalWorkspace, seedUser, seedWorkspace } from './support/workspace-admin-db'

test('workspace secrets and E2B key', { skip: !dbUrl }, async t => {
  const previousKey = process.env.WORKSPACE_SECRETS_KEY
  const previousEdition = process.env.MIKKA_EDITION
  process.env.MIKKA_EDITION = 'community'
  process.env.WORKSPACE_SECRETS_KEY = randomBytes(32).toString('hex')
  const { Pool } = await import('pg')
  const pool = new Pool({ connectionString: dbUrl, max: 2 })
  const { WorkspaceError } = await import('../lib/workspace-access')
  const store = await import('../lib/secrets/store')
  const e2b = await import('../lib/secrets/e2b')
  const { pool: appPool } = await import('../lib/db')
  const { workspacePool } = await import('../lib/workspace-db')
  t.after(async () => {
    if (previousKey === undefined) delete process.env.WORKSPACE_SECRETS_KEY; else process.env.WORKSPACE_SECRETS_KEY = previousKey
    if (previousEdition === undefined) delete process.env.MIKKA_EDITION; else process.env.MIKKA_EDITION = previousEdition
    await Promise.all([pool.end(), appPool.end(), workspacePool.end()])
  })
  const rejects = (promise: Promise<unknown>, code: string) => assert.rejects(promise, (error: unknown) => error instanceof WorkspaceError && error.code === code)
  const admin = await seedUser(pool, 'admin'), member = await seedUser(pool, 'member')
  const ws = await seedWorkspace(pool, admin, [{ userId: admin, role: 'admin' }, { userId: member, role: 'member' }])
  const other = await seedWorkspace(pool, admin, [{ userId: admin, role: 'admin' }])
  const SECRET = 'sk_live_' + randomBytes(12).toString('hex')
  const secretCrypto = await import('../lib/secrets/crypto')
  /** Test-only read-back of the stored value (no endpoint returns it any more). */
  const stored = async (id: string) => { const { rows: [row] } = await pool.query('select * from workspace_secrets where id=$1', [id]); return secretCrypto.openSecret(row, secretCrypto.secretAad(row)) }
  const META_KEYS = ['delivery', 'id', 'kind', 'name', 'note', 'scopeRef', 'scopeType', 'updatedAt', 'updatedBy']
  const DIRECT = { mode: 'direct', exposeToAgent: true } as const
  const consumer = async (owner: string, workspaceId: string | null, options: { repository?: string; status?: string; legacyWorkspaceId?: string; legacy?: boolean } = {}) => {
    const deviceId = randomUUID(), runId = randomUUID(), agentId = await seedAgent(pool, owner)
    await pool.query('insert into devices (id,"ownerId",name,kind) values ($1,$2,$3,$4)', [deviceId, owner, 'secret-consumer', options.legacyWorkspaceId ? 'cloud' : 'local'])
    let repoId: string | null = null, tokenId: string | null = null
    if (options.repository) {
      repoId = randomUUID()
      await pool.query('insert into device_repos (id,"deviceId","userId","repoPath","remoteUrl") values ($1,$2,$3,$4,$5)', [repoId, deviceId, owner, `/tmp/${repoId}`, `https://github.com/${options.repository}.git`])
    }
    if (options.legacyWorkspaceId) {
      tokenId = randomUUID()
      await pool.query('insert into device_tokens (id,"userId","tokenHash","boundDeviceId","boundWorkspaceId") values ($1,$2,$3,$4,$5)', [tokenId, owner, randomUUID(), deviceId, options.legacyWorkspaceId])
    }
    await pool.query('insert into agent_runs (id,"userId","agentId","deviceId","deviceRepoId","deviceTokenId","agentDefinition",status,"leaseExpiresAt","workspaceId") values ($1,$2,$3,$4,$5,$6,$7,$8,now()+interval \'10 minutes\',$9)', [runId, owner, agentId, deviceId, repoId, tokenId, options.legacy || workspaceId === null ? null : { executionIdentity: { workspaceId } }, options.status ?? 'running', workspaceId])
    return runId
  }
  const stopped = async (id: string) => (await pool.query('select "stopRequestedAt" is not null as stopped,"leaseExpiresAt"<=now() as expired from agent_runs where id=$1', [id])).rows[0] as { stopped: boolean; expired: boolean }

  await t.test('E2B status and capability: everyone edits only their own key, regardless of the legacy flag, and membership still applies', async () => {
    const previous = process.env.MIKKA_BYO_E2B_KEY
    try {
      for (const enabled of ['0', '1']) {
        process.env.MIKKA_BYO_E2B_KEY = enabled
        for (const user of [admin, member]) assert.deepEqual(await e2b.getE2BKeyCapabilityForUser(user, ws.id), { canEdit: true, configured: false, byoEnabled: true, lastErrorCode: null, lastErrorAt: null })
        await rejects(e2b.getE2BKeyCapabilityForUser(member, other.id), 'workspaceAccessDenied')
      }
    } finally { if (previous === undefined) delete process.env.MIKKA_BYO_E2B_KEY; else process.env.MIKKA_BYO_E2B_KEY = previous }
  })

  await t.test('Cloud uses only its instance account and refuses legacy machines, cross-owner access and account changes', async t => {
    const { bindE2BResource, e2bCreateAccount, e2bResourceAccount } = await import('../lib/secrets/e2b-resource')
    const { environmentSnapshotScope } = await import('../lib/secrets/e2b-runtime')
    const operation = randomUUID(), sandbox = randomUUID(), snapshot = randomUUID()
    const previous = { ...process.env }
    t.after(() => { for (const name of ['MIKKA_EDITION', 'E2B_API_KEY', 'E2B_TEAM_ID']) {
      if (previous[name] === undefined) delete process.env[name]
      else process.env[name] = previous[name]
    } })
    const personalKey = 'e2b_' + randomBytes(24).toString('hex')
    process.env.MIKKA_EDITION = 'community'
    await e2b.setE2BKey(member, ws.id, { apiKey: personalKey }, { verify: async () => ({ ok: true }) })
    assert.equal((await e2bCreateAccount(member, randomUUID())).apiKey, personalKey)
    process.env.MIKKA_EDITION = 'cloud'
    delete process.env.E2B_API_KEY
    await assert.rejects(e2bCreateAccount(member, operation), /e2b_key_missing/)
    await rejects(e2b.setE2BKey(member, ws.id, { apiKey: personalKey }, { verify: async () => assert.fail('no provider verification') }), 'workspaceAccessDenied')
    assert.equal((await e2b.getE2BKeyCapabilityForUser(member, ws.id)).byoEnabled, false)
    process.env.E2B_API_KEY = 'synthetic-instance-key'
    process.env.E2B_TEAM_ID = 'synthetic-team'
    const created = await e2bCreateAccount(member, operation)
    assert.equal(created.apiKey, process.env.E2B_API_KEY)
    await bindE2BResource(member, 'sandbox', sandbox, created.scope)
    await bindE2BResource(member, 'snapshot', snapshot, created.scope)
    await assert.rejects(e2bResourceAccount(member, 'sandbox', randomUUID()), /e2b_unavailable/)
    await assert.rejects(e2bResourceAccount(admin, 'sandbox', sandbox), /e2b_unavailable/)
    // Deleting a workspace shuts a legacy personal-key machine down on the key that created it; nothing else uses that key on Cloud.
    const { e2bTeardownAccount } = await import('../lib/secrets/e2b-resource')
    const legacy = randomUUID()
    await bindE2BResource(member, 'sandbox', legacy, 'personal')
    await assert.rejects(e2bResourceAccount(member, 'sandbox', legacy), /e2b_unavailable/)
    const teardown = await e2bTeardownAccount(member, 'sandbox', legacy)
    assert.equal(teardown.apiKey, personalKey)
    assert.equal(teardown.scope, 'personal')
    assert.match(teardown.keyId, new RegExp(`^personal:${member}:v\\d+$`), 'the key is named, never quoted')
    await assert.rejects(e2bTeardownAccount(admin, 'sandbox', legacy), /e2b_unavailable/, 'never another owner\'s sandbox')
    assert.deepEqual(await e2bTeardownAccount(member, 'sandbox', sandbox), { apiKey: process.env.E2B_API_KEY, scope: created.scope, keyId: created.scope })
    process.env.E2B_API_KEY = 'synthetic-rotated-key'
    assert.equal((await e2bResourceAccount(member, 'sandbox', sandbox)).apiKey, process.env.E2B_API_KEY)
    process.env.E2B_TEAM_ID = 'another-team'
    await assert.rejects(e2bResourceAccount(member, 'snapshot', snapshot), /e2b_unavailable/)
    await assert.rejects(e2bCreateAccount(member, operation, environmentSnapshotScope()), /e2b_unavailable/)
    await rejects(e2b.removeE2BKey(member, ws.id), 'workspaceAccessDenied')
    process.env.MIKKA_EDITION = 'community'
    assert.equal((await e2bCreateAccount(member, randomUUID())).apiKey, personalKey)
    await e2b.removeE2BKey(member, ws.id)
  })

  await t.test('the resource migration distinguishes unallocated Bot placeholders from uncertain creates', async t => {
    const operation = randomUUID(), attempted = randomUUID()
    const { readFile } = await import('node:fs/promises')
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      for (const table of ['cloud_machines', 'thread_machines', 'sandbox_kill_retries', 'workspace_snapshots', 'e2b_resource_accounts'])
        await client.query(`CREATE TEMP TABLE ${table} AS SELECT * FROM ${table} WITH NO DATA`)
      await client.query(`INSERT INTO cloud_machines("ownerId","operationId",state,"runtimeReady")
        VALUES($1,$2,'sleeping',false),($1,$3,'error',false)`, [admin, operation, attempted])
      await client.query(await readFile(new URL('../drizzle/20261126034000_e2b_resource_accounts.sql', import.meta.url), 'utf8'))
      const { rows } = await client.query('SELECT id,scope FROM e2b_resource_accounts')
      assert.deepEqual(rows, [{ id: attempted, scope: 'personal' }])
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
    const previous = { MIKKA_EDITION: process.env.MIKKA_EDITION, E2B_API_KEY: process.env.E2B_API_KEY }
    t.after(() => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    })
    process.env.MIKKA_EDITION = 'cloud'
    process.env.E2B_API_KEY = 'synthetic-cloud-instance-key'
    const { bindE2BResource, e2bCreateAccount } = await import('../lib/secrets/e2b-resource')
    await bindE2BResource(admin, 'operation', attempted, 'personal')
    assert.equal((await e2bCreateAccount(admin, operation)).apiKey, 'synthetic-cloud-instance-key')
    await assert.rejects(e2bCreateAccount(admin, attempted), /e2b_unavailable/)
  })

  await t.test('the recordAudit hook writes name-only rows inside the write transaction', async () => {
    const { secretAuditHook } = await import('../lib/secrets/audit')
    const auditWs = await seedWorkspace(pool, admin, [{ userId: admin, role: 'admin' }])
    const hook = secretAuditHook({ id: admin, name: 'Admin' }, { ip: '198.51.100.7' })
    const saved = await store.createWorkspaceSecret(admin, auditWs.id, { name: 'VERCEL_TOKEN', kind: 'secret', value: SECRET }, hook)
    await store.replaceWorkspaceSecret(admin, auditWs.id, { id: saved.id, value: SECRET + 'x' }, hook)
    await store.deleteWorkspaceSecret(admin, auditWs.id, { id: saved.id }, hook)
    const { rows } = await pool.query('select action, category, "targetLabel", metadata from workspace_audit_events where "workspaceId"=$1 order by "createdAt", id', [auditWs.id])
    assert.deepEqual(rows.map(row => [row.action, row.category, row.targetLabel]), [['secret.created', 'secret', 'VERCEL_TOKEN'], ['secret.replaced', 'secret', 'VERCEL_TOKEN'], ['secret.deleted', 'secret', 'VERCEL_TOKEN']])
    assert.ok(!JSON.stringify(rows).includes(SECRET), 'the value never reaches the audit log')
  })

  await t.test('Settings lists metadata with one fresh role read for the selected workspace', async () => {
    const { listSecrets } = await import('../app/actions/workspace-secrets')
    const { actAs } = await import('../lib/acting-user')
    const { tokenWorkspace } = await import('../lib/tokens/principal')
    const home = await seedPersonalWorkspace(pool, member)
    const team = await seedWorkspace(pool, admin, [{ userId: admin, role: 'admin' }, { userId: member, role: 'member' }])
    const saved = await store.createWorkspaceSecret(admin, team.id, { name: 'TEAM_KEY', kind: 'secret', value: SECRET })
    const list = (workspaceId?: string, pinned?: string) => inRequest(new Request('https://mikka.test/api/desktop/rpc'),
      () => actAs({ id: member, [tokenWorkspace]: pinned }, () => listSecrets(workspaceId)))

    let roleReads = 0
    const { value } = await measured(() => list(team.id), sql => {
      if (sql.includes('mikka_workspace_members') && /\brole\b/i.test(sql)) roleReads++
    })
    assert.ok(!value.error)
    assert.equal(value.role, 'member')
    assert.deepEqual(value.secrets.map(row => row.id), [saved.id])
    assert.deepEqual(Object.keys(value.secrets[0]).sort(), META_KEYS)
    assert.equal(roleReads, 1)
    assert.deepEqual(await list(), { role: 'admin', secrets: [] })
    assert.deepEqual(await list(team.id, home), { error: 'workspaceAccessDenied' })
    assert.deepEqual(await list(other.id), { error: 'workspaceAccessDenied' })
    await pool.query(`UPDATE mikka_workspace_members SET status='suspended' WHERE "workspaceId"=$1 AND "userId"=$2`, [team.id, member])
    assert.deepEqual(await list(team.id), { error: 'workspaceAccessDenied' })
  })

  await t.test('secret value is never returned; DB holds ciphertext only', async () => {
    const created = await store.createWorkspaceSecret(admin, ws.id, { name: 'STRIPE_KEY', kind: 'secret', value: SECRET })
    assert.deepEqual(Object.keys(created).filter(k => k !== 'warning').sort(), META_KEYS, 'metadata only')
    const replaced = await store.replaceWorkspaceSecret(admin, ws.id, { id: created.id, value: SECRET + 'x' })
    const listed = await store.listWorkspaceSecrets(admin, ws.id)
    assert.ok(!JSON.stringify([created, replaced, listed]).includes(SECRET))
    for (const row of listed) assert.deepEqual(Object.keys(row).sort(), row.kind === 'secret' ? META_KEYS : META_KEYS.filter(key => key !== 'delivery'), 'list: only metadata, including secret delivery policy')
    const { rows } = await pool.query('select * from workspace_secrets where id=$1', [created.id])
    assert.ok(!JSON.stringify(rows).includes(SECRET), 'no plaintext in the row')
    assert.equal(rows[0].keyVersion, 1)
    assert.ok(rows[0].ciphertext.length > 0 && rows[0].iv.length > 0)
  })

  await t.test('env values are write-only too (design update); kind is fixed; scopes and names are unique per scope', async () => {
    const env = await store.createWorkspaceSecret(admin, ws.id, { name: 'NODE_ENV', kind: 'env', value: 'production' })
    assert.ok(!('value' in env))
    assert.ok(!JSON.stringify(await store.replaceWorkspaceSecret(admin, ws.id, { id: env.id, value: 'test' })).includes('"test"'))
    assert.ok(!JSON.stringify(await store.listWorkspaceSecrets(admin, ws.id)).includes('"test"'))
    assert.equal(await stored(env.id), 'test')
    await assert.rejects(store.replaceWorkspaceSecret(admin, ws.id, { id: env.id, value: 'x', kind: 'secret' }))
    await rejects(store.createWorkspaceSecret(admin, ws.id, { name: 'NODE_ENV', kind: 'secret', value: 'v' }), 'secretNameTaken')
    const repo = await store.createWorkspaceSecret(admin, ws.id, { name: 'NODE_ENV', kind: 'env', value: 'repo', scope: { type: 'repository', repository: 'alexj11324/mikka' } })
    assert.deepEqual([repo.scopeType, repo.scopeRef], ['repository', 'alexj11324/mikka'])
  })

  await t.test('third-party delivery defaults to protected; per-secret direct approval belongs to the server and follows existing permissions', async () => {
    const row = await store.createWorkspaceSecret(admin, ws.id, { name: 'DELIVERY_TOKEN', kind: 'secret', value: SECRET })
    assert.deepEqual(row.delivery, { mode: 'protected' })
    assert.deepEqual((await pool.query('select delivery from workspace_secrets where id=$1', [row.id])).rows[0].delivery, { mode: 'protected' })
    await assert.rejects(store.replaceWorkspaceSecret(admin, ws.id, { id: row.id, delivery: { mode: 'direct' } }))
    await assert.rejects(store.replaceWorkspaceSecret(admin, ws.id, { id: row.id, delivery: { ...DIRECT, approvedBy: member } }))
    await rejects(store.replaceWorkspaceSecret(member, ws.id, { id: row.id, delivery: DIRECT }), 'secretNotFound')
    const now = new Date('2026-11-08T12:00:00.000Z')
    const events: import('../lib/secrets/store').SecretAuditEvent[] = []
    const direct = await store.replaceWorkspaceSecret(admin, ws.id, { id: row.id, delivery: DIRECT }, async (_tx, event) => { events.push(event) }, now)
    assert.deepEqual(direct.delivery, { ...DIRECT, approvedBy: admin, approvedAt: now.toISOString() })
    assert.equal(await stored(row.id), SECRET, 'delivery-only changes do not need the plaintext to be re-entered')
    assert.deepEqual(events[0].metadata, { role: 'admin', delivery: 'direct', previousDelivery: 'protected' })
    assert.ok(!JSON.stringify(events).includes(SECRET))
    const rotated = await store.replaceWorkspaceSecret(admin, ws.id, { id: row.id, value: SECRET + 'rotated' })
    assert.deepEqual(rotated.delivery, direct.delivery)
    const back = await store.replaceWorkspaceSecret(admin, ws.id, { id: row.id, delivery: { mode: 'protected' } })
    assert.deepEqual(back.delivery, { mode: 'protected' })
    await assert.rejects(pool.query('update workspace_secrets set delivery=$2 where id=$1', [row.id, { mode: 'direct', exposeToAgent: true }]), (error: unknown) => (error as { code?: string }).code === '23514')
    const ordinary = await store.createWorkspaceSecret(admin, ws.id, { name: 'DELIVERY_REGION', kind: 'env', value: 'eu-west' })
    assert.equal(ordinary.delivery, undefined)
    await rejects(store.replaceWorkspaceSecret(admin, ws.id, { id: ordinary.id, delivery: DIRECT }), 'validationGeneric')
    await store.deleteWorkspaceSecret(admin, ws.id, { id: row.id })
    await store.deleteWorkspaceSecret(admin, ws.id, { id: ordinary.id })
  })

  await t.test('bulk imports cannot approve direct delivery or reset existing protected/direct policy on value rotation', async () => {
    const row = await store.createWorkspaceSecret(admin, ws.id, { name: 'IMPORT_DIRECT', kind: 'secret', value: SECRET, delivery: DIRECT })
    await assert.rejects(store.importWorkspaceSecrets(admin, ws.id, { text: 'IMPORT_DIRECT=rotated-secret', masked: true, scope: { type: 'workspace' }, onConflict: 'replace', delivery: DIRECT }))
    await store.importWorkspaceSecrets(admin, ws.id, { text: 'IMPORT_DIRECT=rotated-secret\nIMPORT_PROTECTED=protected-secret', masked: true, scope: { type: 'workspace' }, onConflict: 'replace' })
    const rows = await store.listWorkspaceSecrets(admin, ws.id)
    assert.deepEqual(rows.find(entry => entry.id === row.id)?.delivery, row.delivery)
    const protectedRow = rows.find(entry => entry.name === 'IMPORT_PROTECTED')!
    assert.deepEqual(protectedRow.delivery, { mode: 'protected' })
    await store.deleteWorkspaceSecret(admin, ws.id, { id: row.id })
    await store.deleteWorkspaceSecret(admin, ws.id, { id: protectedRow.id })
  })

  await t.test('secret changes stop only admitted consumers in the persisted workspace and honor personal/repository overrides', async () => {
    const w = await seedWorkspace(pool, admin, [{ userId: admin, role: 'admin' }, { userId: member, role: 'member' }])
    const personal = await import('../lib/secrets/user-store')
    const root = await store.createWorkspaceSecret(admin, w.id, { name: 'STOP_SCOPE', kind: 'secret', value: SECRET, delivery: DIRECT })
    const repo = await store.createWorkspaceSecret(admin, w.id, { name: 'STOP_SCOPE', kind: 'secret', value: SECRET, scope: { type: 'repository', repository: 'acme/override' } })
    const own = await personal.createUserSecret(member, { name: 'STOP_SCOPE', kind: 'secret', value: SECRET }, {})
    const plain = await consumer(admin, w.id), unrelatedRepo = await consumer(admin, w.id, { repository: 'acme/other' })
    const repositoryShadow = await consumer(admin, w.id, { repository: 'acme/override' })
    const personalShadow = await consumer(member, w.id), foreign = await consumer(admin, other.id)
    const queued = await consumer(admin, w.id, { status: 'queued' })
    const personalRun = await consumer(admin, await seedPersonalWorkspace(pool, admin))
    const legacy = await consumer(admin, w.id, { legacyWorkspaceId: w.id, legacy: true })
    const tokenOnly = await consumer(admin, null, { legacyWorkspaceId: w.id, legacy: true })
    assert.equal((await pool.query('select "workspaceId" from agent_runs where id=$1', [tokenOnly])).rows[0].workspaceId, null, 'a token cannot assign an unattributed run')
    await store.replaceWorkspaceSecret(admin, w.id, { id: root.id, note: 'metadata only' })
    assert.equal((await stopped(plain)).stopped, false, 'note-only changes do not revoke credentials')
    await assert.rejects(store.replaceWorkspaceSecret(admin, w.id, { id: root.id, delivery: { mode: 'protected' } }, async () => { throw new Error('audit rollback') }), /audit rollback/)
    assert.equal((await stopped(plain)).stopped, false, 'a failed secret write cannot stop a run')
    await store.replaceWorkspaceSecret(admin, w.id, { id: root.id, value: SECRET + '-rotated' })
    for (const id of [plain, unrelatedRepo, legacy]) assert.deepEqual(await stopped(id), { stopped: true, expired: true })
    for (const id of [repositoryShadow, personalShadow, foreign, queued, personalRun, tokenOnly]) assert.equal((await stopped(id)).stopped, false)
    await store.deleteWorkspaceSecret(admin, w.id, { id: repo.id })
    assert.deepEqual(await stopped(repositoryShadow), { stopped: true, expired: true }, 'deleting a repository override revokes its current consumers')
    assert.equal((await stopped(personalShadow)).stopped, false)
    await store.importWorkspaceSecrets(admin, w.id, { text: 'NEW_SCOPED_SECRET=import-canary', masked: true, scope: { type: 'workspace' }, onConflict: 'skip' })
    assert.equal((await stopped(personalShadow)).stopped, true, 'new imports invalidate the admitted effective secret set')
    assert.equal((await stopped(queued)).stopped, false, 'queued claims will read the new policy under their final fence')
    await personal.deleteUserSecret(member, { id: own.id })
  })

  await t.test('moving a secret revokes the union of the old and new repository scopes; unchanged policy does not', async () => {
    const w = await seedWorkspace(pool, admin, [{ userId: admin, role: 'admin' }])
    const row = await store.createWorkspaceSecret(admin, w.id, { name: 'MOVE_SECRET', kind: 'secret', value: SECRET, scope: { type: 'repository', repository: 'acme/old' } })
    const oldRepo = await consumer(admin, w.id, { repository: 'acme/old' }), newRepo = await consumer(admin, w.id, { repository: 'acme/new' })
    const unrelated = await consumer(admin, w.id, { repository: 'acme/other' })
    await store.replaceWorkspaceSecret(admin, w.id, { id: row.id, delivery: { mode: 'protected' } })
    assert.equal((await stopped(oldRepo)).stopped, false)
    await store.replaceWorkspaceSecret(admin, w.id, { id: row.id, value: SECRET, scope: { type: 'repository', repository: 'acme/new' } })
    assert.deepEqual(await stopped(oldRepo), { stopped: true, expired: true })
    assert.deepEqual(await stopped(newRepo), { stopped: true, expired: true })
    assert.equal((await stopped(unrelated)).stopped, false)
  })

  await t.test('members only (outsiders denied) and workspace scoped', async () => {
    const outsider = await seedUser(pool, 'outsider')
    await rejects(store.listWorkspaceSecrets(outsider, ws.id), 'workspaceAccessDenied')
    await rejects(store.createWorkspaceSecret(outsider, ws.id, { name: 'X', kind: 'env', value: 'v', scope: { type: 'repository', repository: 'o/r' } }), 'workspaceAccessDenied')
    await rejects(e2b.getE2BKeyStatus(outsider, ws.id), 'workspaceAccessDenied')
    const [mine] = await store.listWorkspaceSecrets(admin, ws.id)
    await rejects(store.replaceWorkspaceSecret(admin, other.id, { id: mine.id, value: 'v' }), 'secretNotFound')
    await rejects(store.deleteWorkspaceSecret(admin, other.id, { id: mine.id }), 'secretNotFound')
  })

  await t.test('audit hook runs inside the write transaction with the name as label; a throwing hook rolls back', async () => {
    const events: Array<{ action: string; label: string; inTx: boolean }> = []
    const hook: import('../lib/secrets/store').SecretAuditHook = async (tx, event) => {
      const { rows } = await tx.execute<{ n: number }>(`select count(*)::int n from workspace_secrets where "workspaceId"='${event.workspaceId}' and name='${event.target.label}'` as never)
      events.push({ action: event.action, label: event.target.label, inTx: (rows as unknown as Array<{ n: number }>).length > 0 })
    }
    const created = await store.createWorkspaceSecret(admin, ws.id, { name: 'AUDITED', kind: 'secret', value: SECRET }, hook)
    await store.replaceWorkspaceSecret(admin, ws.id, { id: created.id, value: SECRET + 'y' }, hook)
    await store.deleteWorkspaceSecret(admin, ws.id, { id: created.id }, hook)
    assert.deepEqual(events.map(e => [e.action, e.label]), [['secret.created', 'AUDITED'], ['secret.replaced', 'AUDITED'], ['secret.deleted', 'AUDITED']])
    assert.ok(!JSON.stringify(events).includes(SECRET))
    const boom: import('../lib/secrets/store').SecretAuditHook = async () => { throw new Error('audit failed') }
    await assert.rejects(store.createWorkspaceSecret(admin, ws.id, { name: 'ROLLED_BACK', kind: 'env', value: 'v' }, boom), /audit failed/)
    const { rows } = await pool.query(`select 1 from workspace_secrets where name='ROLLED_BACK'`)
    assert.equal(rows.length, 0, 'write rolled back with the audit')
    const env = await store.createWorkspaceSecret(admin, ws.id, { name: 'KEEP', kind: 'env', value: 'v1' })
    await assert.rejects(store.replaceWorkspaceSecret(admin, ws.id, { id: env.id, value: 'v2' }, boom))
    assert.equal(await stored(env.id), 'v1')
  })

  await t.test('missing WORKSPACE_SECRETS_KEY fails closed', async () => {
    const key = process.env.WORKSPACE_SECRETS_KEY
    delete process.env.WORKSPACE_SECRETS_KEY
    try {
      await rejects(store.createWorkspaceSecret(admin, ws.id, { name: 'NOPE', kind: 'secret', value: 'v' }), 'secretsUnavailable')
      assert.ok(Array.isArray(await store.listWorkspaceSecrets(admin, ws.id)), 'list is metadata only: works without the key')
      let called = false
      await rejects(e2b.setE2BKey(admin, ws.id, { apiKey: 'e2b_nokeyconfigured' }, { verify: async () => { called = true; return { ok: true } } }), 'secretsUnavailable')
      assert.equal(called, false, 'E2B is not called when we cannot store the key')
    } finally { process.env.WORKSPACE_SECRETS_KEY = key }
    const { rows } = await pool.query(`select 1 from workspace_secrets where name='NOPE'`)
    assert.equal(rows.length, 0)
  })

  await t.test('E2B key: verified before save, write-only, audited as secret.* with label "E2B API Key"', async () => {
    const KEY = 'e2b_' + randomBytes(16).toString('hex')
    await rejects(e2b.setE2BKey(admin, ws.id, { apiKey: KEY }, { verify: async () => ({ ok: false, code: 'invalid' }) }), 'e2bKeyInvalid')
    await rejects(e2b.setE2BKey(admin, ws.id, { apiKey: KEY }, { verify: async () => ({ ok: false, code: 'unavailable' }) }), 'e2bKeyUnverifiable')
    await rejects(e2b.setE2BKey(admin, ws.id, { apiKey: KEY }, { verify: async () => ({ ok: false, code: 'rate_limited' }) }), 'e2bKeyRateLimited') // E2B answered 429
    assert.equal((await e2b.getE2BKeyStatus(admin, ws.id)).configured, false, 'nothing saved on failure')
    const events: string[] = []
    const status = await e2b.setE2BKey(admin, ws.id, { apiKey: KEY }, { verify: async () => ({ ok: true }), audit: async (_tx, e) => { events.push(`${e.action}:${e.target.type}:${e.target.label}`) } })
    assert.deepEqual(Object.keys(status).sort(), ['byoEnabled', 'configured', 'lastErrorAt', 'lastErrorCode'], 'no last4 / verifiedAt / updatedAt')
    assert.equal(status.configured, true)
    assert.ok((await pool.query('select last4, "verifiedAt" from user_e2b_keys where "userId"=$1', [admin])).rows[0].verifiedAt, 'still stored')
    assert.ok(!JSON.stringify(status).includes(KEY))
    const { rows } = await pool.query('select * from user_e2b_keys where "userId"=$1', [admin])
    assert.ok(!JSON.stringify(rows).includes(KEY), 'ciphertext only')
    await e2b.setE2BKey(admin, ws.id, { apiKey: KEY + 'z' }, { verify: async () => ({ ok: true }), audit: async (_tx, e) => { events.push(`${e.action}:${e.target.type}:${e.target.label}`) } })
    await e2b.setE2BKey(admin, ws.id, { apiKey: KEY }, { verify: async () => ({ ok: true }) }) // no hook
    assert.deepEqual((await e2b.removeE2BKey(admin, ws.id, async (_tx, e) => { events.push(`${e.action}:${e.target.type}:${e.target.label}`) })), { removed: true })
    assert.deepEqual(events, ['secret.created:e2b_key:E2B API Key', 'secret.replaced:e2b_key:E2B API Key', 'secret.deleted:e2b_key:E2B API Key'] /* the third set used no hook */)
    assert.deepEqual(await e2b.removeE2BKey(admin, ws.id), { removed: false })
  })

  await t.test('saving a value shorter than 8 chars returns shortValueNotMasked', async () => {
    const short = await store.createWorkspaceSecret(admin, other.id, { name: 'SHORT_ONE', kind: 'secret', value: 'abc1234' })
    assert.equal(short.warning, 'shortValueNotMasked')
    assert.equal((await store.replaceWorkspaceSecret(admin, other.id, { id: short.id, value: '12345678' })).warning, null)
    assert.equal((await store.replaceWorkspaceSecret(admin, other.id, { id: short.id, value: 'x' })).warning, 'shortValueNotMasked')
    assert.equal((await store.createWorkspaceSecret(admin, other.id, { name: 'LONG_ENV', kind: 'env', value: 'long-enough' })).warning, null)
    await store.deleteWorkspaceSecret(admin, other.id, { id: short.id })
  })

  await t.test('an E2B key is its owner\'s alone: a teammate neither reads nor removes it, and removing one leaves the other', async () => {
    const A = 'e2b_' + randomBytes(16).toString('hex'), M = 'e2b_' + randomBytes(16).toString('hex')
    const on = { WORKSPACE_SECRETS_KEY: process.env.WORKSPACE_SECRETS_KEY, E2B_API_KEY: 'platform', MIKKA_BYO_E2B_KEY: '1' }
    await e2b.setE2BKey(admin, ws.id, { apiKey: A }, { verify: async () => ({ ok: true }) })
    await assert.rejects(e2b.getUserE2BApiKey(member, on), (error: unknown) => error instanceof e2b.E2BKeyError && error.code === 'e2b_key_missing', 'an admin\'s key is not the workspace\'s')
    await e2b.setE2BKey(member, ws.id, { apiKey: M }, { verify: async () => ({ ok: true }) })
    assert.deepEqual([await e2b.getUserE2BApiKey(admin, on), await e2b.getUserE2BApiKey(member, on)], [A, M])
    assert.deepEqual(await e2b.removeE2BKey(member, ws.id), { removed: true })
    assert.equal(await e2b.getUserE2BApiKey(admin, on), A, 'removing one person\'s key leaves the other\'s')
    assert.deepEqual(await e2b.removeE2BKey(admin, ws.id), { removed: true })
    await assert.rejects(e2b.getUserE2BApiKey(admin, on), (error: unknown) => error instanceof e2b.E2BKeyError && error.code === 'e2b_key_missing')
    await assert.rejects(e2b.getUserE2BApiKey(admin, { ...on, MIKKA_BYO_E2B_KEY: '0' }), /e2b_key_missing/)
  })

  await t.test('a key saved for a workspace before keys were personal: its creator adopts it on first use, nobody else gets it', async () => {
    const team = await seedWorkspace(pool, admin, [{ userId: admin, role: 'admin' }, { userId: member, role: 'member' }])
    const K = 'e2b_' + randomBytes(16).toString('hex'), on = { MIKKA_BYO_E2B_KEY: '1', WORKSPACE_SECRETS_KEY: process.env.WORKSPACE_SECRETS_KEY }
    const sealed = secretCrypto.sealSecret(K, secretCrypto.e2bKeyAad(team.id))
    await pool.query(`insert into workspace_e2b_keys ("workspaceId",ciphertext,iv,"keyVersion",last4,"createdBy","updatedBy") values ($1,$2,$3,$4,$5,$6,$6)`, [team.id, sealed.ciphertext, sealed.iv, sealed.keyVersion, K.slice(-4), member])
    await assert.rejects(e2b.getUserE2BApiKey(admin, on), /e2b_key_missing/, 'not another member\'s, even the admin\'s')
    assert.equal((await e2b.getE2BKeyStatus(member, team.id)).configured, true)
    assert.equal(await e2b.getUserE2BApiKey(member, on), K)
    assert.equal((await pool.query('select count(*)::int as n from workspace_e2b_keys where "workspaceId"=$1', [team.id])).rows[0].n, 0, 'the workspace row is gone')
    assert.ok(!JSON.stringify((await pool.query('select * from user_e2b_keys where "userId"=$1', [member])).rows).includes(K), 're-sealed, ciphertext only')
    await e2b.removeE2BKey(member, team.id)
  })

  await t.test('BYO E2B getter never falls back to a platform key', async () => {
    const solo = await seedUser(pool, 'solo'), mine = await seedWorkspace(pool, solo, [{ userId: solo, role: 'admin' }])
    const PLATFORM = 'platform_' + randomBytes(8).toString('hex'), KEY = 'e2b_' + randomBytes(16).toString('hex')
    const base = { WORKSPACE_SECRETS_KEY: process.env.WORKSPACE_SECRETS_KEY, E2B_API_KEY: PLATFORM }
    await assert.rejects(e2b.getUserE2BApiKey(solo, base), /e2b_key_missing/)
    await assert.rejects(e2b.getUserE2BApiKey(solo, { ...base, MIKKA_BYO_E2B_KEY: '0' }), /e2b_key_missing/)
    await assert.rejects(e2b.getUserE2BApiKey(solo, { MIKKA_BYO_E2B_KEY: '' }), /e2b_key_missing/)
    const on = { ...base, MIKKA_BYO_E2B_KEY: '1' }
    await assert.rejects(e2b.getUserE2BApiKey(solo, on), (error: unknown) => error instanceof e2b.E2BKeyError && error.code === 'e2b_key_missing')
    await e2b.setE2BKey(solo, mine.id, { apiKey: KEY }, { verify: async () => ({ ok: true }) })
    assert.equal(await e2b.getUserE2BApiKey(solo, on), KEY)
    assert.equal(await e2b.getUserE2BApiKey(solo, base), KEY, 'stored BYO key is used regardless of legacy flag')
    await assert.rejects(e2b.getUserE2BApiKey(solo, { MIKKA_BYO_E2B_KEY: '1' }), (error: unknown) => error instanceof e2b.E2BKeyError && error.code === 'e2b_unavailable')
    await e2b.recordE2BKeyError(solo, 'invalid')
    assert.equal((await e2b.getE2BKeyStatus(solo, mine.id)).lastErrorCode, 'invalid')
  })

  await t.test('4e2 runtime: sandbox env + output masking require encryption configuration and stay workspace-scoped', async () => {
    const runtime = await import('../lib/secrets/runtime')
    const { maskDeep } = await import('../lib/secrets/mask')
    const third = await seedWorkspace(pool, admin, [{ userId: admin, role: 'admin' }])
    const TOKEN = 'ghp_' + randomBytes(12).toString('hex')
    const keyEnv = { WORKSPACE_SECRETS_KEY: process.env.WORKSPACE_SECRETS_KEY }
    const on = { ...keyEnv, MIKKA_BYO_E2B_KEY: '1' }, off = {}
    await store.createWorkspaceSecret(admin, third.id, { name: 'DEPLOY_TOKEN', kind: 'secret', value: TOKEN, delivery: DIRECT })
    await store.createWorkspaceSecret(admin, third.id, { name: 'SHORT', kind: 'secret', value: 'abc1234', delivery: DIRECT })
    await store.createWorkspaceSecret(admin, third.id, { name: 'REGION', kind: 'env', value: 'us-east-1-long' })
    await store.createWorkspaceSecret(admin, third.id, { name: 'REPO_ONLY', kind: 'secret', value: 'repo-scoped-value', scope: { type: 'repository', repository: 'acme/app' } })
    assert.deepEqual((await runtime.taskSecretInjection(third.id, null, off)).env, {}, 'no encryption key: nothing injected')
    assert.deepEqual((await runtime.taskSecretInjection(third.id, null, on)).env, { DEPLOY_TOKEN: TOKEN, SHORT: 'abc1234', REGION: 'us-east-1-long' }, 'workspace-scoped values are injected; repo-scoped ones only for their repo')
    const chunk = { type: 'text-delta', delta: `push ${TOKEN} b64=${Buffer.from(TOKEN).toString('base64')} short=abc1234 region=us-east-1-long`, nested: [{ url: `https://x/?t=${encodeURIComponent(TOKEN)}` }] }
    const offMask = await runtime.workspaceSecretMasker(third.id, off)
    // No encryption key: saved values are not masked (the base64 form stays), but a GitHub-token-shaped
    // value is still masked as a credential pattern.
    assert.deepEqual(maskDeep(chunk, offMask), { ...chunk, delta: `push [secret:github-token] b64=${Buffer.from(TOKEN).toString('base64')} short=abc1234 region=us-east-1-long`, nested: [{ url: `https://x/?t=[secret:github-token]` }] }, 'no encryption key: credential patterns only')
    const masked = maskDeep(chunk, await runtime.workspaceSecretMasker(third.id, on))
    const text = JSON.stringify(masked)
    assert.ok(!text.includes(TOKEN) && !text.includes(Buffer.from(TOKEN).toString('base64')))
    assert.match(masked.delta, /push \[secret:DEPLOY_TOKEN\] b64=\[secret:DEPLOY_TOKEN\] short=abc1234 region=us-east-1-long/)
    assert.equal(masked.nested[0].url, 'https://x/?t=[secret:DEPLOY_TOKEN]')
    const otherMask = await runtime.workspaceSecretMasker(other.id, on)
    // Another workspace never knows this one's values: no [secret:DEPLOY_TOKEN] label, only the credential pattern.
    assert.equal(otherMask(TOKEN), '[secret:github-token]', 'another workspace does not mask this one\'s values')
    assert.equal(otherMask(Buffer.from(TOKEN).toString('base64')), Buffer.from(TOKEN).toString('base64'), 'another workspace does not mask this one\'s values')
    assert.equal((await runtime.workspaceSecretMasker(null, on))('x'), 'x')
    await assert.rejects(runtime.taskSecretInjection(third.id, null, { WORKSPACE_SECRETS_KEY: 'invalid' }), (error: unknown) => error instanceof e2b.E2BKeyError && error.code === 'e2b_unavailable')
  })

  await t.test('4e3 task env: workspace + matching repo only, repo overrides, lowercase; masker covers repo secrets', async () => {
    const runtime = await import('../lib/secrets/runtime')
    const w = await seedWorkspace(pool, admin, [{ userId: admin, role: 'admin' }])
    const on = { WORKSPACE_SECRETS_KEY: process.env.WORKSPACE_SECRETS_KEY, MIKKA_BYO_E2B_KEY: '1' }, off = {}
    const REPO_TOKEN = 'repo_' + randomBytes(12).toString('hex'), OTHER_TOKEN = 'other_' + randomBytes(12).toString('hex')
    await store.createWorkspaceSecret(admin, w.id, { name: 'API_TOKEN', kind: 'secret', value: 'workspace-api-token', delivery: DIRECT })
    await store.createWorkspaceSecret(admin, w.id, { name: 'REGION', kind: 'env', value: 'ws-region' })
    await store.createWorkspaceSecret(admin, w.id, { name: 'API_TOKEN', kind: 'secret', value: REPO_TOKEN, scope: { type: 'repository', repository: 'Acme/App' }, delivery: DIRECT })
    await store.createWorkspaceSecret(admin, w.id, { name: 'REPO_ENV', kind: 'env', value: 'repo-env', scope: { type: 'repository', repository: 'acme/app' } })
    await store.createWorkspaceSecret(admin, w.id, { name: 'OTHER', kind: 'secret', value: OTHER_TOKEN, scope: { type: 'repository', repository: 'acme/other' } })
    assert.deepEqual((await runtime.taskSecretInjection(w.id, 'acme/app', off)).env, {}, 'no encryption key: nothing')
    assert.deepEqual((await runtime.taskSecretInjection(w.id, null, on)).env, { API_TOKEN: 'workspace-api-token', REGION: 'ws-region' }, 'no repo: workspace only')
    assert.deepEqual((await runtime.taskSecretInjection(w.id, 'ACME/App', on)).env, { API_TOKEN: REPO_TOKEN, REGION: 'ws-region', REPO_ENV: 'repo-env' }, 'repo overrides workspace; case-insensitive; no other repo')
    assert.deepEqual((await runtime.taskSecretInjection(w.id, 'acme/unknown', on)).env, { API_TOKEN: 'workspace-api-token', REGION: 'ws-region' })
    assert.deepEqual((await runtime.taskSecretInjection(w.id, 'acme/app', on)).secretNames.sort(), ['API_TOKEN'], 'only kind=secret names go to the daemon for masking; env vars are not listed')
    assert.deepEqual(await runtime.taskSecretInjection(w.id, 'acme/app', off), { env: {}, secretNames: [], protectedSecrets: [], unavailable: [] })
    assert.equal(runtime.remoteRepositoryRef('https://github.com/Acme/App.git'), 'acme/app')
    assert.equal(runtime.remoteRepositoryRef('git@github.com:Acme/App.git'), 'acme/app')
    assert.equal(runtime.remoteRepositoryRef('ssh://git@github.com/acme/app'), 'acme/app')
    assert.equal(runtime.remoteRepositoryRef('https://x-access-token@github.com/acme/app/'), 'acme/app')
    assert.equal(runtime.remoteRepositoryRef('https://github.com.evil.dev/acme/app.git'), null, 'lookalike host never matches')
    assert.equal(runtime.remoteRepositoryRef('https://gitlab.com/acme/app.git'), null)
    assert.equal(runtime.remoteRepositoryRef('https://github.com/acme/../app'), null)
    assert.equal(runtime.remoteRepositoryRef(null), null)
    const mask = await runtime.workspaceSecretMasker(w.id, on)
    assert.equal(mask(`${REPO_TOKEN} ${OTHER_TOKEN} repo-env`), '[secret:API_TOKEN] [secret:OTHER] repo-env', 'repo-scoped secrets masked; env not')
  })

  await t.test('protected workspace/repository secrets never enter task env; missing policy is reported without plaintext fallback', async () => {
    const runtime = await import('../lib/secrets/runtime')
    const w = await seedWorkspace(pool, admin, [{ userId: admin, role: 'admin' }])
    const http = { origin: 'https://api.example.com', header: 'authorization', prefix: 'Bearer ', rules: [{ method: 'GET', path: '/v1/items', match: 'exact' }] }
    const canary = 'protected-canary-' + randomBytes(16).toString('hex')
    await store.createWorkspaceSecret(admin, w.id, { name: 'LEGACY_TOKEN', kind: 'secret', value: canary })
    await store.createWorkspaceSecret(admin, w.id, { name: 'SCOPED_TOKEN', kind: 'secret', value: 'lower-scope-direct', delivery: DIRECT })
    const protectedRow = await store.createWorkspaceSecret(admin, w.id, { name: 'SCOPED_TOKEN', kind: 'secret', value: canary, scope: { type: 'repository', repository: 'acme/protected' }, delivery: { mode: 'protected', http } })
    await store.createWorkspaceSecret(admin, w.id, { name: 'REGION', kind: 'env', value: 'eu' })
    const injection = await runtime.taskSecretInjection(w.id, 'acme/protected')
    assert.deepEqual(injection.env, { REGION: 'eu' })
    assert.deepEqual(injection.secretNames, [])
    assert.deepEqual(injection.unavailable, ['LEGACY_TOKEN'])
    assert.deepEqual(injection.protectedSecrets.map(secret => ({ id: secret.id, name: secret.name, delivery: secret.delivery })), [{ id: protectedRow.id, name: 'SCOPED_TOKEN', delivery: { mode: 'protected', http } }])
    assert.ok(!JSON.stringify({ env: injection.env, secretNames: injection.secretNames, unavailable: injection.unavailable }).includes(canary))
    const sealed = secretCrypto.sealSecret(canary, secretCrypto.secretAad({ workspaceId: w.id, name: 'LEGACY_DEFAULT', kind: 'secret', scopeType: 'workspace', scopeRef: '' }))
    await pool.query('insert into workspace_secrets (id,"workspaceId",name,kind,"scopeType","scopeRef",ciphertext,iv,"keyVersion","createdBy","updatedBy") values ($1,$2,$3,\'secret\',\'workspace\',\'\',$4,$5,$6,$7,$7)', [randomUUID(), w.id, 'LEGACY_DEFAULT', sealed.ciphertext, sealed.iv, sealed.keyVersion, admin])
    assert.deepEqual((await pool.query('select delivery from workspace_secrets where "workspaceId"=$1 and name=$2', [w.id, 'LEGACY_DEFAULT'])).rows[0].delivery, { mode: 'protected' }, 'legacy writers omitting the column cannot opt into direct delivery')
  })

  await t.test('selected Environment refs preserve protected delivery and personal precedence without inheriting unselected repository secrets', async () => {
    const runtime = await import('../lib/secrets/runtime')
    const personal = await import('../lib/secrets/user-store')
    const { db } = await import('../lib/db')
    const owner = await seedUser(pool, 'environment-delivery')
    const w = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }])
    const repository = 'acme/environment'
    const http = { origin: 'https://api.example.com', header: 'authorization', prefix: 'Bearer ', rules: [{ method: 'GET', path: '/v1/items', match: 'exact' }] }
    const protectedValue = 'environment-protected-' + randomBytes(16).toString('hex')
    const directValue = 'environment-direct-' + randomBytes(16).toString('hex')
    const selected = await store.createWorkspaceSecret(owner, w.id, { name: 'SELECTED_TOKEN', kind: 'secret', value: protectedValue, delivery: { mode: 'protected', http } })
    const unselected = await store.createWorkspaceSecret(owner, w.id, { name: 'SELECTED_TOKEN', kind: 'secret', value: 'unselected-repository-canary', scope: { type: 'repository', repository }, delivery: DIRECT })
    const direct = await store.createWorkspaceSecret(owner, w.id, { name: 'DIRECT_TOKEN', kind: 'secret', value: directValue, delivery: DIRECT })
    const unavailable = await store.createWorkspaceSecret(owner, w.id, { name: 'UNCONFIGURED_TOKEN', kind: 'secret', value: 'unavailable-canary' })
    const overridden = await store.createWorkspaceSecret(owner, w.id, { name: 'OWNER_TOKEN', kind: 'secret', value: 'workspace-shadowed-canary', delivery: DIRECT })
    const overriddenDirect = await store.createWorkspaceSecret(owner, w.id, { name: 'OWNER_DIRECT', kind: 'secret', value: 'workspace-protected-canary', delivery: { mode: 'protected', http } })
    const own = await personal.createUserSecret(owner, { name: 'OWNER_TOKEN', kind: 'secret', value: 'personal-protected-canary', delivery: { mode: 'protected', http }, overrideWorkspace: true }, { workspaceId: w.id })
    const ownDirect = await personal.createUserSecret(owner, { name: 'OWNER_DIRECT', kind: 'secret', value: 'personal-direct-canary', delivery: DIRECT, overrideWorkspace: true }, { workspaceId: w.id })
    const ownOnly = await personal.createUserSecret(owner, { name: 'USER_ONLY', kind: 'env', value: 'personal-configuration' }, {})
    const configuration = { variables: { REGION: 'test', SELECTED_TOKEN: 'ordinary-config-must-not-unprotect-a-secret' }, secretIds: [selected.id, direct.id, unavailable.id, overridden.id, overriddenDirect.id] }
    const injection = await runtime.environmentSecretInjection(w.id, repository, configuration, process.env, owner)
    assert.deepEqual(injection.env, { REGION: 'test', DIRECT_TOKEN: directValue, OWNER_DIRECT: 'personal-direct-canary', USER_ONLY: 'personal-configuration' })
    assert.deepEqual(injection.secretNames.toSorted(), ['DIRECT_TOKEN', 'OWNER_DIRECT'])
    assert.deepEqual(injection.protectedSecrets.map(secret => secret.id).toSorted(), [selected.id, own.id].toSorted())
    assert.deepEqual(injection.unavailable, ['UNCONFIGURED_TOKEN'])
    assert.equal(injection.protectedSecrets.find(secret => secret.id === selected.id)?.value, protectedValue)
    assert.equal(injection.protectedSecrets.find(secret => secret.id === own.id)?.value, 'personal-protected-canary')
    assert.ok(!JSON.stringify({ env: injection.env, secretNames: injection.secretNames, unavailable: injection.unavailable }).includes(protectedValue))
    assert.ok(!JSON.stringify(injection).includes('unselected-repository-canary'))
    assert.ok(!JSON.stringify(injection).includes('workspace-shadowed-canary'))
    const metadata = await runtime.taskSecretMetadata(w.id, repository, owner, db, undefined, configuration.secretIds)
    assert.deepEqual(metadata.map(secret => secret.id).toSorted(), [selected.id, direct.id, unavailable.id, own.id, ownDirect.id, ownOnly.id].toSorted())
    assert.ok(!metadata.some(secret => secret.id === unselected.id))
    assert.equal(await runtime.environmentSecretSnapshot(w.id, repository, configuration, owner), injection.snapshot)
    assert.match(injection.snapshot ?? '', /^[a-f0-9]{64}$/)
  })

  await t.test('Environment snapshots track selected security facts and reject missing refs even under a personal override', async () => {
    const runtime = await import('../lib/secrets/runtime')
    const personal = await import('../lib/secrets/user-store')
    const { CodedError } = await import('@mikka/protocol/coded-error')
    const owner = await seedUser(pool, 'environment-snapshot')
    const w = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }])
    const repository = 'acme/environment'
    const selected = await store.createWorkspaceSecret(owner, w.id, { name: 'SNAPSHOT_TOKEN', kind: 'secret', value: 'selected-snapshot-canary' })
    const unselected = await store.createWorkspaceSecret(owner, w.id, { name: 'SNAPSHOT_TOKEN', kind: 'secret', value: 'unselected-snapshot-canary', scope: { type: 'repository', repository } })
    const configuration = { variables: { REGION: 'first' }, secretIds: [selected.id] }
    const snapshot = () => runtime.environmentSecretSnapshot(w.id, repository, configuration, owner)
    const before = await snapshot()
    assert.equal(before, (await runtime.environmentSecretInjection(w.id, repository, configuration, process.env, owner)).snapshot)
    await store.replaceWorkspaceSecret(owner, w.id, { id: selected.id, note: 'description only' })
    await store.replaceWorkspaceSecret(owner, w.id, { id: unselected.id, value: 'unselected-rotated-canary' })
    assert.equal(await snapshot(), before, 'notes and unselected repository values do not change the effective Environment')
    assert.notEqual(await runtime.environmentSecretSnapshot(w.id, repository, { ...configuration, variables: { REGION: 'second' } }, owner), before)
    assert.notEqual(await runtime.environmentSecretSnapshot(w.id, repository, { ...configuration, secretIds: [] }, owner), before)
    await store.replaceWorkspaceSecret(owner, w.id, { id: selected.id, value: 'selected-rotated-canary' })
    const rotated = await snapshot()
    assert.notEqual(rotated, before)
    await store.replaceWorkspaceSecret(owner, w.id, { id: selected.id, delivery: DIRECT })
    assert.notEqual(await snapshot(), rotated)
    await personal.createUserSecret(owner, { name: 'SNAPSHOT_TOKEN', kind: 'secret', value: 'personal-snapshot-canary', overrideWorkspace: true }, { workspaceId: w.id })
    const overridden = await snapshot()
    await store.replaceWorkspaceSecret(owner, w.id, { id: selected.id, value: 'unused-shadowed-rotation' })
    assert.equal(await snapshot(), overridden, 'personal precedence means an unused shared value does not revoke the effective grant')
    await store.deleteWorkspaceSecret(owner, w.id, { id: selected.id })
    await assert.rejects(snapshot, error => error instanceof CodedError && error.code === 'task_secret_unavailable', 'a selected missing ref cannot hide behind an owner secret')
    await assert.rejects(runtime.environmentSecretInjection(w.id, repository, configuration, process.env, owner), error => error instanceof e2b.E2BKeyError && error.code === 'e2b_unavailable')
  })

  await t.test('Environment selection rejects foreign, wrong-repository and missing refs; an empty selection never inherits the shared vault', async () => {
    const runtime = await import('../lib/secrets/runtime')
    const personal = await import('../lib/secrets/user-store')
    const owner = await seedUser(pool, 'environment-selection')
    const w = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }])
    const foreign = await seedWorkspace(pool, owner, [{ userId: owner, role: 'admin' }])
    const local = await store.createWorkspaceSecret(owner, w.id, { name: 'LOCAL_TOKEN', kind: 'secret', value: 'local-selection-canary', delivery: DIRECT })
    const other = await store.createWorkspaceSecret(owner, foreign.id, { name: 'FOREIGN_TOKEN', kind: 'secret', value: 'foreign-selection-canary', delivery: DIRECT })
    const wrongRepo = await store.createWorkspaceSecret(owner, w.id, { name: 'OTHER_REPOSITORY', kind: 'secret', value: 'wrong-repository-canary', scope: { type: 'repository', repository: 'acme/other' }, delivery: DIRECT })
    await personal.createUserSecret(owner, { name: 'PERSONAL_REGION', kind: 'env', value: 'personal-region' }, {})
    for (const id of [other.id, wrongRepo.id, randomUUID()]) {
      await assert.rejects(runtime.environmentSecretInjection(w.id, 'acme/environment', { variables: {}, secretIds: [id] }, process.env, owner), error => error instanceof e2b.E2BKeyError && error.code === 'e2b_unavailable')
    }
    await assert.rejects(runtime.environmentSecretInjection(w.id, 'acme/environment', { variables: {}, secretIds: [local.id] }, {}, owner), error => error instanceof e2b.E2BKeyError && error.code === 'e2b_unavailable')
    const empty = await runtime.environmentSecretInjection(w.id, 'acme/environment', { variables: { REGION: 'empty-selection' }, secretIds: [] }, process.env, owner)
    assert.deepEqual(empty.env, { REGION: 'empty-selection', PERSONAL_REGION: 'personal-region' })
    assert.deepEqual(empty.secretNames, [])
    assert.deepEqual(empty.protectedSecrets, [])
    assert.deepEqual(empty.unavailable, [])
    assert.ok(!JSON.stringify(empty).includes('local-selection-canary'))
  })

  await t.test('#436 defense in depth: a reserved name reaching injection is skipped and audited by name only', async () => {
    const events: { action: string; label: string; json: string }[] = []
    const audit = async (_tx: unknown, e: { action: string; target: { label: string } }) => { events.push({ action: e.action, label: e.target.label, json: JSON.stringify(e) }) }
    const value = 'reserved-value-' + randomUUID()
    const runtime = await import('../lib/secrets/runtime')
    const out = await runtime.reservedInjectionFilter(randomUUID(), [
      { id: randomUUID(), name: 'BASH_ENV', kind: 'env', value },
      { id: randomUUID(), name: 'npm_config_registry', kind: 'env', value },
      { id: randomUUID(), name: 'OK_NAME', kind: 'secret', value: 'fine' },
    ], { actorId: admin, audit })
    assert.deepEqual(out, { OK_NAME: 'fine' })
    assert.deepEqual(events.map(e => [e.action, e.label]), [['secret.injection_skipped', 'BASH_ENV'], ['secret.injection_skipped', 'npm_config_registry']])
    assert.ok(events.every(e => !e.json.includes(value)), 'the value is never in the audit entry')
  })

  await t.test('4e2 item 4: run-scoped masking resolves the persisted workspace; checkpoint patch/files masked', async () => {
    const runtime = await import('../lib/secrets/runtime')
    const { maskCheckpoint } = await import('../lib/secrets/checkpoint')
    const w = await seedWorkspace(pool, admin, [{ userId: admin, role: 'admin' }])
    const TOKEN = 'tok_' + randomBytes(12).toString('hex')
    await store.createWorkspaceSecret(admin, w.id, { name: 'API_TOKEN', kind: 'secret', value: TOKEN })
    await store.createWorkspaceSecret(admin, w.id, { name: 'PLAIN_ENV', kind: 'env', value: 'plain-env-value' })
    const on = { WORKSPACE_SECRETS_KEY: process.env.WORKSPACE_SECRETS_KEY, MIKKA_BYO_E2B_KEY: '1' }, off = {}
    const device = (await pool.query(`insert into devices (id,name,"ownerId",kind) values (gen_random_uuid(),'cloud',$1,'cloud') returning id`, [admin])).rows[0].id
    const local = (await pool.query(`insert into devices (id,name,"ownerId") values (gen_random_uuid(),'local',$1) returning id`, [admin])).rows[0].id
    const claimTokenId = (await pool.query(`insert into device_tokens (id,"userId","tokenHash","boundDeviceId","boundWorkspaceId","expiresAt") values (gen_random_uuid(),$1,$2,$3,$4,now()+interval '1 hour') returning id`, [admin, randomBytes(16).toString('hex'), device, w.id])).rows[0].id
    const agent = (await pool.query(`insert into agents (id,"userId",harness,name) values (gen_random_uuid(),$1,'codex','a') returning id`, [admin])).rows[0].id
    const run = (await pool.query(`insert into agent_runs (id,"agentId","userId","deviceId","deviceTokenId","workspaceId") values (gen_random_uuid(),$1,$2,$3,$4,$5) returning id`, [agent, admin, device, claimTokenId, w.id])).rows[0].id
    const personalWorkspaceId = await seedPersonalWorkspace(pool, admin)
    const localRun = (await pool.query(`insert into agent_runs (id,"agentId","userId","deviceId","workspaceId") values (gen_random_uuid(),$1,$2,$3,$4) returning id`, [agent, admin, local, personalWorkspaceId])).rows[0].id
    const unclaimedCloudRun = (await pool.query(`insert into agent_runs (id,"agentId","userId","deviceId") values (gen_random_uuid(),$1,$2,$3) returning id`, [agent, admin, device])).rows[0].id
    const tokenOnlyRun = (await pool.query(`insert into agent_runs (id,"agentId","userId","deviceId","deviceTokenId") values (gen_random_uuid(),$1,$2,$3,$4) returning id`, [agent, admin, device, claimTokenId])).rows[0].id
    await pool.query(`insert into device_tokens (id,"userId","tokenHash","boundDeviceId","boundWorkspaceId","expiresAt") values (gen_random_uuid(),$1,$2,$3,$4,now()+interval '1 hour')`, [admin, randomBytes(16).toString('hex'), device, other.id])
    assert.equal(await runtime.runWorkspaceId(run), w.id)
    assert.equal(await runtime.runWorkspaceId(unclaimedCloudRun), null, 'an unclaimed cloud run remains unattributed')
    assert.equal(await runtime.runWorkspaceId(tokenOnlyRun), null, 'even the original claim token cannot assign a persisted tenant')
    assert.equal(await runtime.runWorkspaceId(localRun), personalWorkspaceId, 'ordinary local runs retain their real Personal tenant')
    const out = { title: `report ${TOKEN}`, content: `b64 ${Buffer.from(TOKEN).toString('base64')} env plain-env-value` }
    assert.deepEqual(await runtime.maskForRun(run, out, off), out, 'no encryption key: identity masker')
    assert.deepEqual(await runtime.maskForRun(run, out, on), { title: 'report [secret:API_TOKEN]', content: 'b64 [secret:API_TOKEN] env plain-env-value' }, 'kind=env never masked')
    assert.deepEqual(await runtime.maskForRun(localRun, out, on), out, 'a Personal run never reads the Team secret set')
    assert.deepEqual(await runtime.maskForRun(tokenOnlyRun, out, on), out, 'a token-only run cannot select Team secrets')
    assert.equal(await runtime.maskFor({ workspaceId: w.id }, `x ${encodeURIComponent(TOKEN)}`, on), 'x [secret:API_TOKEN]')
    const patch = Buffer.from(`--- a/.env\n+++ b/.env\n@@ -1 +1 @@\n-A=1\n+API_TOKEN=${TOKEN}\n`)
    const mask = await runtime.workspaceSecretMasker(w.id, on)
    const cp = maskCheckpoint({ patch, files: [{ path: 'a', preview: TOKEN }] }, mask)
    assert.ok(!cp.patch.includes(TOKEN) && cp.patch.toString().includes('+API_TOKEN=[secret:API_TOKEN]'))
    assert.deepEqual(cp.files, [{ path: 'a', preview: '[secret:API_TOKEN]' }])
    const binary = Buffer.from([0xff, 0xfe, 0x00, ...Buffer.from(TOKEN)])
    assert.equal(maskCheckpoint({ patch: binary, files: [] }, mask).patch, binary, 'non-UTF-8 patch left as is (documented gap)')
    const offCp = { patch, files: [] }
    // No encryption key: saved values stay (credential patterns still apply; this patch has none).
    assert.deepEqual(maskCheckpoint(offCp, await runtime.workspaceSecretMasker(w.id, off)), offCp, 'no encryption key: saved values not masked')
  })

  await t.test('4e2 runtime: E2B errors map to codes and mark the card (flag on only)', async () => {
    const { withE2BErrors } = await import('../lib/secrets/e2b-runtime')
    const { AuthenticationError, NotFoundError } = await import('e2b')
    const on = { MIKKA_BYO_E2B_KEY: '1' }
    await e2b.setE2BKey(admin, other.id, { apiKey: 'e2b_' + randomBytes(16).toString('hex') }, { verify: async () => ({ ok: true }) })
    await assert.rejects(withE2BErrors(admin, false, async () => { throw new AuthenticationError('nope') }, {}), (error:unknown)=>error instanceof e2b.E2BKeyError && error.code==='e2b_key_invalid', 'platform fallback is gone')
    await assert.rejects(withE2BErrors(admin, true, async () => { throw new NotFoundError('template x not found') }, on), (error: unknown) => error instanceof e2b.E2BKeyError && error.code === 'e2b_template_unavailable')
    assert.equal((await e2b.getE2BKeyStatus(admin, other.id)).lastErrorCode, 'template_unavailable', 'marked on the owner\'s own key')
    await assert.rejects(withE2BErrors(admin, false, async () => { throw new AuthenticationError('nope') }, on), (error: unknown) => error instanceof e2b.E2BKeyError && error.code === 'e2b_key_invalid')
    assert.equal((await e2b.getE2BKeyStatus(admin, other.id)).lastErrorCode, 'invalid')
    await e2b.removeE2BKey(admin, other.id)
  })

  // ---- #436 QA round (cases from qa-pr436.db.test.ts) ----
  const crypto = await import('../lib/secrets/crypto')
  const withoutDbSamples = (lines: string[]) => lines.filter(line =>
    !line.includes('"msg":"db_sample"') && !line.includes('"msg":"db_transport_sample"'))
  const captureLogs = async <T>(work: () => Promise<T>) => {
    const lines: string[] = [], original = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug }
    for (const k of Object.keys(original) as (keyof typeof original)[]) console[k] = (...args: unknown[]) => { lines.push(args.map(a => a instanceof Error ? `${a.stack} ${JSON.stringify(a)} ${String((a as { cause?: unknown }).cause)}` : typeof a === 'string' ? a : JSON.stringify(a)).join(' ')) }
    try { return { result: await work().then(v => ({ ok: v }), (e: unknown) => ({ error: e })), lines } } finally { Object.assign(console, original) }
  }

  await t.test('crypto: same plaintext twice gives different iv and ciphertext; AAD binds workspace, scope, kind and name', () => {
    const aad = crypto.secretAad({ workspaceId: ws.id, kind: 'secret', scopeType: 'workspace', scopeRef: '', name: 'N' })
    const one = crypto.sealSecret(SECRET, aad), two = crypto.sealSecret(SECRET, aad)
    assert.notEqual(one.iv, two.iv); assert.notEqual(one.ciphertext, two.ciphertext)
    assert.equal(Buffer.from(one.iv, 'base64').length, 12)
    assert.equal(crypto.openSecret(one, aad), SECRET); assert.equal(crypto.openSecret(two, aad), SECRET)
    for (const moved of [{ workspaceId: other.id }, { name: 'M' }, { kind: 'env' as const }, { scopeType: 'repository' as const, scopeRef: 'o/r' }])
      assert.throws(() => crypto.openSecret(one, crypto.secretAad({ workspaceId: ws.id, kind: 'secret', scopeType: 'workspace', scopeRef: '', name: 'N', ...moved })), JSON.stringify(moved))
  })

  await t.test('moved ciphertext: list never decrypts (metadata only), so it still works and logs nothing; the moved row fails to open', async () => {
    const a = await seedWorkspace(pool, admin, [{ userId: admin, role: 'admin' }]), b = await seedWorkspace(pool, admin, [{ userId: admin, role: 'admin' }])
    const V = 'moved_' + randomBytes(12).toString('hex')
    const source = await store.createWorkspaceSecret(admin, a.id, { name: 'SRC', kind: 'env', value: V })
    const crossWs = await store.createWorkspaceSecret(admin, b.id, { name: 'SRC', kind: 'env', value: 'placeholder-1' })
    await pool.query('update workspace_secrets t set ciphertext=s.ciphertext, iv=s.iv from workspace_secrets s where s.id=$1 and t.id=$2', [source.id, crossWs.id])
    const { result, lines } = await captureLogs(() => store.listWorkspaceSecrets(admin, b.id))
    assert.ok('ok' in result && !JSON.stringify(result).includes(V))
    assert.ok(lines.every(line => !line.includes(V)))
    assert.deepEqual(withoutDbSamples(lines), [])
    await assert.rejects(stored(crossWs.id), 'AAD binds the row: moved ciphertext does not open')
    assert.equal(await stored(source.id), V)
  })

  await t.test('an E2B key moved to another person fails to decrypt: e2b_unavailable, never the raw crypto Error, one id-only log line', async () => {
    const thief = await seedUser(pool, 'thief'), a = await seedWorkspace(pool, admin, [{ userId: admin, role: 'admin' }])
    const K = 'e2b_' + randomBytes(16).toString('hex'), on = { MIKKA_BYO_E2B_KEY: '1', WORKSPACE_SECRETS_KEY: process.env.WORKSPACE_SECRETS_KEY }
    await e2b.setE2BKey(admin, a.id, { apiKey: K }, { verify: async () => ({ ok: true }) })
    assert.equal(await e2b.getUserE2BApiKey(admin, on), K)
    await pool.query(`insert into user_e2b_keys select $1,ciphertext,iv,"keyVersion",last4,"e2bTeamHint","verifiedAt","lastErrorCode","lastErrorAt","createdAt","updatedAt" from user_e2b_keys where "userId"=$2`, [thief, admin])
    const { result, lines } = await captureLogs(() => e2b.getUserE2BApiKey(thief, on))
    const error = (result as { error?: unknown }).error
    assert.ok(error instanceof e2b.E2BKeyError && error.code === 'e2b_unavailable', 'mapped, not the raw crypto Error')
    assert.deepEqual(withoutDbSamples(lines), [`[secrets] e2b_unavailable id=${thief}`])
    assert.ok(!JSON.stringify([error, String((error as Error).stack), lines]).includes(K))
    await e2b.removeE2BKey(admin, a.id)
  })

  await t.test('DB failures become a generic SecretsStoreError: params, ciphertext and iv never reach logs or the caller', async () => {
    const V = 'leak_' + randomBytes(12).toString('hex')
    const { db } = await import('../lib/db')
    const { sql } = await import('drizzle-orm')
    // Raw drizzle failure carries the bound params; the guard must drop them.
    const raw = await db.execute(sql`select ${V}::int`).then(() => null, (e: unknown) => e)
    assert.ok(String((raw as Error).message).includes(V), 'precondition: DrizzleQueryError leaks params')
    // Real store path: a temporary trigger fails the insert after the value has been sealed into params.
    await pool.query(`create or replace function pg_temp_boom() returns trigger language plpgsql as $$ begin if new.name = 'BOOM' then raise exception 'boom' using errcode = 'P0001'; end if; return new; end $$`)
    await pool.query('create trigger qa_boom before insert or update on workspace_secrets for each row execute function pg_temp_boom()')
    try {
      for (const work of [
        () => store.guardSecretsDb(() => db.execute(sql`select ${V}::int`)),
        () => store.createWorkspaceSecret(admin, other.id, { name: 'BOOM', kind: 'secret', value: V }),
      ]) {
        let caught: unknown
        const { lines } = await captureLogs(async () => { try { await work() } catch (error) { caught = error; console.error(error) } })
        assert.ok(caught instanceof Error && caught.name === 'SecretsStoreError', String(caught))
        assert.equal((caught as { cause?: unknown }).cause, undefined)
        const blob = [String((caught as Error).stack), JSON.stringify(caught), ...lines].join('\n')
        assert.ok(!blob.includes(V) && !/params:|insert into|select /i.test(blob), blob.slice(0, 300))
      }
    } finally {
      await pool.query('drop trigger if exists qa_boom on workspace_secrets'); await pool.query('drop function if exists pg_temp_boom()')
    }
  })

  await t.test('500 cap holds under 30 concurrent creates from 490 rows (advisory lock store.ts)', async () => {
    const w = await seedWorkspace(pool, admin, [{ userId: admin, role: 'admin' }])
    const filler = crypto.sealSecret('x', 'filler')
    await pool.query(`insert into workspace_secrets (id,"workspaceId",name,kind,"scopeType","scopeRef",ciphertext,iv,"keyVersion","createdBy","updatedBy") select gen_random_uuid(),$1,'N'||g,'env','workspace','',$2,$3,1,$4,$4 from generate_series(1,490) g`, [w.id, filler.ciphertext, filler.iv, admin])
    const results = await Promise.allSettled(Array.from({ length: 30 }, (_, i) => store.createWorkspaceSecret(admin, w.id, { name: 'C' + i, kind: 'secret', value: 'valuevalue' })))
    const { rows } = await pool.query('select count(*)::int n from workspace_secrets where "workspaceId"=$1', [w.id])
    assert.equal(rows[0].n, 500)
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 10)
    assert.deepEqual([...new Set(results.flatMap(r => r.status === 'rejected' ? [r.reason instanceof WorkspaceError ? r.reason.code : String(r.reason)] : []))], ['secretLimitReached'])
  })

  await t.test('repository scope: . and .. rejected; owner/repo stored and compared lowercase', async () => {
    const w = await seedWorkspace(pool, admin, [{ userId: admin, role: 'admin' }])
    for (const repository of ['../x', 'o/..', './.', 'o/.']) await assert.rejects(store.createWorkspaceSecret(admin, w.id, { name: 'R', kind: 'env', value: 'repo-value', scope: { type: 'repository', repository } }), repository)
    const saved = await store.createWorkspaceSecret(admin, w.id, { name: 'R', kind: 'env', value: 'repo-value', scope: { type: 'repository', repository: 'AlexJ/Mikka' } })
    assert.deepEqual([saved.scopeType, saved.scopeRef], ['repository', 'alexj/mikka'])
    await rejects(store.createWorkspaceSecret(admin, w.id, { name: 'R', kind: 'env', value: 'repo-value', scope: { type: 'repository', repository: 'alexj/MIKKA' } }), 'secretNameTaken')
    for (const ref of ['Alex/Mikka', 'o/..', '../x'])
      await assert.rejects(pool.query(`insert into workspace_secrets (id,"workspaceId",name,kind,"scopeType","scopeRef",ciphertext,iv,"keyVersion","createdBy","updatedBy") values (gen_random_uuid(),$1,'Q','env','repository',$2,'x','x',1,'u','u')`, [w.id, ref]), (error: { code?: string }) => error.code === '23514', ref)
  })

  await t.test('short-value warning counts code points', async () => {
    const w = await seedWorkspace(pool, admin, [{ userId: admin, role: 'admin' }])
    const warn = async (value: string) => (await store.createWorkspaceSecret(admin, w.id, { name: 'W' + randomBytes(4).toString('hex'), kind: 'secret', value })).warning
    assert.equal(await warn('🔑🔑🔑🔑'), 'shortValueNotMasked', '4 code points, 8 UTF-16 units')
    assert.equal(await warn('1234567'), 'shortValueNotMasked')
    assert.equal(await warn('12345678'), null)
    assert.equal(await warn('🔑🔑🔑🔑🔑🔑🔑🔑'), null)
    assert.equal(store.isShortSecretValue('密钥密钥密钥密'), true)
  })

  await t.test('permission matrix: member and admin x create/replace/delete x scope x kind', async () => {
    const w = await seedWorkspace(pool, admin, [{ userId: admin, role: 'admin' }, { userId: member, role: 'member' }])
    const scopes = [{ type: 'workspace' as const }, { type: 'repository' as const, repository: 'acme/app' }]
    const memberMay = (scope: { type: string }) => scope.type === 'repository'
    let n = 0
    for (const kind of ['secret', 'env'] as const) for (const scope of scopes) {
      const cell = `${kind}/${scope.type}`
      // create
      const memberCreate = store.createWorkspaceSecret(member, w.id, { name: `M${n}`, kind, value: 'membervalue', scope })
      if (memberMay(scope)) assert.equal((await memberCreate).scopeType, scope.type, cell)
      else await rejects(memberCreate, 'secretPermissionDenied')
      const byAdmin = await store.createWorkspaceSecret(admin, w.id, { name: `A${n}`, kind, value: 'adminvalue', scope })
      assert.equal(byAdmin.scopeType, scope.type, cell)
      // replace (the admin-created row: also proves "including entries someone else created")
      const memberReplace = store.replaceWorkspaceSecret(member, w.id, { id: byAdmin.id, value: 'membervalue2' })
      if (memberMay(scope)) await memberReplace; else await rejects(memberReplace, 'secretNotFound')
      await store.replaceWorkspaceSecret(admin, w.id, { id: byAdmin.id, value: 'adminvalue2' })
      // delete: admin only, every cell
      await rejects(store.deleteWorkspaceSecret(member, w.id, { id: byAdmin.id }), 'secretPermissionDenied')
      assert.deepEqual(await store.deleteWorkspaceSecret(admin, w.id, { id: byAdmin.id }), { id: byAdmin.id })
      n++
    }
    // Same name may exist once per scope (workspace + each repo).
    await store.createWorkspaceSecret(admin, w.id, { name: 'PER_SCOPE', kind: 'env', value: 'v-workspace' })
    await store.createWorkspaceSecret(member, w.id, { name: 'PER_SCOPE', kind: 'env', value: 'v-repo', scope: scopes[1] })
    await rejects(store.createWorkspaceSecret(member, w.id, { name: 'PER_SCOPE', kind: 'env', value: 'again', scope: scopes[1] }), 'secretNameTaken')
    // Read-side cells.
    assert.ok((await store.listWorkspaceSecrets(member, w.id)).length >= 2, 'members list')
    assert.ok((await store.listWorkspaceSecrets(member, w.id)).every(r => !('value' in r)), 'no values for anyone (design update)')
    const status = await e2b.getE2BKeyStatus(member, w.id)
    assert.ok(!('apiKey' in status), 'member E2B view is masked')
    // E2B keys are personal: a member sets and removes their own; an outsider reaches neither, nor the verify call.
    let verifyCalls = 0
    const outsider = await seedUser(pool, 'outsider')
    await rejects(e2b.setE2BKey(outsider, w.id, { apiKey: 'e2b_' + randomBytes(16).toString('hex') }, { verify: async () => { verifyCalls++; return { ok: true } } }), 'workspaceAccessDenied')
    await rejects(e2b.removeE2BKey(outsider, w.id), 'workspaceAccessDenied')
    assert.equal(verifyCalls, 0, 'an outsider never reaches the E2B verify call')
    assert.equal((await e2b.setE2BKey(member, w.id, { apiKey: 'e2b_' + randomBytes(16).toString('hex') }, { verify: async () => ({ ok: true }) })).configured, true)
    assert.deepEqual(await e2b.removeE2BKey(member, w.id), { removed: true })
  })

  await t.test('members cannot escalate by moving scope; admins can', async () => {
    const w = await seedWorkspace(pool, admin, [{ userId: admin, role: 'admin' }, { userId: member, role: 'member' }])
    const repo = { type: 'repository' as const, repository: 'acme/app' }
    const mine = await store.createWorkspaceSecret(member, w.id, { name: 'MINE', kind: 'secret', value: 'membervalue', scope: repo })
    await rejects(store.replaceWorkspaceSecret(member, w.id, { id: mine.id, value: 'escalated', scope: { type: 'workspace' } }), 'secretPermissionDenied')
    await assert.rejects(store.replaceWorkspaceSecret(member, w.id, { id: mine.id, value: 'escalated', environment: 'production' }), 'environment is no longer an input')
    const { rows: [still] } = await pool.query('select "scopeType","scopeRef","updatedBy" from workspace_secrets where id=$1', [mine.id])
    assert.deepEqual(still, { scopeType: 'repository', scopeRef: 'acme/app', updatedBy: member }, 'row untouched after denied moves')
    // Allowed lateral move inside the member area: another repo.
    const moved = await store.replaceWorkspaceSecret(member, w.id, { id: mine.id, value: 'membervalue', scope: { type: 'repository', repository: 'Acme/Other' } })
    assert.deepEqual([moved.scopeType, moved.scopeRef], ['repository', 'acme/other'])
    // Pulling an admin workspace entry down into member territory is also denied (old values are checked).
    const ws1 = await store.createWorkspaceSecret(admin, w.id, { name: 'WS', kind: 'env', value: 'wsvalue' })
    await rejects(store.replaceWorkspaceSecret(member, w.id, { id: ws1.id, value: 'mine-now', scope: repo }), 'secretNotFound')
    assert.equal(await stored(ws1.id), 'wsvalue')
    // Admin moves work and the value still decrypts at its new place (AAD resealed with the new scope).
    const promoted = await store.replaceWorkspaceSecret(admin, w.id, { id: ws1.id, value: 'wsvalue2', scope: repo })
    assert.deepEqual([promoted.scopeType, promoted.scopeRef, await stored(ws1.id)], ['repository', 'acme/app', 'wsvalue2'])
    // Member create straight into workspace scope denied, and nothing was written.
    for (const target of [{}, { scope: { type: 'workspace' } }])
      await rejects(store.createWorkspaceSecret(member, w.id, { name: 'SNEAK', kind: 'secret', value: 'membervalue', ...target }), 'secretPermissionDenied')
    assert.equal((await pool.query(`select 1 from workspace_secrets where name='SNEAK'`)).rows.length, 0)
    // Name collision on a move maps to secretNameTaken.
    const a = await store.createWorkspaceSecret(member, w.id, { name: 'DUP', kind: 'env', value: 'aaaaaaaa', scope: repo })
    await store.createWorkspaceSecret(member, w.id, { name: 'DUP', kind: 'env', value: 'bbbbbbbb', scope: { type: 'repository', repository: 'acme/third' } })
    await rejects(store.replaceWorkspaceSecret(member, w.id, { id: a.id, value: 'aaaaaaaa', scope: { type: 'repository', repository: 'acme/third' } }), 'secretNameTaken')
  })

  await t.test('#436 blocker: for a member, missing / other-workspace / not-permitted ids are indistinguishable; denied audited', async () => {
    const w = await seedWorkspace(pool, admin, [{ userId: admin, role: 'admin' }, { userId: member, role: 'member' }])
    const elsewhere = await store.createWorkspaceSecret(admin, other.id, { name: 'ELSEWHERE', kind: 'env', value: 'elsewhere-value' })
    const forbidden = await store.createWorkspaceSecret(admin, w.id, { name: 'FORBIDDEN', kind: 'secret', value: 'forbidden-value' })
    const events: string[] = []
    const hook: import('../lib/secrets/store').SecretAuditHook = async (_tx, e) => { events.push(`${e.action}:${e.metadata?.reason}`) }
    const codes: string[] = []
    for (const id of [globalThis.crypto.randomUUID(), elsewhere.id, forbidden.id]) {
      const error = await store.replaceWorkspaceSecret(member, w.id, { id, value: 'membervalue' }, hook).then(() => null, (e: unknown) => e)
      codes.push(error instanceof WorkspaceError ? error.code : String(error))
    }
    assert.deepEqual(codes, ['secretNotFound', 'secretNotFound', 'secretNotFound'], 'same code for all three')
    assert.deepEqual(events, ['secret.replace_denied:notFound', 'secret.replace_denied:notFound', 'secret.replace_denied:permission'], 'same path (one audit write each); internal reason kept')
    assert.equal(await stored(forbidden.id), 'forbidden-value')
    // Admins unaffected.
    await rejects(store.replaceWorkspaceSecret(admin, w.id, { id: globalThis.crypto.randomUUID(), value: 'x' }), 'secretNotFound')
    await store.replaceWorkspaceSecret(admin, w.id, { id: forbidden.id, value: 'admin-new-value' })
    assert.equal(await stored(forbidden.id), 'admin-new-value')
  })

  await t.test('#436 race: an uncommitted move to workspace scope blocks a concurrent member replace (FOR UPDATE)', async () => {
    const w = await seedWorkspace(pool, admin, [{ userId: admin, role: 'admin' }, { userId: member, role: 'member' }])
    const row = await store.createWorkspaceSecret(admin, w.id, { name: 'RACY', kind: 'env', value: 'repo-value', scope: { type: 'repository', repository: 'acme/app' } })
    const holder = await pool.connect()
    try {
      await holder.query('begin')
      await holder.query(`update workspace_secrets set "scopeType"='workspace', "scopeRef"='' where id=$1`, [row.id])
      const replace = store.replaceWorkspaceSecret(member, w.id, { id: row.id, value: 'member-value' }).then(() => 'ok', (e: unknown) => e instanceof WorkspaceError ? e.code : String(e))
      await new Promise(resolve => setTimeout(resolve, 300))
      await holder.query('commit')
      assert.equal(await replace, 'secretNotFound', 'member sees the committed workspace row and is denied')
    } finally { holder.release() }
    const { rows: [after] } = await pool.query('select "scopeType", "updatedBy" from workspace_secrets where id=$1', [row.id])
    assert.equal(after.scopeType, 'workspace')
    assert.notEqual(after.updatedBy, member)
  })

  await t.test('B: reserved env names are rejected on create (secretNameReserved), any case', async () => {
    const w = await seedWorkspace(pool, admin, [{ userId: admin, role: 'admin' }])
    for (const name of ['PATH', 'path', 'NODE_OPTIONS', 'NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'http_proxy', 'HTTPS_PROXY', 'ALL_PROXY', 'no_proxy', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'PYTHONPATH', 'GIT_DIR', 'HOME', 'SHELL', 'E2B_API_KEY', 'MIKKA_ANYTHING', 'CLAUDE_CODE_OAUTH_TOKEN'])
      await rejects(store.createWorkspaceSecret(admin, w.id, { name, kind: 'env', value: 'value-1234' }), 'secretNameReserved')
    assert.equal((await pool.query('select 1 from workspace_secrets where "workspaceId"=$1', [w.id])).rows.length, 0)
    await store.createWorkspaceSecret(admin, w.id, { name: 'PATHFINDER', kind: 'env', value: 'ok-value' })
  })

  await t.test('a note and who changed it last are shown; the note changes alone without touching the value', async () => {
    const w = await seedWorkspace(pool, admin, [{ userId: admin, role: 'admin' }, { userId: member, role: 'member' }])
    await workspacePool.query('update mikka_workspace_members set name=$3 where "workspaceId"=$1 and "userId"=$2', [w.id, admin, 'Alex'])
    await workspacePool.query('update mikka_workspace_members set name=$3 where "workspaceId"=$1 and "userId"=$2', [w.id, member, 'Lin'])
    const created = await store.createWorkspaceSecret(admin, w.id, { name: 'VERCEL_TOKEN', kind: 'secret', value: SECRET, note: '部署预览' })
    assert.equal(created.note, '部署预览')
    assert.equal(created.updatedBy, 'Alex')
    assert.ok(Date.parse(created.updatedAt) > Date.now() - 60_000)
    await assert.rejects(store.createWorkspaceSecret(admin, w.id, { name: 'TOO_LONG', kind: 'secret', value: SECRET, note: 'x'.repeat(501) }))
    const before = (await pool.query('select ciphertext from workspace_secrets where id=$1', [created.id])).rows[0].ciphertext
    const noted = await store.replaceWorkspaceSecret(admin, w.id, { id: created.id, note: '生产部署' })
    assert.equal(noted.note, '生产部署')
    assert.equal((await pool.query('select ciphertext from workspace_secrets where id=$1', [created.id])).rows[0].ciphertext, before, 'a note-only edit keeps the value')
    assert.equal(await stored(created.id), SECRET)
    assert.equal(noted.warning, null)
    await assert.rejects(store.replaceWorkspaceSecret(admin, w.id, { id: created.id }), 'an edit changes something')
    // A member's own repository entry: their name shows; the admin's workspace entry stays the admin's.
    const repo = await store.createWorkspaceSecret(member, w.id, { name: 'E2E_SEED', kind: 'secret', value: SECRET, scope: { type: 'repository', repository: 'alexj11324/mikka' } })
    const listed = await store.listWorkspaceSecrets(member, w.id)
    assert.deepEqual(listed.map(row => [row.name, row.note, row.updatedBy]), [['E2E_SEED', '', 'Lin'], ['VERCEL_TOKEN', '生产部署', 'Alex']])
    assert.equal(repo.updatedBy, 'Lin')
    assert.ok(!JSON.stringify(listed).includes(SECRET))
  })

  await t.test('bulk add: one transaction, reserved and bad lines reported by line, conflicts replaced or kept, scope rules hold', async () => {
    const w = await seedWorkspace(pool, admin, [{ userId: admin, role: 'admin' }, { userId: member, role: 'member' }])
    await store.createWorkspaceSecret(admin, w.id, { name: 'EXISTING', kind: 'secret', value: 'old-value-123' })
    const text = 'NEW_ONE=value-one-123 # 第一个\nPATH=/usr/bin\nEXISTING=new-value-456\n1BAD=x\nNEW_TWO="value two 789"\n'
    const kept = await store.importWorkspaceSecrets(admin, w.id, { text, masked: true, scope: { type: 'workspace' }, onConflict: 'skip' })
    assert.deepEqual(kept, { created: ['NEW_ONE', 'NEW_TWO'], replaced: [], kept: ['EXISTING'], errors: [{ line: 2, name: 'PATH', reason: 'reserved' }, { line: 4, name: '1BAD', reason: 'invalidName' }] })
    assert.equal(await stored((await pool.query(`select id from workspace_secrets where "workspaceId"=$1 and name='EXISTING'`, [w.id])).rows[0].id), 'old-value-123')
    const notes = (await pool.query(`select name, note, kind from workspace_secrets where "workspaceId"=$1 order by name`, [w.id])).rows
    assert.deepEqual(notes.map(row => [row.name, row.note, row.kind]), [['EXISTING', '', 'secret'], ['NEW_ONE', '第一个', 'secret'], ['NEW_TWO', '', 'secret']])

    const replaced = await store.importWorkspaceSecrets(admin, w.id, { text: 'EXISTING=new-value-456\nPLAIN=visible-1', masked: false, scope: { type: 'workspace' }, onConflict: 'replace' })
    assert.deepEqual(replaced, { created: ['PLAIN'], replaced: ['EXISTING'], kept: [], errors: [] })
    assert.equal(await stored((await pool.query(`select id from workspace_secrets where "workspaceId"=$1 and name='EXISTING'`, [w.id])).rows[0].id), 'new-value-456')
    assert.equal((await pool.query(`select kind from workspace_secrets where "workspaceId"=$1 and name='PLAIN'`, [w.id])).rows[0].kind, 'env', 'not masked = the env kind')
    assert.ok(!JSON.stringify([kept, replaced]).includes('value-one-123'))

    // Members bulk-add repository entries only; a workspace-scope import is refused whole.
    await rejects(store.importWorkspaceSecrets(member, w.id, { text: 'M_ONE=member-value-1', masked: true, scope: { type: 'workspace' }, onConflict: 'skip' }), 'secretPermissionDenied')
    const memberImport = await store.importWorkspaceSecrets(member, w.id, { text: 'M_ONE=member-value-1', masked: true, scope: { type: 'repository', repository: 'alexj11324/mikka' }, onConflict: 'skip' })
    assert.deepEqual(memberImport.created, ['M_ONE'])
    await rejects(store.importWorkspaceSecrets(admin, w.id, { text: 'GARBAGE', masked: true, scope: { type: 'workspace' }, onConflict: 'skip' }), 'secretImportEmpty')

    const { rows: audit } = await pool.query(`select action, "targetLabel" from workspace_audit_events where "workspaceId"=$1 order by "createdAt", id`, [w.id])
    assert.ok(!JSON.stringify(audit).includes('value'), 'audit rows hold names only')
  })

  await t.test('bulk add stops whole at the 500 cap: nothing is written', async () => {
    const w = await seedWorkspace(pool, admin, [{ userId: admin, role: 'admin' }])
    await pool.query(`insert into workspace_secrets (id,"workspaceId",name,kind,"scopeType","scopeRef",ciphertext,iv,"keyVersion","createdBy","updatedBy")
      select gen_random_uuid(), $1, 'FILL_' || g, 'secret', 'workspace', '', 'x', 'x', 1, $2, $2 from generate_series(1, 499) g`, [w.id, admin])
    await rejects(store.importWorkspaceSecrets(admin, w.id, { text: 'LAST_A=value-aaaa-1\nLAST_B=value-bbbb-2', masked: true, scope: { type: 'workspace' }, onConflict: 'skip' }), 'secretLimitReached')
    assert.equal((await pool.query('select count(*)::int as n from workspace_secrets where "workspaceId"=$1', [w.id])).rows[0].n, 499)
  })
})

// Synthetic app session/workspace fixture -> real bind handler -> production Go
// custody process -> disposable Postgres + TLS vault. Not a live user account.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID, createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createServer } from 'node:https'
import { Pool } from 'pg'
import { EnrollmentClient, enrollmentOperator } from '../lib/subscription-enrollment.ts'
import { SubscriptionWorkerClient } from '../lib/subscription-worker-client'
import { SubscriptionRepository } from '../lib/subscription-repository.ts'
import { SubscriptionService } from '../lib/subscription-service.ts'
import { subscriptionHTTP } from '../lib/subscription-http.ts'
import { acquireAccountDeletionLock } from '../lib/account/deletion-lock.ts'
import { cleanupAccountSubscriptions } from '../lib/account/subscription-cleanup.ts'
import { withDatabaseClient } from '../lib/db/index.ts'
import { enrollmentBindHTTP } from '../lib/subscription-enrollment-bind.ts'

test('authenticated binding migrates one escrow through actual canonical publication and recovers projection failure', { timeout: 30000 }, async () => {
  const databaseUrl = process.env.MIKKA_BYOS_TEST_DATABASE_URL
  assert.ok(databaseUrl && new URL(databaseUrl).hostname === '127.0.0.1' && new URL(databaseUrl).pathname.endsWith('_e2e'))
  const pool = new Pool({ connectionString: databaseUrl, max: 2 })
  const directory = await mkdtemp(join(tmpdir(), 'mikka-enrollment-bind-'))
  const certificate = join(directory, 'cert.pem'), key = join(directory, 'key.pem')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', certificate, '-days', '1', '-subj', '/CN=Synthetic bind vault', '-addext', 'subjectAltName=IP:127.0.0.1', '-addext', 'basicConstraints=critical,CA:TRUE'], { stdio: 'ignore' })
  const operator = 'fixture-operator-token-with-more-than-32-characters'
  const principal = `operator:${createHash('sha256').update(operator).digest('hex')}`
  const id = randomUUID(), owner = `fixture-${randomUUID()}`, workspace = randomUUID()
  const values = new Map([
    [`/claims/mikka-byos-${id}`, JSON.stringify({ schema: 'mikka.byos.claim.v1', principal, id })],
    [`/pending/mikka-byos-${id}`, JSON.stringify({ schema: 'mikka.byos.unbound-grant.v1', principal, id, bindingState: 'pending_unbound', provider: 'claude', createdAt: new Date().toISOString(), payload: { type: 'claude', access_token: 'fixture-access-only', refresh_token: 'fixture-retained-refresh', expired: new Date(Date.now() + 3600000).toISOString(), account_uuid: 'fixture-account', organization_uuid: 'fixture-org' } })],
  ])
  const receiptDigest = createHash('sha256').update(`mikka.byos.creation-result.v1:${id}`).digest()
  receiptDigest[6] = (receiptDigest[6] & 15) | 0x40; receiptDigest[8] = (receiptDigest[8] & 63) | 0x80
  const h = receiptDigest.subarray(0,16).toString('hex')
  const receiptName = `mikka-byos-${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20)}`
  values.set(`/claims/${receiptName}`, JSON.stringify({schema:'mikka.byos.creation-result.v1',principal,id,digest:createHash('sha256').update(values.get(`/pending/mikka-byos-${id}`)).digest('hex'),grantUncertain:false,attemptSettled:true}))
  let failProjection = true, failSourceDeletes = true, rejectSettledDelete = null
  const vault = createServer({ key: await readFile(key), cert: await readFile(certificate) }, async (request, response) => {
    assert.equal(request.headers.authorization, 'Bearer fixture-custody')
    const url = new URL(request.url, 'https://127.0.0.1'), name = url.pathname.split('/').at(-1)
    let body = {}; if (request.method !== 'GET') { let raw = ''; for await (const chunk of request) raw += chunk; body = JSON.parse(raw) }
    const path = request.method === 'GET' ? url.searchParams.get('secretPath') : body.secretPath
    const lookup = `${path}/${name}`
    if (request.method === 'POST') {
      if (failProjection && path === '/access') { response.writeHead(503).end(); return }
      if (values.has(lookup)) { response.writeHead(409).end(); return }
      values.set(lookup, body.secretValue)
    } else if (request.method === 'DELETE') { if (name === rejectSettledDelete || (failSourceDeletes && ['/pending','/attempts'].includes(path))) { response.writeHead(503).end(); return }; values.delete(lookup); response.writeHead(200).end('{}'); return } else assert.equal(request.method, 'GET')
    if (!values.has(lookup)) { response.writeHead(404).end(); return }
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ secret: { secretKey: name, secretValue: values.get(lookup), version: 1 } }))
  })
  const oldCA = process.env.SSL_CERT_FILE, oldNoProxy = process.env.NO_PROXY
  try {
    await pool.query('insert into mikka_workspaces(id,"userId",name) values($1,$2,\'Synthetic binding fixture\')', [workspace, owner])
    await pool.query('insert into mikka_workspace_members("workspaceId","userId",name,email,role) values($1,$2,\'Fixture\',\'fixture@example.invalid\',\'admin\')', [workspace, owner])
    await new Promise(resolve => vault.listen(0, '127.0.0.1', resolve))
    process.env.SSL_CERT_FILE = certificate; process.env.NO_PROXY = '127.0.0.1'
    const client = new EnrollmentClient({ binary: resolve('packages/subscription-worker/bin/mikka-subscription-enrollment'), infisicalOrigin: `https://127.0.0.1:${vault.address().port}`, project: 'fixture-project', environment: 'staging', workloadToken: 'fixture-custody', attemptPath: '/attempts', claimPath: '/claims', grantPath: '/pending', databaseUrl, canonicalGrantPath: '/canonical', accessPath: '/access' })
    const route = enrollmentBindHTTP({ operator: async request => enrollmentOperator(request, operator), session: async request => request.headers.get('cookie') === 'synthetic-session=valid' ? { userId: owner } : null, workspace: async (user, id) => { const { rowCount } = await pool.query('select 1 from mikka_workspace_members where "workspaceId"=$1 and "userId"=$2 and status=\'active\'', [id, user]); if (!rowCount) throw new Error('denied') }, client: () => client })
    const post = (body, cookie = 'synthetic-session=valid') => route(new Request('https://mikka.example/api/subscriptions/enrollments/bind', { method: 'POST', headers: { authorization: `Bearer ${operator}`, cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) }))
    assert.equal((await post({ id, workspaceId: workspace }, '')).status, 401)
    assert.equal((await post({ id, workspaceId: randomUUID() })).status, 409)
    assert.equal((await post({ id, workspaceId: workspace })).status, 409)
    const before = (await pool.query('select c.id,c.epoch,c."stagedSecretName",c."stagedAccessName" from byos_enrollment_transfers t join byos_connections c on c.id=t."connectionId" where t."enrollmentId"=$1', [id])).rows[0]
    assert.ok(before.stagedSecretName && before.stagedAccessName)
    failProjection = false
    const response = await post({ id, workspaceId: workspace })
    assert.equal(response.status, 200)
    const bound = await response.json()
    assert.equal(bound.id, before.id); assert.equal(bound.revision, Number(before.epoch)); assert.equal(bound.state, 'connected')
    const canonical = JSON.parse(values.get(`/canonical/${before.stagedSecretName}`)), access = JSON.parse(values.get(`/access/${before.stagedAccessName}`))
    assert.equal(canonical.ownerId, owner); assert.equal(canonical.workspaceId, workspace); assert.equal(canonical.payload.refresh_token, 'fixture-retained-refresh')
    assert.equal(access.payload.refresh_token, undefined)
    assert.ok(values.has(`/pending/mikka-byos-${id}`)); assert.equal(bound.cleanup.enrollment.state, 'deletion_failed'); assert.equal(bound.cleanup.failed, 2)
    const repeated = await post({ id, workspaceId: workspace }); assert.equal(repeated.status, 200); assert.equal((await repeated.json()).id, bound.id)
    // The cron/service selector must find source-only leftovers, with no
    // inference reader and no retired canonical artifacts to select instead.
    let invalidCleanupConfig = false
    const custodyService = (database = pool, workerUrl = databaseUrl) => new SubscriptionService(new SubscriptionRepository(database), scope => new SubscriptionWorkerClient({binary:resolve('packages/subscription-worker/bin/mikka-subscription-worker'),env:{SSL_CERT_FILE:certificate}}, {scope,databaseUrl:workerUrl,infisicalOrigin:`https://127.0.0.1:${vault.address().port}`,project:'fixture-project',environment:'staging',path:'/canonical',workloadToken:'fixture-custody',accessPath:'/access',enrollmentAttemptPath:'/attempts',enrollmentClaimPath:'/claims',enrollmentGrantPath:invalidCleanupConfig ? '/attempts' : '/pending',enableRuntime:false}), {ready:()=>false,nativeIsolation:'none'}, undefined, async (user, workspaceId) => {assert.equal(user,owner);assert.equal(workspaceId,workspace)})
    const service = custodyService()
    invalidCleanupConfig = true
    const misconfigured = await service.status(owner,bound.id);assert.equal(misconfigured.state,'connected');assert.equal(misconfigured.cleanup.enrollment.state,'configuration_required')
    invalidCleanupConfig = false
    failSourceDeletes = false
    // Other integration cases share this disposable database. Drain bounded
    // fair batches until this connection is reached rather than assuming it is
    // the only queued connection.
    for (let attempt=0; attempt<24 && values.has(`/pending/mikka-byos-${id}`); attempt++) {
      const batch = await service.cleanupBatch(); assert.ok(batch.processed>0 && batch.processed<=2)
    }
    const cleaned = await service.status(owner,bound.id);assert.equal(cleaned.cleanup.pending,0);assert.equal(cleaned.cleanup.enrollment.state,'complete')
    assert.ok(!values.has(`/pending/mikka-byos-${id}`))
    const afterPurge = await post({id,workspaceId:workspace});assert.equal(afterPurge.status,200);assert.equal((await afterPurge.json()).id,bound.id)
    invalidCleanupConfig = true // Canonical disconnect must still fence with partial/duplicate source paths.
    const control = subscriptionHTTP({session:async()=>({userId:owner,sessionId:'synthetic-session'}),workspace:async()=>{},service:custodyOnly=>{assert.equal(custodyOnly,true);return service}})
    const disconnected = await control(new Request('https://mikka.example/api/subscriptions',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'disconnect',connectionId:bound.id,revision:bound.revision})}))
    assert.equal(disconnected.status,200)
    const result = await disconnected.json();assert.equal(result.state,'disconnected');assert.equal(result.cleanup.pending,1);assert.equal(result.cleanup.uncertainCreates,1);assert.equal(result.cleanup.providerRevocation,'not_implemented')
    // Initial projection POST returned 503: DELETE removed the active value,
    // but a late remote commit remains possible and must stay visibly queued.
    assert.ok(!values.has(`/canonical/${before.stagedSecretName}`));assert.ok(!values.has(`/access/${before.stagedAccessName}`))
    assert.equal((await post({id,workspaceId:workspace})).status,409)

    // The lost projection POST can still commit late. Keep that row visible
    // across an account-owned cleanup, even after a different settled delete succeeds.
    const deletionId = randomUUID(), settledName = 'mikka-byos-' + randomUUID()
    const lease = await acquireAccountDeletionLock(pool, deletionId)
    try {
      values.set('/canonical/' + settledName, 'disposable-owned-value')
      await pool.query(`INSERT INTO byos_secret_artifacts(name,"connectionId","ownerId","workspaceId",provider,kind,
        "notBefore","publishedAt","createStarted","createSettled") VALUES($1,$2,$3,$4,'claude','grant',now(),now(),true,true)`,
        [settledName,bound.id,owner,workspace])
      await pool.query(`INSERT INTO account_deletion_jobs(id,"subjectUserId","subjectEmailHash",stage,plan)
        VALUES($1,$2,repeat('0',64),'external_pending',$3)`, [deletionId,owner,JSON.stringify({solo:[workspace]})])
      await pool.query('INSERT INTO account_deletion_guards("subjectId","jobId") VALUES($1,$2)', [owner,deletionId])
      await pool.query('INSERT INTO account_deletion_workspace_guards("workspaceId","jobId") VALUES($1,$2)', [workspace,deletionId])
      const scoped = async grant => {
        const target = new URL(databaseUrl)
        target.searchParams.set('mikka.byos_cleanup_grant', grant)
        return custodyService(lease.client, target.href)
      }
      const runCleanup = () => cleanupAccountSubscriptions(owner, pool, scoped, { id: deletionId, client: lease.client })
      rejectSettledDelete = settledName
      const failed = await runCleanup()
      assert.deepEqual(failed.blockedReasons, ['subscription_custody_cleanup_required'])
      assert.equal(values.has('/canonical/' + settledName), true)
      const pending = await pool.query('SELECT "deletedAt","lastError" FROM byos_secret_artifacts WHERE name=$1',[settledName])
      assert.deepEqual(pending.rows, [{deletedAt:null,lastError:'deletion_failed'}])
      rejectSettledDelete = null
      const retry = await runCleanup()
      assert.deepEqual(retry.blockedReasons, ['subscription_custody_cleanup_required'])
      assert.deepEqual(retry.warnings, [])
      assert.equal(values.has('/canonical/' + settledName), false)
      const receipts = await pool.query(`SELECT count(*) FILTER (WHERE name=$2 AND "deletedAt" IS NOT NULL)::int AS settled,
        count(*) FILTER (WHERE "deletedAt" IS NULL AND ("createUncertain" OR ("createStarted" AND NOT "createSettled")))::int AS unsettled
        FROM byos_secret_artifacts WHERE "connectionId"=$1`,[bound.id,settledName])
      assert.deepEqual(receipts.rows, [{settled:1,unsettled:1}])
      assert.equal((await pool.query('SELECT "removedAt" FROM byos_connections WHERE id=$1',[bound.id])).rows[0].removedAt,null)
    } finally {
      await lease.close()
      await pool.query('DELETE FROM account_deletion_workspace_guards WHERE "workspaceId"=$1 AND "jobId"=$2',[workspace,deletionId])
      await pool.query('DELETE FROM account_deletion_guards WHERE "subjectId"=$1 AND "jobId"=$2',[owner,deletionId])
      await pool.query('DELETE FROM account_deletion_jobs WHERE id=$1 AND "subjectUserId"=$2',[deletionId,owner])
    }

  } finally {
    if (oldCA === undefined) delete process.env.SSL_CERT_FILE; else process.env.SSL_CERT_FILE = oldCA
    if (oldNoProxy === undefined) delete process.env.NO_PROXY; else process.env.NO_PROXY = oldNoProxy
    vault.closeAllConnections(); await new Promise(resolve => vault.close(resolve)); await pool.end(); await rm(directory, { recursive: true, force: true })
  }
})

test('source cleanup migration backfills legacy published transfers and replays without erasing history', async () => {
  const databaseUrl = process.env.MIKKA_BYOS_TEST_DATABASE_URL
  assert.ok(databaseUrl && new URL(databaseUrl).hostname === '127.0.0.1' && new URL(databaseUrl).pathname.endsWith('_e2e'))
  const pool = new Pool({connectionString:databaseUrl,max:1})
  const client = await pool.connect(), schema = `escrow_migration_${randomUUID().replaceAll('-','')}`
  try {
    await client.query(`create schema ${schema}`);await client.query(`set search_path to ${schema}`)
    await client.query('create table byos_connections(id uuid primary key, paused boolean NOT NULL DEFAULT false); create table byos_enrollment_transfers("enrollmentId" uuid primary key,"connectionId" uuid references byos_connections(id),"boundAt" timestamptz)')
    const connected=randomUUID(), pending=randomUUID()
    await client.query('insert into byos_connections values($1),($2)',[connected,pending])
    await client.query('insert into byos_enrollment_transfers values($1,$2,now()),($3,$4,null)',[randomUUID(),connected,randomUUID(),pending])
    const sql = await readFile(new URL('../drizzle/20261027164509_byos_enrollment_cleanup.sql',import.meta.url),'utf8')
    await client.query(sql);await client.query(sql)
    const {rows} = await client.query('select t."connectionId",t."boundAt",t."canonicalPublishedAt",t."sourceCreationState",count(s.*)::int copies from byos_enrollment_transfers t join byos_enrollment_sources s using("enrollmentId") group by t."enrollmentId"')
    assert.equal(rows.length,2)
    for(const row of rows){assert.equal(row.copies,2);assert.equal(row.sourceCreationState,'unknown');assert.equal(row.canonicalPublishedAt?.toISOString(),row.boundAt?.toISOString())}
  } finally {await client.query('rollback');await client.query('set search_path to public');await client.query(`drop schema if exists ${schema} cascade`);client.release();await pool.end()}
})

test('the deletion lease drains the owner connection through the installed custody worker while the Workspace stays frozen', async () => {
  const databaseUrl = process.env.MIKKA_BYOS_TEST_DATABASE_URL
  assert.ok(databaseUrl && new URL(databaseUrl).hostname === '127.0.0.1' && new URL(databaseUrl).pathname.endsWith('_e2e'))
  const pool = new Pool({ connectionString: databaseUrl })
  const id = randomUUID(), owner = randomUUID(), workspace = randomUUID(), connection = randomUUID()
  const otherOwner = randomUUID(), otherConnection = randomUUID()
  const environment = {
    MIKKA_BYOS_ENABLED: '1',
    MIKKA_BYOS_INFISICAL_ORIGIN: 'https://127.0.0.1:1',
    MIKKA_BYOS_INFISICAL_PROJECT: 'fixture-no-remote-references',
    MIKKA_BYOS_INFISICAL_ENVIRONMENT: 'test',
    MIKKA_BYOS_INFISICAL_PATH: '/grant',
    MIKKA_BYOS_ACCESS_INFISICAL_PATH: '/access',
    MIKKA_BYOS_INFISICAL_TOKEN: 'fixture-custody',
  }
  const previous = new Map(Object.keys(environment).map(key => [key, process.env[key]]))
  const lock = await acquireAccountDeletionLock(pool, id)
  try {
    Object.assign(process.env, environment)
    await pool.query(`INSERT INTO byos_connections(id,"ownerId","workspaceId",provider,state,"credentialVersion")
      VALUES($1,$2,$3,'codex','reconnect_required',1),($4,$5,$3,'codex','reconnect_required',1)`, [connection, owner, workspace, otherConnection, otherOwner])
    await pool.query(`INSERT INTO account_deletion_jobs(id,"subjectUserId","subjectEmailHash",stage,plan)
      VALUES($1,$2,repeat('0',64),'external_pending',$3)`, [id, owner, JSON.stringify({solo:[workspace]})])
    await pool.query('INSERT INTO account_deletion_guards("subjectId","jobId") VALUES($1,$2)', [owner, id])
    await pool.query('INSERT INTO account_deletion_workspace_guards("workspaceId","jobId") VALUES($1,$2)', [workspace, id])
    await assert.rejects(pool.query('UPDATE byos_connections SET paused=true WHERE id=$1',[connection]), { code: '55000' })
    const denied = async (grant, statement, target) => {
      const peer = await pool.connect()
      try {
        await peer.query('BEGIN')
        await peer.query("SELECT set_config('mikka.byos_cleanup_grant',$1,true)",[grant])
        await assert.rejects(peer.query(statement, [target]), { code: '55000' })
      } finally { await peer.query('ROLLBACK'); peer.release() }
    }
    let usedGrant
    const factory = async grant => {
      usedGrant = grant
      await denied(grant, "UPDATE byos_connections SET state='disconnected',epoch=epoch+1 WHERE id=$1", otherConnection)
      await denied(grant, 'UPDATE byos_connections SET paused=true WHERE id=$1', connection)
      const { subscriptionRuntime } = await import('../lib/subscription-runtime.ts')
      return subscriptionRuntime(false, true, { accountDeletionGrant: grant })
    }
    const report = await withDatabaseClient(lock.client, () =>
      cleanupAccountSubscriptions(owner, pool, factory, { id, client: lock.client }))
    assert.deepEqual(report.blockedReasons, [])
    assert.deepEqual(report.warnings, ['subscription_upstream_revocation_not_supported_revoke_at_provider'])
    const { rows: [row] } = await pool.query('SELECT state,epoch,"removedAt" IS NOT NULL AS removed FROM byos_connections WHERE id=$1', [connection])
    assert.deepEqual(row, { state: 'disconnected', epoch: '2', removed: true })
    await denied(usedGrant, 'UPDATE byos_connections SET "removedAt"=now() WHERE id=$1', connection)
    const foreign = await pool.query('SELECT state,epoch,"removedAt" FROM byos_connections WHERE id=$1',[otherConnection])
    assert.deepEqual(foreign.rows, [{state:'reconnect_required',epoch:'1',removedAt:null}])
    await assert.rejects(pool.query('UPDATE byos_connections SET paused=true WHERE id=$1',[connection]), { code: '55000' })
  } finally {
    for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
    await lock.close()
    await pool.query('DELETE FROM account_deletion_workspace_guards WHERE "workspaceId"=$1 AND "jobId"=$2',[workspace,id])
    await pool.query('DELETE FROM account_deletion_guards WHERE "subjectId"=$1 AND "jobId"=$2',[owner,id])
    await pool.query('DELETE FROM account_deletion_jobs WHERE id=$1 AND "subjectUserId"=$2',[id,owner])
    await pool.query('DELETE FROM byos_connections WHERE id=$1 AND "ownerId"=$2',[connection,owner])
    await pool.query('DELETE FROM byos_connections WHERE id=$1 AND "ownerId"=$2',[otherConnection,otherOwner])
    await pool.end()
  }
})

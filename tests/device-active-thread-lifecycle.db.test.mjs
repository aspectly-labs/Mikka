import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { createRequire, registerHooks } from 'node:module'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { Pool } from 'pg'
import { apiAliases } from '../apps/api/compat-aliases.mjs'
import { orderMigrations } from '../scripts/migration-order.mjs'
import { bootstrapEnvironment } from '../scripts/test-accounts/bootstrap.mjs'
import { TestAccountPool } from '../scripts/test-accounts/pool.mjs'
import { disposableDatabase, E2E_DB_RULE } from './helpers/e2e-target.mjs'
import { createTestDatabase, dropTestDatabase } from './support/drop-test-database.ts'

const adminUrl = process.env.E2E_DATABASE_URL
if (adminUrl) assert.ok(disposableDatabase(process.env, adminUrl), E2E_DB_RULE)
else if (process.env.REQUIRE_DB === '1') assert.fail(E2E_DB_RULE)

// Start from a signed-in workspace, a paired device and an empty work history.
test('a paired daemon checks out a new Factory task and acknowledges its owner’s stop', {skip: !adminUrl, timeout: 180_000}, async t => {
  const admin = new Pool({connectionString: adminUrl, max: 1})
  const name = 'device_directory_' + randomUUID().replaceAll('-', '') + '_e2e'
  const ownership = await createTestDatabase(admin, name, 'template0')
  const url = new URL(adminUrl)
  url.pathname = '/' + name
  const pool = new Pool({connectionString: url.href})
  const root = await mkdtemp(join(tmpdir(), 'mikka-mvp-origin-'))
  const local = join(root, 'source'), home = join(root, 'home')
  const bare = join(root, 'mvp-'+randomUUID(), 'origin.git')
  const remote = 'https://github.com/mikka-e2e/core-loop.git'
  const old = {...process.env}
  let server, runtime, daemon, applicationPool, workspacePool, accounts, lease
  const loader = registerHooks({resolve(specifier, context, next) {
    const alias = specifier !== '@' && apiAliases[specifier]
    return next(alias ? pathToFileURL(alias).href : specifier, context)
  }})
  try {
    for (const key of ['E2E_DATABASE_URL','DATABASE_URL','MIKKA_DATABASE_URL','ORVILO_DATABASE_URL']) process.env[key] = url.href
    Object.assign(process.env, {NODE_ENV:'test', MIKKA_EDITION:'community', MIKKA_BASE_PATH:'/mikka', MIKKA_TEST_MODE:'1',
      BETTER_AUTH_SECRET:randomBytes(32).toString('hex'), MIKKA_LOCAL_TEST_ACCOUNTS:'1', HOME:home,
      MIKKA_EXTERNAL_CRON:'1', MIKKA_DEV_SKIP_ENV_FILES:'1', WORKSPACE_SECRETS_KEY:randomBytes(32).toString('hex'),
      GIT_CONFIG_GLOBAL:join(home,'.gitconfig'), GIT_CONFIG_NOSYSTEM:'1', GIT_ALLOW_PROTOCOL:'file'})
    await mkdir(local); await mkdir(home)
    const git = (...args) => execFileSync('git', args, {cwd:local, stdio:'pipe'}).toString().trim()
    git('init','--initial-branch=main')
    await writeFile(join(local,'README.md'),'Local, read-only directory test\n')
    git('add','README.md'); git('-c','user.name=Fixture','-c','user.email=test@example.invalid','commit','-m','Local fixture')
    const base = git('rev-parse','HEAD')
    // The daemon only accepts this disposable origin layout for local test accounts.
    git('clone','--bare',local,bare)
    process.env.MIKKA_DEV_GIT_ORIGIN = bare
    git('config','--global','url.'+pathToFileURL(bare).href+'.insteadOf',remote)
    git('config','--global','protocol.file.allow','always')
    const migrations = new URL('../drizzle/',import.meta.url)
    for (const file of orderMigrations((await readdir(migrations)).filter(file=>file.endsWith('.sql')))) {
      await pool.query(await readFile(new URL(file,migrations),'utf8'))
    }
    const {serve} = await import('srvx/node')
    let application
    // The production node-server build mounts the built-in gateway on these
    // paths (apps/api/builtin-services-module.mjs); the API handler alone has none.
    let gateway
    const gatewayPath = /^\/mikka\/v1\/(?:live\/|devices\/[^/]+\/(?:socket|push|status)$)/
    const route = request => gatewayPath.test(new URL(request.url).pathname) ? gateway.fetch(request) : application.fetch(request)
    runtime = serve({manual:true,silent:true,gracefulShutdown:false,fetch:route})
    server = createServer(runtime.node.handler)
    // The daemon works only while it holds its device session socket
    // (decision 2026-11-17-2215), so upgrades reach the built-in gateway
    // through the same Nitro WebSocket adapter production uses.
    const nitroRequire = createRequire(createRequire(import.meta.url).resolve('nitro/package.json'))
    const {default: websocketAdapter} = await import(pathToFileURL(nitroRequire.resolve('crossws/adapters/node')).href)
    const {NodeRequest} = await import(pathToFileURL(nitroRequire.resolve('srvx/node')).href)
    const websocket = websocketAdapter({resolve: async request => {
      const response = await route(request)
      return response.crossws ?? request[Symbol.for('crossws.hooks')] ?? {}
    }})
    server.on('upgrade', (request, socket, head) => {
      websocket.handleUpgrade(request, socket, head, new NodeRequest({req: request, upgrade: {socket, head}}))
    })
    await new Promise((done,fail)=>{server.once('error',fail);server.listen(0,'127.0.0.1',done)})
    const origin = 'http://127.0.0.1:'+server.address().port
    // GitHub and the model catalogue have their own local fixtures. No other provider is expected.
    const { LOCAL_LITELLM_KEY, LOCAL_LITELLM_URL } = await import('../scripts/dev-local/services.mjs')
    Object.assign(process.env,{ MIKKA_LITELLM_URL:LOCAL_LITELLM_URL, MIKKA_LITELLM_MASTER_KEY:LOCAL_LITELLM_KEY })
    const transport = await import('../scripts/dev-local/transport.mjs')
    t.after(transport.installDevLocalTransport())
    assert.equal(await transport.verifyDevLocalTransport(),true)
    process.env.BETTER_AUTH_URL = origin
    process.env.AUTH_TRUSTED_ORIGINS = origin
    const revision = execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim()
    process.env.MIKKA_TEST_DEPLOYMENT_SHA = revision
    application = (await import('../apps/api/src/index.ts')).default
    const {H3} = await import('h3')
    const {createGatewayHandler} = await import('../apps/api/routes/builtin-gateway.ts')
    gateway = new H3().all('/**', createGatewayHandler())
    applicationPool = (await import('../lib/db/index.ts')).pool
    workspacePool = (await import('../lib/workspace-db.ts')).workspacePool
    const environment = await bootstrapEnvironment({connectionString:url.href,origin,deploymentSha:revision,
      id:'device-directory-'+randomUUID(), outputFile:join(root,'environment.json'), authorizeDatabase:async db=>{
        // The runner reaches a Docker service over loopback; PostgreSQL can see
        // its container interface. Compare the immutable marker from our CREATE.
        const {rows:[target]} = await db.query(`select datname as name, shobj_description(oid,'pg_database') as ownership,
          current_setting('server_version_num')::int as version from pg_database where datname=current_database()`)
        assert.equal(target.name,name); assert.equal(target.ownership,ownership); assert.equal(Math.floor(target.version/10000),17)
      }})
    accounts = new TestAccountPool(pool, environment)
    await accounts.prepare({pairs:1})
    lease = await accounts.acquire({runId:'directory-'+randomUUID(),workerId:'daemon',requestId:randomUUID(),ttlMs:120_000})
    const {seedPersonalWorkspace} = await import('./support/workspace-admin-db.ts')
    async function signIn(slot) {
      const email = 'test-'+randomUUID()+'@example.test', credentialRef = randomUUID()+'.json'
      await accounts.reserveAccount(lease,{slotId:slot.slotId,email,credentialRef})
      const response = await fetch(origin+'/mikka/api/auth/sign-up/email',{method:'POST',headers:{origin,'content-type':'application/json'},
        body:JSON.stringify({email,password:randomBytes(24).toString('hex'),name:'Test '+slot.role})})
      assert.equal(response.status,200,'normal password signup')
      const {user} = await response.json()
      const cookie = response.headers.getSetCookie().map(value=>value.split(';')[0]).join('; ')
      assert.ok(cookie)
      await accounts.bindAccount(lease,{slotId:slot.slotId,email,credentialRef,userId:user.id})
      const workspace = await seedPersonalWorkspace(pool,user.id)
      await accounts.sealAccount(lease,slot.slotId)
      const request = (path, method='GET', body) => fetch(origin+'/mikka/api/'+path,{method,headers:{cookie,origin,
        'x-mikka-workspace-id':workspace,'content-type':'application/json','x-mikka-rpc':'1','sec-fetch-site':'same-origin'},
        ...(body===undefined?{}:{body:JSON.stringify(body)})})
      const authenticated = await request('auth/get-session?disableCookieCache=true')
      assert.equal((await authenticated.json()).user.id,user.id)
      return {id:user.id,workspace,request}
    }
    const owner = await signIn(lease.accounts.find(slot=>slot.role==='owner'))
    const peer = await signIn(lease.accounts.find(slot=>slot.role==='peer'))
    assert.notEqual(owner.id,peer.id)
    async function rpc(action, args) {
      const res = await owner.request('rpc','POST',{version:1,action,args})
      assert.equal(res.status,200,action)
      const body = await res.json()
      assert.ok(body.ok && !body.result?.error,action+': '+(body.result?.error||body.error?.code||''))
      return body.result
    }
    const {registrationLogin} = await import('@mikka/daemon/login')
    const {HttpServerLink} = await import('@mikka/daemon/http-link')
    const {startDaemon} = await import('@mikka/daemon')
    const grant = await owner.request('devices/enrollment','POST')
    assert.equal(grant.status,200)
    const credential = await registrationLogin({serverUrl:origin+'/mikka',token:(await grant.json()).token})
    const dataDir = join(root,'daemon')
    const link = new HttpServerLink(origin+'/mikka')
    daemon = await startDaemon({dataDir,flavor:'dev',link,credential,expectedOwnerId:owner.id,
      harnesses:[{harness:'codex',installed:true,toolApproval:true,version:'fixture'}],
      harnessBinaries:{codex:resolve('packages/daemon/test/fakes/fake-codex.mjs')},
      modelProbe:false, quotaSource:null, retainResources:true})
    await daemon.syncWithServer()
    const {deviceId,server:state} = daemon.status()
    assert.equal(state,'online')
    // Work reaches the daemon only over its open gateway session, which the
    // gateway reports to the application (decision 2026-11-17-2215).
    const sessionDeadline = Date.now()+20_000
    let session
    while (Date.now()<sessionDeadline) {
      session = (await pool.query('select "sessionOpenedAt" is not null and ("sessionClosedAt" is null or "sessionClosedAt"<"sessionOpenedAt") as open from devices where id=$1',[deviceId])).rows[0]
      if (daemon.status().session==='open' && session?.open) break
      await delay(100)
    }
    assert.equal(daemon.status().session,'open','the daemon holds its gateway session')
    assert.equal(session?.open,true,'the gateway reported the session to the application')
    const retiredActiveThreads = 'devices/'+deviceId+'/active-threads'
    assert.equal((await owner.request(retiredActiveThreads)).status,404)
    assert.equal((await peer.request(retiredActiveThreads)).status,404)
    t.diagnostic('Paired daemon online. Owner and peer have separate leased password sessions.')
    const {dispatchDeviceRoot} = await import('./support/device-root-dispatch.mjs')
    const {threadId, runId, taskId, agentId} = await dispatchDeviceRoot(t,{owner, rpc, pool, deviceId, link, remote})
    t.diagnostic('The signed-in owner started a new thread. Its registered device claimed the Foreman turn and delegated to the configured Worker.')
    async function waitForStatus(status) {
      const end = Date.now()+45_000
      let latest, lastPhase, sawRunning = false
      while (Date.now()<end) {
        latest = (await pool.query(`select status,"stopReason", "worktreePath" is not null as checkout,
          exists(select 1 from run_chunks c where c."runId"=r.id and c.chunk->>'type'='text-delta') as replied
          from agent_runs r where r.id=$1`,[runId])).rows[0]
        const phase = latest?.status+' checkout='+latest?.checkout+' reply='+latest?.replied
        if (phase!==lastPhase) { t.diagnostic('Daemon Run '+phase); lastPhase=phase }
        if (latest?.status==='running') sawRunning = true
        if (sawRunning) assert.notEqual(latest?.status,'preparing','a running Task must not return to preparation')
        // The checkout and first persisted output tie the active run check to the opened turn.
        if (latest?.status===status && (status!=='running' || (latest.checkout && latest.replied))) return
        assert.ok(!['failed','succeeded','stopped','cancelled'].includes(latest?.status),
          'unexpected terminal status '+latest?.status+', reason '+latest?.stopReason)
        await delay(100)
      }
      assert.fail('expected '+status+', last persisted status '+latest?.status)
    }
    await waitForStatus('running')
    assert.equal((await owner.request(retiredActiveThreads)).status,404)
    assert.equal((await peer.request(retiredActiveThreads)).status,404)
    const {rows:[active]} = await pool.query(`select r."worktreePath" as checkout, r.status from agent_runs r join device_tokens t on t.id=r."deviceTokenId"
      where r.id=$1 and r."userId"=$2 and r."workspaceId"=$3 and r."issueId"=$4 and r."deviceId"=$5
      and r.thread_id=$6 and r."agentId"=$7 and t."userId"=r."userId" and r."startedAt" is not null
      and r."continuesRunId" is null and r."retryOf" is null and r."parentRunId" is null`,
    [runId,owner.id,owner.workspace,taskId,deviceId,threadId,agentId])
    assert.equal(active?.status,'running')
    assert.equal(active?.checkout,join(dataDir,'worktrees',runId))
    assert.equal(execFileSync('git',['-C',active.checkout,'rev-parse','HEAD'],{encoding:'utf8'}).trim(),base)
    t.diagnostic('Active run matched Device token, Task, thread root and local Git HEAD. Retired active-threads route returned 404 for owner and peer.')
    const stopped = await rpc('agents.stopThread',[{threadId,expectedLatestRunId:runId}])
    assert.deepEqual(stopped.stoppedRunIds,[runId])
    await waitForStatus('cancelled')
    const {rows:unfinished} = await pool.query(`select id from agent_runs where "deviceId"=$1 and status in ('queued','preparing','running','finishing','waiting_input','paused')`,[deviceId])
    assert.deepEqual(unfinished,[])
    const tokens = (await (await owner.request('device-tokens')).json()).tokens
    assert.equal(tokens.length,1)
    const revoked = await owner.request('device-tokens/'+tokens[0].id+'/revoke','POST')
    assert.equal((await revoked.json()).revokedBy,owner.id)
    assert.equal((await rpc('agents.removeDevice',[deviceId])).id,deviceId)
    t.diagnostic('Owner stop was acknowledged by the daemon. The run transitioned to cancelled with no active runs left on the device and its device credential was revoked.')
  } finally {
    try {
      await daemon?.stop()
      if (lease) assert.equal((await accounts.release(lease,{outcome:'dirty'})).state,'quarantined')
    } finally {
      server?.closeAllConnections()
      if (server?.listening) await new Promise(done=>server.close(done))
      try { await runtime?.close() } finally {
        loader.deregister()
        for (const key of Object.keys(process.env)) if (!(key in old)) delete process.env[key]
        Object.assign(process.env,old)
        await dropTestDatabase(admin,name,pool,applicationPool,workspacePool)
        await admin.end()
        await rm(root,{recursive:true,force:true})
      }
    }
  }
})

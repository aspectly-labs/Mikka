// 模型与订阅 › 优先使用的模型 against real PostgreSQL (decision 2026-11-02-1400):
// an untouched list is the default preference over what the person has, every
// change is stored under a per-scope lock, an add must be one of the person's
// candidates, and dispatch takes the first model that can run now, on a
// device that takes part (参与调度) and supports credential injection, or says why nothing can.
// Model ids are fixtures standing for what an account or CLI reported.
import { gatewayCatalog } from './support/gateway-catalog'
import { measured } from './helpers/read-metrics'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import type { OrderChange } from '../lib/model-order'
import { dbUrl, seedUser, seedWorkspace } from './support/workspace-admin-db'
// Subscription chats answer only on validated routes (lib/subscription-routes.ts); these tests run with both on.
process.env.MIKKA_BYOS_VALIDATED_MODEL_ROUTES = 'claude_cpa,codex_cpa'
const creditsModel = 'deepseek/deepseek-v4-pro'

/** 会先用 as the page shows it: the cloud, or a device's name. */
const firstName = (view: { first: { kind: 'cloud' } | { kind: 'device'; name: string } | null }) => view.first?.kind === 'device' ? view.first.name : view.first?.kind ?? null

test('model order: default fill, edits, and dispatch in order', { skip: !dbUrl }, async t => {
  const edition = process.env.MIKKA_EDITION
  process.env.MIKKA_EDITION = 'cloud'
  t.after(() => {
    if (edition === undefined) delete process.env.MIKKA_EDITION
    else process.env.MIKKA_EDITION = edition
  })
  const saved = { key: process.env.WORKSPACE_SECRETS_KEY, byos: process.env.MIKKA_BYOS_ENABLED, url: process.env.MIKKA_LITELLM_URL, master: process.env.MIKKA_LITELLM_MASTER_KEY }
  process.env.MIKKA_LITELLM_URL = 'https://models.example.test/v1'
  process.env.MIKKA_LITELLM_MASTER_KEY = 'synthetic-routing-only'
  process.env.WORKSPACE_SECRETS_KEY = randomBytes(32).toString('hex')
  process.env.MIKKA_BYOS_ENABLED = '1'
  const { Pool } = await import('pg')
  const pool = new Pool({ connectionString: dbUrl, max: 3 })
  const { pool: appPool } = await import('../lib/db')
  const { workspacePool } = await import('../lib/workspace-db')
  const order = await import('../lib/model-order')
  const { resolveModelDispatch, bindAgentToConnection } = await import('../lib/model-dispatch')
  const { coordinatorBot } = await import('../lib/coordinator/coordinator-bot')
  const { freezeBotModel } = await import('../lib/bot-model-selection')
  const { SubscriptionRepository } = await import('../lib/subscription-repository')
  const dependencies = { service: () => ({ repository: new SubscriptionRepository(pool) }) as never, workspace: async () => {} }
  const keys = await import('../lib/model-api-keys')
  const users: string[] = []
  t.after(async () => {
    for (const [name, value] of [['WORKSPACE_SECRETS_KEY', saved.key], ['MIKKA_BYOS_ENABLED', saved.byos], ['MIKKA_LITELLM_URL', saved.url], ['MIKKA_LITELLM_MASTER_KEY', saved.master]] as const) if (value === undefined) delete process.env[name]; else process.env[name] = value
    await pool.query('DELETE FROM model_order_entries WHERE "ownerId" = ANY($1)', [users])
    await pool.query('DELETE FROM model_order_settings WHERE "ownerId" = ANY($1)', [users])
    await pool.query('DELETE FROM model_api_keys WHERE "ownerId" = ANY($1)', [users])
    await pool.query('DELETE FROM byos_bindings WHERE "ownerId" = ANY($1)', [users])
    await pool.query('DELETE FROM byos_connections WHERE "ownerId" = ANY($1)', [users])
    await pool.query('DELETE FROM agents WHERE "userId" = ANY($1)', [users])
    await pool.query('DELETE FROM devices WHERE "ownerId" = ANY($1)', [users])
    await Promise.all([pool.end(), appPool.end(), workspacePool.end()])
  })

  const person = async (label: string) => {
    const id = await seedUser(pool, label)
    users.push(id)
    const ws = await seedWorkspace(pool, id, [{ userId: id, role: 'admin' }])
    return { ownerId: id, workspaceId: ws.id }
  }
  /** A connected subscription whose account catalogue lists `models` (one binding each, as a refresh stores them). */
  const subscribe = async (scope: { ownerId: string; workspaceId: string }, provider: 'claude' | 'codex', models: string[], connection: string = randomUUID()) => {
    // The catalogue as the account listed it (refreshBotModels stores the same): its order is the account's.
    await pool.query(`INSERT INTO byos_connections (id,"ownerId","workspaceId",provider,state,epoch,"secretName","secretDigest","providerSubject","modelCatalog") VALUES ($1,$2,$3,$4,'connected',1,$5,$6,'synthetic-subject',$7)`,
      [connection, scope.ownerId, scope.workspaceId, provider, `synthetic-${connection}`, 'a'.repeat(64), JSON.stringify({ revision: '1', models })])
    await pool.query('UPDATE byos_connections SET quota=$2 WHERE id=$1', [connection, allowance(provider)])
    for (const model of models) await pool.query(`INSERT INTO byos_bindings (id,"ownerId","workspaceId","consumerId","connectionId","connectionRevision",route,"modelId") VALUES ($1,$2,$3,'catalogue',$4,1,$5,$6)`,
      [randomUUID(), scope.ownerId, scope.workspaceId, connection, provider === 'codex' ? 'codex_cpa' : 'claude_cpa', model])
    return connection
  }
  const allowance = (provider: 'claude' | 'codex', used = .2) => JSON.stringify({ vendor: provider === 'claude' ? 'claude_code' : 'codex', source: 'official', status: 'ok', plan: null, observedAt: new Date().toISOString(), windows: [{ kind: 'five_hour', used, resetsAt: new Date(Date.now() + 3_600_000).toISOString() }] })
  /**
   * One of the person's devices, its CLI's report, and an Agent per installed
   * harness. Its daemon takes subscription runs (subscriptionBroker) unless the
   * report says otherwise, as a current local daemon does.
   */
  const device = async (ownerId: string, harnesses: object[], enabled = true, over: { name?: string; online?: boolean; server?: boolean; joinedMinutesAgo?: number } = {}) => {
    const id = randomUUID()
    const report = harnesses.map(info => ({ subscriptionBroker: true, ...info }))
    await pool.query(`INSERT INTO devices (id,"ownerId",name,kind,enabled,"lastSeenAt",harnesses,"deviceType","createdAt","sessionOpenedAt") VALUES ($1,$2,$5,'local',$3,$6,$4,$7,$8,CASE WHEN $9::boolean THEN $6::timestamptz END)`,
      [id, ownerId, enabled, JSON.stringify(report), over.name ?? 'Laptop', over.online === false ? new Date(Date.now() - 3_600_000) : new Date(),
        over.server ? 'server' : 'laptop', new Date(Date.now() - (over.joinedMinutesAgo ?? 0) * 60_000), over.online !== false])
    const agents: Record<string, string> = {}
    for (const info of harnesses as { harness: string }[]) {
      agents[info.harness] = randomUUID()
      await pool.query('INSERT INTO agents (id,"userId","deviceId",harness,name) VALUES ($1,$2,$3,$4,$5)', [agents[info.harness], ownerId, id, info.harness, `${info.harness}-${id.slice(0, 6)}`])
    }
    return { id, agents }
  }

  await t.test('an explicitly sponsored cloud uses the selected active subscription without an E2B key or catalogue', async () => {
    const scope = {...await person('sponsored-dispatch'), botId:null}
    const previous = {cohort: process.env.MIKKA_CLOUDFLARE_TASKS_DISABLED, token: process.env.MIKKA_TASK_MACHINE_BRIDGE_TOKEN}
    try {
      delete process.env.MIKKA_CLOUDFLARE_TASKS_DISABLED
      process.env.MIKKA_TASK_MACHINE_BRIDGE_TOKEN = 'synthetic-test-only'
      for (const [provider, harness, model] of [
        ['claude','claude_code','claude-haiku-5-5'], ['codex','codex','gpt-6-luna'],
      ] as const) {
        const connection = await subscribe(scope,provider,[model])
        const asked = {harness,model}
        const resolve = () => resolveModelDispatch(pool,scope,asked,'cloud',undefined,
          {cloudPurpose:'cloudflare_task',skipCatalogueRefresh:true,probeQuota:false,bindSubscription:false})
        const eligible = await resolve()
        assert.equal(eligible.kind,'cloud')
        assert.equal(eligible.kind === 'cloud' && eligible.entry.source.kind === 'subscription' && eligible.entry.source.connectionId,connection)
        assert.equal((await resolveModelDispatch(pool,scope,asked,'cloud',undefined,{skipCatalogueRefresh:true,probeQuota:false})).kind,'none')
        await pool.query('UPDATE byos_connections SET paused=true WHERE id=$1',[connection])
        assert.equal((await resolve()).kind,'none')
      }
    } finally {
      if (previous.cohort === undefined) delete process.env.MIKKA_CLOUDFLARE_TASKS_DISABLED
      else process.env.MIKKA_CLOUDFLARE_TASKS_DISABLED = previous.cohort
      if (previous.token === undefined) delete process.env.MIKKA_TASK_MACHINE_BRIDGE_TOKEN
      else process.env.MIKKA_TASK_MACHINE_BRIDGE_TOKEN = previous.token
    }
  })

  await t.test('a display caller can supply its invocation-local devices without a second device read', async () => {
    const scope = await person('order-display-projection')
    await device(scope.ownerId, [])
    const devices = await order.poolDevices(pool, scope.ownerId)
    const ordinary = await order.orderView(pool, scope)
    let suppliedReads = 0
    const projected = await order.orderView(pool, scope, async () => { suppliedReads++; return devices })
    assert.equal(suppliedReads, 1)
    assert.deepEqual(projected, ordinary)
    assert.equal(projected.devices, 1)
    assert.equal((await order.orderView(pool, scope, async () => [])).devices, 0, 'the supplied display snapshot is the one consumed')
  })

  await t.test('settings use the key’s own model details and preserve independent subscription capabilities without Gateway lookups', async t => {
    const scope = await person('order-catalogue')
    const requests = t.mock.method(globalThis, 'fetch', async () => assert.fail('unrelated Gateway request'))
    const empty = await order.orderView(pool, scope, async () => [])
    assert.deepEqual([empty.credentials, empty.entries, empty.candidates], [0, [], []])
    await subscribe(scope, 'claude', ['claude-haiku-5-5'])
    await keys.addApiKey(pool, scope.ownerId, { provider: 'anthropic', apiKey: `sk-${randomBytes(12).toString('hex')}` }, {
      fetch: async () => Response.json({ data: [{ id: 'claude-haiku-5-5', max_input_tokens: 85_000,
        capabilities: { effort: { supported: true, high: { supported: true } } } }] }),
    })
    const { candidates } = await order.orderView(pool, scope, async () => [])
    const key = candidates.find(item => item.source.kind === 'api_key')
    assert.equal(key?.capabilities?.contextWindow, 85_000)
    assert.deepEqual(key?.capabilities?.efforts, ['high'])
    const subscription = candidates.find(item => item.source.kind === 'subscription')
    assert.equal(subscription?.credentialOwnerId, scope.ownerId)
    assert.equal(subscription?.capabilities?.contextWindow, undefined)
    assert.equal(requests.mock.callCount(), 0)
  })

  await t.test('display keeps each account’s model order but drops stale speed, effort and Daybreak offers', async () => {
    const scope = await person('order-display-accounts')
    const claude = await subscribe(scope, 'claude', ['shared', 'second'])
    const codex = await subscribe(scope, 'codex', ['second', 'shared'])
    await pool.query(`UPDATE byos_connections SET "modelCatalog"="modelCatalog" || $2::jsonb WHERE id=$1`,
      [claude, JSON.stringify({ fastSupport: { shared: true }, effortSupport: { shared: [] } })])
    await pool.query(`UPDATE byos_connections SET "modelCatalog"="modelCatalog" || $2::jsonb WHERE id=$1`,
      [codex, JSON.stringify({ ultrafastSupport: { shared: true }, prioritySupport: { second: true },
        effortSupport: { shared: ['high'] }, defaultEffort: { shared: 'high' }, daybreakSupport: { shared: ['red', 'blue'] } })])
    const read = async () => (await order.orderView(pool, scope, async () => [])).candidates
    const current = await read()
    assert.deepEqual(current.map(row => [row.provider, row.model, row.speedModes]), [
      ['claude', 'shared', ['fast']], ['claude', 'second', undefined],
      ['codex', 'second', ['fast']], ['codex', 'shared', ['ultrafast']],
    ])
    assert.deepEqual(current[0].capabilities, { efforts: [], effortSource: 'provider', speedModes: ['fast'], pro: false })
    assert.deepEqual(current[3].capabilities, { efforts: ['high'], effortSource: 'provider', defaultEffort: 'high', speedModes: ['ultrafast'], daybreak: 'blue', pro: false })
    await pool.query(`UPDATE byos_connections SET "modelCatalog"=jsonb_set("modelCatalog",'{revision}','0') WHERE id=$1`, [codex])
    const stale = await read()
    assert.deepEqual(stale.slice(0, 2), current.slice(0, 2))
    assert.deepEqual(stale.slice(2).map(row => row.model), ['second', 'shared'])
    for (const row of stale.slice(2)) {
      assert.equal(row.speedModes, undefined)
      assert.deepEqual(row.capabilities, { efforts: [], effortSource: 'none', speedModes: [], pro: false })
    }
  })

  for (const allowed of [false, true]) await t.test(`prompt order facts omit Settings-only counts, account labels and capabilities when personal credential use is ${allowed}`, async t => {
    const gateway = gatewayCatalog(t)
    const scope = await person('order-context-count')
    const prefix = randomUUID().slice(0, -9)
    const connections = [
      await subscribe(scope, 'claude', ['claude-haiku-5-5', 'second-model'], prefix + 'a12345678'),
      await subscribe(scope, 'codex', ['second-model'], prefix + 'b12345678'),
    ]
    const label = 'private-subscription@example.test'
    await pool.query('UPDATE byos_connections SET "accountLabel"=$1 WHERE "ownerId"=$2', [label, scope.ownerId])
    const key = await keys.addApiKey(pool, scope.ownerId, { provider: 'deepseek', name: 'Private account', apiKey: `sk-${randomBytes(12).toString('hex')}` }, {
      fetch: async () => Response.json({ data: [{ id: 'count-fixture', service_tiers: ['priority'] }] }),
    })
    await order.changeOrder(pool, scope, { kind: 'location', location: 'local' })
    await pool.query('INSERT INTO workspace_personal_policies ("workspaceId",subscriptions) VALUES ($1,$2)', [scope.workspaceId, allowed])
    type Statement = { sql: string; values: unknown[]; columns?: string[] }
    const failure = new Error('order query refused')
    const countRead = 'SELECT id::text AS id,"accountLabel" FROM byos_connections WHERE'
    const tracked = (statements: Statement[], failOn?: string) => ({ query: async (sql: string, values: unknown[] = []) => {
      const statement: Statement = { sql, values: structuredClone(values) }
      statements.push(statement)
      if (failOn && sql.includes(failOn)) throw failure
      const result = await pool.query(sql, values)
      statement.columns = result.fields.map(field => field.name)
      return result
    } }) as Pick<typeof pool, 'query'>
    const fullStatements: Statement[] = [], contextStatements: Statement[] = []
    const full = await order.orderView(tracked(fullStatements), scope, async () => [])
    const context = await order.orderView(tracked(contextStatements), scope, async () => [], 'context')
    const { location, preferredHarness, entries, candidates, cloudReady, cloudModels } = full
    assert.ok(candidates.every(candidate => candidate.capabilities), 'Settings receives populated route capabilities')
    for (const candidate of candidates) {
      assert.equal(candidate.accountLabel, candidate.source.kind === 'subscription'
        ? label + ' …' + candidate.source.connectionId.slice(-9) : 'Private account ····' + key.last4)
    }
    const promptCandidates = candidates.map(({ capabilities: _capabilities, speedModes: _speedModes, accountLabel: _label, workerCloudAvailable: _workerCloud, ...candidate }) => candidate)
    assert.ok(context.candidates.every(candidate => !Object.hasOwn(candidate, 'accountLabel')))
    assert.doesNotMatch(JSON.stringify(context), /private-subscription|Private account|····/)
    assert.deepEqual(context, { location, preferredHarness, entries, candidates: promptCandidates, cloudReady, cloudModels })
    // 团队权限 › 订阅与 API Key off (decision 2026-11-27-1740): the own key no longer serves here; connected subscriptions are still counted.
    assert.equal(full.credentials, connections.length + (allowed ? 1 : 0), 'the page counts connected subscriptions and the keys usable here')
    assert.equal(candidates.length > 0, allowed, 'off: no own subscription or key is a candidate here')
    assert.equal(Object.hasOwn(context, 'credentials'), false)
    const countStart = fullStatements.findIndex(row => row.sql.startsWith(countRead))
    // The connected-subscription count, the usable-key read and its switch read.
    const countReads = 3
    assert.ok(countStart >= 0)
    assert.deepEqual(fullStatements[countStart].values, [scope.ownerId])
    const catalogue = ({ sql }: Statement) => sql.includes('FROM byos_connections') && sql.includes('"modelCatalog"')
    for (const statements of [fullStatements, contextStatements]) {
      const reads = statements.filter(catalogue)
      assert.equal(reads.length, allowed ? 1 : 0, 'one catalogue read per connection set, none for an empty set')
      if (allowed) {
        const [ids, owner] = reads[0].values
        assert.ok(Array.isArray(ids))
        assert.deepEqual(ids.toSorted(), connections)
        assert.equal(owner, scope.ownerId)
        assert.match(reads[0].sql, /"ownerId"\s*=\s*\$2/)
        assert.ok(reads[0].columns?.includes('models'))
      }
    }
    assert.equal(fullStatements.length - contextStatements.length, countReads)
    assert.deepEqual(contextStatements.filter(row => !catalogue(row)), fullStatements.filter((row, i) => !catalogue(row) && (i < countStart || i >= countStart + countReads)),
      'every remaining SQL statement and scoped argument is unchanged')
    t.diagnostic(JSON.stringify({ kind: 'order_projection_pg_query_budget', allowed, full: fullStatements.length, context: contextStatements.length, saved: countReads }))
    if (allowed) {
      const flags = 'AS "effortSupport"'
      assert.ok(fullStatements.find(catalogue)?.columns?.includes('effortSupport'))
      assert.deepEqual(contextStatements.find(catalogue)?.columns, ['id', 'models'])
      const candidateStatements: Statement[] = []
      await order.orderCandidates(tracked(candidateStatements), scope)
      assert.deepEqual(candidateStatements.filter(catalogue), contextStatements.filter(catalogue), 'ordinary candidate reads only need provider order')
      await assert.rejects(order.orderView(tracked([], flags), scope, async () => []), error => error === failure)
      assert.deepEqual(candidates.find(row => row.source.kind === 'api_key')?.speedModes, ['fast'])
      assert.ok(context.entries.length)
      const attempts: Statement[] = []
      const withoutCount = tracked(attempts, countRead)
      await assert.rejects(order.orderView(withoutCount, scope, async () => []), error => error === failure)
      attempts.length = 0
      assert.deepEqual(await order.orderView(withoutCount, scope, async () => [], 'context'), context)
      assert.deepEqual(attempts, contextStatements, 'the prompt never attempts the failing count')
      for (const required of ['FROM byos_bindings', `"modelCatalog"->'models' AS models`, 'FROM byos_connections c']) {
        const reads: Statement[] = []
        await assert.rejects(order.orderView(tracked(reads, required), scope, async () => [], 'context'), error => error === failure, required)
        assert.equal(reads.some(row => row.sql.includes(countRead)), false)
      }
    }
    assert.equal(gateway.mock.callCount(), 0, 'neither projection loads Gateway metadata')
  })

  await t.test('prompt order facts offer only the owner\'s own subscription and freshly enforce its pause and epoch', async () => {
    const scope = await person('order-context-owner')
    const teammate = await person('order-context-teammate')
    const unrelated = await person('order-context-unrelated')
    const own = await subscribe(scope, 'claude', ['claude-haiku-5-5'])
    const theirs = await subscribe(teammate, 'claude', ['claude-haiku-5-5'])
    await order.changeOrder(pool, scope, { kind: 'location', location: 'local' })
    await order.changeOrder(pool, unrelated, { kind: 'location', location: 'local' })
    await pool.query('INSERT INTO mikka_workspace_members ("workspaceId","userId",name,email,role,status) VALUES ($1,$2,$2,$3,\'member\',\'active\')', [scope.workspaceId, teammate.ownerId, `${teammate.ownerId}@example.invalid`])
    const source = { kind: 'subscription' as const, connectionId: own }
    // An untouched list drops a paused subscription. A saved entry keeps its reason.
    await order.changeOrder(pool, scope, { kind: 'add', entries: [{ harness: 'claude_code', model: 'claude-haiku-5-5', source }] })
    const prompt = (checked = scope) => order.orderView(pool, checked, async () => [], 'context')
    const [mine, other] = await Promise.all([prompt(), prompt({ ...scope, ownerId: teammate.ownerId })])
    assert.deepEqual(mine.candidates.map(row => row.source), [source])
    assert.deepEqual(other.candidates.map(row => row.source), [{ kind: 'subscription', connectionId: theirs }])
    assert.deepEqual((await prompt(unrelated)).candidates, [], 'a different owner and workspace cannot inherit these facts')
    assert.equal(mine.entries[0].block?.reason, 'noDevice')
    for (const revoke of ['pause', 'epoch'] as const) {
      if (revoke === 'pause') await pool.query('UPDATE byos_connections SET paused=true WHERE id=$1', [own])
      else await pool.query('UPDATE byos_connections SET epoch=2 WHERE id=$1', [own])
      const revoked = await prompt()
      assert.deepEqual(revoked.candidates, [], `${revoke}: no prior projection bypasses a fresh refusal`)
      if (revoke === 'pause') {
        assert.equal(revoked.entries.find(row => row.id === mine.entries[0].id)?.block?.reason, 'paused')
        await pool.query('UPDATE byos_connections SET paused=false WHERE id=$1', [own])
      } else await pool.query('UPDATE byos_connections SET epoch=1 WHERE id=$1', [own])
      assert.deepEqual((await prompt()).candidates.map(row => row.source), [source], `${revoke}: a subsequent invocation is fresh rather than a cached refusal`)
    }
  })

  await t.test('a new Bot inherits only its owner’s run location and effort in this workspace', async () => {
    const scope = await person('order-run-defaults')
    await order.changeOrder(pool, scope, { kind: 'location', location: 'local' })
    await order.changeOrder(pool, scope, { kind: 'effort', effort: 'high' })
    assert.deepEqual(await order.personalRunDefaults(pool, scope), { location: 'local', effort: 'high' })
    for (const other of [{ ...scope, ownerId: randomUUID() }, { ...scope, workspaceId: randomUUID() }]) {
      assert.deepEqual(await order.personalRunDefaults(pool, other), { location: 'cloud', effort: 'medium' })
    }

    // Exercise an unknown stored effort without changing the live table's CHECK.
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query('CREATE TEMP TABLE model_order_settings (LIKE public.model_order_settings INCLUDING DEFAULTS) ON COMMIT DROP')
      await client.query(`INSERT INTO pg_temp.model_order_settings ("ownerId","workspaceId",location,"defaultEffort")
        VALUES ($1,$2,'local','ludicrous')`, [scope.ownerId, scope.workspaceId])
      assert.deepEqual(await order.personalRunDefaults(client, scope), { location: 'local', effort: 'medium' })
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  })

  await t.test('credential ownership and revision admission stay separate from device runtime support', async () => {
    const scope = await person('order-account-catalogue')
    const own = await subscribe(scope, 'claude', ['claude-sonnet-5-5', 'claude-sonnet-5'])
    const other = await person('order-other-catalogue')
    const foreign = await subscribe(other, 'claude', ['claude-sonnet-5'])
    const local = await device(scope.ownerId, [{ harness: 'claude_code', installed: true, models: ['sonnet'], subscriptionModelCatalogue: true }])
    const { deviceSupport } = await import('../lib/model-order-plan')
    const entry = { id: 'historical', harness: 'claude_code' as const, model: 'claude-sonnet-5', source: { kind: 'subscription' as const, connectionId: own } }
    let report = (await order.poolDevices(pool, scope.ownerId)).find(row => row.id === local.id)!
    assert.equal(deviceSupport(report, entry), 'ready')
    assert.equal((await order.orderCandidates(pool, scope)).some(item => item.source.kind === 'subscription' && item.source.connectionId === foreign), false, 'a device does not grant another owner’s catalogue')
    assert.equal(deviceSupport({ ...report, harnesses: report.harnesses.map(info => ({ ...info, subscriptionModelCatalogue: undefined })) }, entry), 'ready')
    await pool.query('UPDATE byos_connections SET epoch=epoch+1 WHERE id=$1', [own])
    report = (await order.poolDevices(pool, scope.ownerId)).find(row => row.id === local.id)!
    assert.equal(deviceSupport(report, entry), 'ready', 'device readiness does not admit the stale credential')
    assert.equal((await order.orderCandidates(pool, scope)).some(item => item.source.kind === 'subscription' && item.source.connectionId === own), false, 'stale credential bindings still grant nothing')
  })

  await t.test('a new binding can dispatch before Settings is opened: probe null/stale quota once, and keep paid keys out after a failed check', async t => {
    const scope = await person('order-first-dispatch')
    const ctx = { ...scope, botId: null }
    const connection = await subscribe(scope, 'claude', ['claude-opus-5-5', 'claude-sonnet-5-5'])
    const mac = await device(scope.ownerId, [{ harness: 'claude_code', installed: true, models: ['claude-opus-5-5', 'claude-sonnet-5-5'] }])
    await pool.query('UPDATE byos_connections SET quota=NULL WHERE id=$1', [connection])
    let probes = 0
    const refreshQuota = async (checked: { ownerId: string; workspaceId: string }, id: string) => {
      assert.deepEqual(checked, ctx)
      assert.equal(id, connection)
      probes++
      await pool.query('UPDATE byos_connections SET quota=$2 WHERE id=$1 AND "ownerId"=$3', [id, allowance('claude'), scope.ownerId])
    }
    const first = await resolveModelDispatch(pool, { ...scope, botId: null }, undefined, undefined, undefined, { refreshQuota })
    assert.deepEqual(first.kind === 'device' && [first.deviceId, first.model], [mac.id, 'claude-opus-5-5'])
    assert.equal(probes, 1)
    const candidates = await order.orderCandidates(pool, scope)
    const entries = candidates.map((candidate, at) => ({ ...candidate, id: String(at) }))
    const trace = t.mock.method(pool, 'query')
    const reads = () => trace.mock.calls.filter(call => call.arguments[0].includes('FROM byos_connections c')).length
    await order.credentialStates(pool, ctx, entries, candidates, undefined, { refresh: refreshQuota })
    assert.equal(reads(), 1, 'fresh allowance needs only one connection read')
    trace.mock.resetCalls()
    await pool.query(`UPDATE byos_connections SET quota=jsonb_set(quota,'{observedAt}',to_jsonb((now()-interval '61 seconds')::text)) WHERE id=$1`, [connection])
    const states = await order.credentialStates(pool, ctx, entries, candidates, undefined, { refresh: refreshQuota })
    assert.equal(reads(), 2, 'a provider refresh needs the current connection after the probe')
    trace.mock.restore()
    assert.equal(probes, 2, 'two model entries refresh their one connection once')
    assert.ok([...states.values()].every(state => state.credential.usable))
    const key = await keys.addApiKey(pool, scope.ownerId, { provider: 'deepseek', apiKey: `sk-${randomBytes(12).toString('hex')}` }, { fetch: (async () => Response.json({ data: [{ id: 'key-fallback' }] })) as unknown as typeof fetch })
    await order.changeOrder(pool, scope, { kind: 'add', entries: [{ harness: 'claude_code', model: 'key-fallback', source: { kind: 'api_key', keyId: key.id } }] })
    await pool.query('UPDATE byos_connections SET quota=NULL WHERE id=$1', [connection])
    const { initialBotKey } = await import('../lib/points-fallback')
    assert.equal(await initialBotKey(pool, scope), null, 'an unconfirmed subscription cannot silently select the later key')
    const failed = await resolveModelDispatch(pool, { ...scope, botId: null }, undefined, undefined, undefined, { refreshQuota: async () => { probes++; throw new Error('fixture unavailable') } })
    assert.deepEqual([failed.kind, failed.kind === 'none' && failed.reason], ['none', 'checking'])
    assert.equal(probes, 3)
    assert.equal((await order.orderView(pool, scope)).entries[0].block?.reason, 'checking')
    const checked = await order.checkOrderQuota(pool, scope, connection, async (checkedScope, id) => {
      assert.deepEqual(checkedScope, scope)
      assert.equal(id, connection)
      await pool.query('UPDATE byos_connections SET quota=$2 WHERE id=$1', [id, allowance('claude')])
    })
    assert.equal(checked.entries[0].block, null, 'the explicit retry persists new allowance and returns the same real readiness projection')
    await pool.query('UPDATE byos_connections SET quota=NULL WHERE id=$1', [connection])
    const revoked = await order.credentialStates(pool, scope, entries, candidates, undefined, { refresh: async () => {
      await pool.query('UPDATE byos_connections SET paused=true,quota=$2 WHERE id=$1', [connection, allowance('claude')])
      throw new Error('fixture response lost')
    } })
    assert.ok([...revoked.values()].every(state => !state.credential.usable && state.credential.reason === 'paused'), 'a pause during the provider read wins over its new quota')
    const stranger = await person('order-probe-stranger')
    const foreign = await subscribe(stranger, 'claude', ['claude-opus-5-5'])
    const forged = { id: 'foreign', harness: 'claude_code' as const, model: 'claude-opus-5-5', source: { kind: 'subscription' as const, connectionId: foreign } }
    const denied = await order.credentialStates(pool, scope, [forged], await order.orderCandidates(pool, stranger), undefined, { probe: 'always', refresh: async () => { probes++ } })
    assert.equal(probes, 3, 'even a forced probe cannot refresh another owner’s subscription')
    assert.deepEqual(denied.get(forged.id)?.credential, { usable: false, reason: 'missing' })
    await assert.rejects(order.checkOrderQuota(pool, scope, foreign, async () => { throw new Error('foreign retry reached quota probe') }), { code: 'executionAccountUnavailable' })
  })

  await t.test('subscription refresh returns the authorized model count and follows reported order and opt-outs', async t => {
    const { createRequestScope, runRequestScope } = await import('../apps/api/src/context')
    const { actAs } = await import('../lib/acting-user')
    const { refreshSubscriptionModels } = await import('../app/actions/model-order')
    const { changeEnabledModels } = await import('../lib/enabled-models')
    const scope = await person('order-refresh')
    const id = await subscribe(scope, 'codex', [])
    let reported: string[]
    t.mock.module(new URL('../lib/subscription-runtime.ts', import.meta.url).href, { namedExports: {
      subscriptionRuntime: () => ({ models: async () => reported.map(id => ({ id })) }),
    } })
    const refresh = async (models: string[]) => {
      reported = models
      const request = createRequestScope(new Request('http://localhost/mikka/api/rpc'))
      try {
        const result = await runRequestScope(request, () => actAs(scope.ownerId, () => refreshSubscriptionModels(id, scope.workspaceId)))
        assert.equal(result.error, undefined)
        return { count: result.models, entries: result.view.entries.map(entry => entry.model) }
      } finally { await request.after.finish() }
    }
    assert.deepEqual(await refresh(['first', 'second', 'first', 'unknown-tier']), { count: 3, entries: ['first'] })
    assert.deepEqual(await refresh(['unknown-tier', 'second', 'first']), { count: 3, entries: ['unknown-tier'] })
    await changeEnabledModels(pool, scope, id, { kind: 'model', modelId: 'unknown-tier', enabled: false })
    assert.deepEqual(await refresh(['unknown-tier', 'first']), { count: 1, entries: ['first'] })
    assert.deepEqual(await refresh(['unknown-tier']), { count: 0, entries: [] }, 'a stale binding offers no model')
    await subscribe(scope, 'claude', ['unknown-tier'])
    assert.deepEqual(await refresh(['unknown-tier']), { count: 0, entries: ['unknown-tier'] }, 'another account cannot increase the count')
    await pool.query('INSERT INTO workspace_personal_policies ("workspaceId",subscriptions) VALUES ($1,false)', [scope.workspaceId])
    assert.deepEqual(await refresh(['first', 'second']), { count: 0, entries: [] })
  })

  await t.test('search refreshes missing capabilities and rechecks the saved binding without listing other models', async () => {
    const { SubscriptionService } = await import('../lib/subscription-service')
    const scope = await person('order-search')
    const connection = await subscribe(scope, 'claude', ['searchable'])
    const { rows: [binding] } = await pool.query('SELECT id AS "bindingId","consumerId" FROM byos_bindings WHERE "connectionId"=$1', [connection])
    const worker = { call: async () => [{ id: 'searchable', name: 'Searchable', webSearchSupported: true }] }
    const service = new SubscriptionService(new SubscriptionRepository(pool), () => worker as never, { ready: () => true, nativeIsolation: 'none' })
    const search = () => service.modelSearchBackend({ ...scope, ...binding, execution: 'model' }, true)
    const cold = await measured(search)
    const cached = await measured(search)
    assert.equal(cold.value, 'anthropic')
    assert.equal(cached.value, 'anthropic')
    assert.equal(cached.statements, 1)
    assert.ok(cold.statements <= 10, `search refresh issued ${cold.statements} statements`)
  })

  await t.test('an untouched list is each Agent\'s default, with no extra models, whatever the old routing column says; nothing is stored', async () => {
    const scope = await person('order-default')
    const claude = await subscribe(scope, 'claude', ['acct-sonnet-a', 'acct-opus-a'])
    await subscribe(scope, 'codex', ['acct-codex-top', 'acct-codex-next'])
    // A later binding for the second Claude model interleaves the two accounts.
    await pool.query(`UPDATE byos_bindings SET "createdAt"=now() + interval '1 second' WHERE "connectionId"=$1 AND "modelId"=$2`, [claude, 'acct-opus-a'])
    const view = await order.orderView(pool, scope)
    assert.equal(view.customized, false)
    // Decision 2026-11-15-1630: no lighter models are added for automatic routing.
    assert.deepEqual(view.entries.map(entry => [entry.harness, entry.model]), [['claude_code', 'acct-sonnet-a'], ['codex', 'acct-codex-top']])
    assert.deepEqual(view.entries[0].source, { kind: 'subscription', connectionId: claude })
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM model_order_entries WHERE "ownerId"=$1', [scope.ownerId])).rows[0].n, 0)
    assert.equal(view.candidates.length, 4)
    for (const enabled of [false, true]) {
      await order.changeOrder(pool, scope, { kind: 'autoRouting', enabled })
      assert.deepEqual((await order.readOrder(pool, scope)).entries, view.entries.map(({ id, harness, model, source }) => ({ id, harness, model, source })), 'the retired switch changes nothing')
    }
    const noOpus = await person('order-default-per-agent')
    await subscribe(noOpus, 'claude', ['acct-sonnet-only', 'acct-haiku-only'])
    await subscribe(noOpus, 'codex', ['acct-codex-only'])
    assert.deepEqual((await order.readOrder(pool, noOpus)).entries.map(entry => [entry.harness, entry.model]), [['claude_code', 'acct-sonnet-only'], ['codex', 'acct-codex-only']])
    // Only a ChatGPT subscription: its Codex model.
    const chatgptOnly = await person('order-default-chatgpt')
    const codex = await subscribe(chatgptOnly, 'codex', ['acct-codex-top', 'acct-codex-next'])
    await device(chatgptOnly.ownerId, [{ harness: 'codex', installed: true }])
    await pool.query('UPDATE byos_connections SET quota=NULL WHERE id=$1', [codex])
    const checking = await order.orderView(pool, chatgptOnly)
    assert.deepEqual(checking.entries.map(entry => [entry.harness, entry.model]), [['codex', 'acct-codex-top']])
    assert.equal(checking.places.devices[0].stage, 'ready', 'a pending quota check does not uninstall the selected Agent')
    // Only a DeepSeek key: DeepSeek's first reported model, on the key.
    const deepseekOnly = await person('order-default-deepseek')
    const key = await keys.addApiKey(pool, deepseekOnly.ownerId, { provider: 'deepseek', apiKey: `sk-${randomBytes(12).toString('hex')}` }, { fetch: (async () => Response.json({ data: [{ id: 'key-deepseek-first' }, { id: 'key-deepseek-second' }] })) as unknown as typeof fetch })
    const deepseekView = await order.orderView(pool, deepseekOnly)
    assert.deepEqual(deepseekView.entries.map(entry => [entry.model, entry.source]), [['key-deepseek-first', { kind: 'api_key', keyId: key.id }]])
  })

  await t.test('Bot retains the saved source during a hosted policy outage', async t => {
    const { botModelPreference, resolveBotModelChoice } = await import('../lib/bot-model-choice')
    const { creditsOptionId } = await import('../lib/bot-model-menu-view')
    const { ExecutionSettings } = await import('../lib/execution-settings')
    const { SELF_HOSTED_DEFAULT_CATALOG_ID } = await import('../lib/model-gateway/config')
    const gateway = gatewayCatalog(t, [creditsModel, SELF_HOSTED_DEFAULT_CATALOG_ID])
    const scope = await person('order-choice')
    const { botId } = await coordinatorBot(scope.ownerId, scope.workspaceId, { backfill: false })
    // Shadow the policy relation only in this session. A missing toggle alone defaults to enabled.
    const db = new Pool({ connectionString: dbUrl, max: 1, idleTimeoutMillis: 0 })
    t.after(() => db.end())
    const settings = new ExecutionSettings(db)
    const choose = (rows?: Awaited<ReturnType<typeof settings.chatModels>>) => resolveBotModelChoice(db, settings, scope, botId, undefined, { rows })
    await db.query('CREATE TEMP TABLE "user" ()')
    for (const edition of ['community', 'cloud']) {
      process.env.MIKKA_EDITION = edition
      assert.deepEqual(await choose(), { kind: 'none', chosen: false })
    }
    const key = await keys.addApiKey(pool, scope.ownerId, { provider: 'deepseek', apiKey: randomUUID() },
      { fetch: async () => Response.json({ data: [{ id: 'key-choice' }] }) })
    const [authorized] = await keys.usableApiKeys(pool, scope.ownerId, scope.workspaceId)
    assert.equal(authorized.id, key.id)
    const keyChoice = { kind: 'apiKey', key: authorized, model: 'key-choice' }
    const before = await botModelPreference(pool, scope, botId)
    assert.deepEqual(await choose(), { ...keyChoice, chosen: false })
    // Reservation may read an empty catalogue just before a new connection becomes available.
    const empty = await settings.chatModels(scope)
    assert.deepEqual(empty, [])
    const first = await subscribe(scope, 'claude', ['default-seat'])
    const preferred = await subscribe(scope, 'codex', ['preferred-seat'])
    const { entries } = await order.readOrder(pool, scope)
    await order.changeOrder(pool, scope, { kind: 'reorder', ids: entries.map(entry => entry.id).reverse() })
    const bindings = await settings.chatModels(scope)
    const ordered = bindings.find(row => row.connectionId === preferred)!
    assert.deepEqual(await choose(empty), { kind: 'none', chosen: false })
    assert.deepEqual(await choose(), { kind: 'subscription', binding: bindings.find(row => row.connectionId === first), chosen: false })
    assert.deepEqual(await botModelPreference(pool, scope, botId), before)

    await keys.setBotApiKeyChoice(pool, scope, botId, key.id, keyChoice.model)
    assert.deepEqual(await choose(), { ...keyChoice, chosen: true })
    await pool.query(`UPDATE model_api_keys SET models='[]' WHERE id=$1`, [key.id])
    assert.deepEqual(await choose(), { kind: 'none', chosen: true })
    assert.deepEqual((await botModelPreference(pool, scope, botId)).key, { keyId: key.id, model: keyChoice.model })
    await settings.setBotModel(scope, botId, ordered.bindingId)
    const saved = await botModelPreference(pool, scope, botId)
    assert.deepEqual(await choose(), { kind: 'subscription', binding: { ...ordered, bindingId: saved.selected, consumerId: botId }, chosen: true })
    assert.equal(gateway.mock.callCount(), 0)

    // Save through the healthy session, then resolve where the credits policy cannot be read.
    await new ExecutionSettings(pool).setBotModel(scope, botId, creditsOptionId(creditsModel))
    await assert.rejects(choose(), { code: '42703' })
    await db.query('DROP TABLE IF EXISTS pg_temp."user"; CREATE TEMP TABLE byos_bindings (id uuid, "ownerId" text); CREATE TEMP TABLE model_api_keys ()')
    await pool.query(`INSERT INTO workspace_credit_grants (id,"workspaceId",bucket,points,reason,"externalId") VALUES ($1,$2,'purchased',100,'pack',$3)`, [randomUUID(), scope.workspaceId, `points-${randomUUID()}`])
    assert.partialDeepStrictEqual(await choose(), { kind: 'hosted', model: { id: creditsModel }, chosen: true })
    await pool.query('UPDATE "user" SET "hostedModelEnabled"=false WHERE id=$1', [scope.ownerId])
    assert.deepEqual(await choose(), { kind: 'none', chosen: true })
    await assert.rejects(settings.setBotModel(scope, botId, creditsOptionId(creditsModel)), { code: 'executionModelUnknown' })
  })

  await t.test('a saved credits model stays blocked without points even if alternate accounts have quota', async t => {
    const { hostedPointsRefusal, initialBotKey, hostedPointsHere } = await import('../lib/points-fallback')
    const scope = await person('order-points')
    const { botId } = await coordinatorBot(scope.ownerId, scope.workspaceId, { backfill: false })
    const { ExecutionSettings } = await import('../lib/execution-settings')
    const { creditsOptionId } = await import('../lib/bot-model-menu-view')
    gatewayCatalog(t, [creditsModel])
    await new ExecutionSettings(pool).setBotModel(scope, botId, creditsOptionId(creditsModel))
    const freeze = () => freezeBotModel({ ...scope, botId }, dependencies)
    // A new workspace with nothing bought: no trial (decision 2026-11-15-1900), refused for points at once.
    assert.equal(await hostedPointsRefusal(scope.workspaceId), 'points_exhausted')
    assert.deepEqual(await hostedPointsHere(scope.workspaceId), { points: 0 }, 'nothing to spend on Mikka 额度')
    assert.equal(await initialBotKey(pool, scope), null, 'nothing else to run on')
    await assert.rejects(freeze(), { code: 'threadModelUnavailable', params: { reason: 'points_exhausted' } })
    const claude = await subscribe(scope, 'claude', ['acct-opus-p'])
    const key = await keys.addApiKey(pool, scope.ownerId, { provider: 'deepseek', apiKey: `sk-${randomBytes(12).toString('hex')}` }, { fetch: (async () => Response.json({ data: [{ id: 'key-deepseek-p' }] })) as unknown as typeof fetch })
    assert.equal(await initialBotKey(pool, scope), null)
    await assert.rejects(freeze(), { code: 'threadModelUnavailable' })
    await pool.query('UPDATE byos_connections SET quota=$2 WHERE id=$1', [claude, allowance('claude', 1)])
    // The subscription supplies this Agent's default. No key has been added to the list.
    assert.equal(await initialBotKey(pool, scope), null, 'a key not in 优先使用的模型 is never used')
    const candidate = (await order.orderView(pool, scope)).candidates.find(item => item.source.kind === 'api_key')!
    await order.changeOrder(pool, scope, { kind: 'add', entries: [{ harness: candidate.harness, model: candidate.model, source: candidate.source }] })
    assert.deepEqual(await initialBotKey(pool, scope), { keyId: key.id, model: 'key-deepseek-p' })
    await assert.rejects(freeze(), { code: 'threadModelUnavailable' })
    const keyEntry = (await order.orderView(pool, scope)).entries.find(entry => entry.source.kind === 'api_key')!
    await order.changeOrder(pool, scope, { kind: 'remove', id: keyEntry.id })
    assert.equal(await initialBotKey(pool, scope), null)
    // After a top-up the same account becomes usable again.
    await pool.query(`INSERT INTO workspace_credit_grants (id,"workspaceId",bucket,points,reason,"externalId") VALUES ($1,$2,'purchased',100,'pack',$3)`, [randomUUID(), scope.workspaceId, `points-${randomUUID()}`])
    assert.equal(await hostedPointsRefusal(scope.workspaceId), null)
    assert.deepEqual(await hostedPointsHere(scope.workspaceId), { points: 100 }, 'the menu shows what this workspace can spend')
    const restored = await freeze()
    assert.deepEqual([restored.model, restored.modelSelection], [creditsModel, undefined], 'the durable choice survived exhausted credits')
  })

  await t.test('edits: the first change stores what was shown; adds must be candidates; reorder, remove and 运行位置 save', async () => {
    const scope = await person('order-edit')
    const measureEdit = async (change: OrderChange) => {
      let entryInserts = 0
      const { statements } = await measured(() => order.changeOrder(pool, scope, change), sql => {
        if (/\bINSERT\s+INTO\s+"?model_order_entries\b/i.test(sql)) entryInserts++
      })
      return { entryInserts, statements }
    }
    const claude = await subscribe(scope, 'claude', ['acct-opus-b', 'acct-sonnet-b'])
    const before = await order.orderView(pool, scope)
    await order.changeOrder(pool, scope, { kind: 'add', entries: [{ harness: 'claude_code', model: 'acct-sonnet-b', source: { kind: 'subscription', connectionId: claude } }] })
    let view = await order.orderView(pool, scope)
    assert.equal(view.customized, true)
    assert.deepEqual(view.entries.map(entry => entry.model), ['acct-opus-b', 'acct-sonnet-b'])
    assert.notEqual(view.entries[0].id, before.entries[0].id, 'stored under a real id')
    await assert.rejects(order.changeOrder(pool, scope, { kind: 'add', entries: [{ harness: 'claude_code', model: 'never-reported', source: { kind: 'subscription', connectionId: claude } }] }), { code: 'executionModelUnknown' })
    await assert.rejects(order.changeOrder(pool, scope, { kind: 'add', entries: [{ harness: 'codex', model: 'acct-opus-b', source: { kind: 'subscription', connectionId: claude } }] }), { code: 'executionModelUnknown' }, 'the same model under another Agent is not a candidate')
    const ids = [view.entries[1].id, view.entries[0].id]
    const reorder = await measureEdit({ kind: 'reorder', ids })
    // BEGIN, scope lock, settings and list reads, DELETE, settings upsert and COMMIT, plus one insert for a nonempty list.
    assert.equal(reorder.entryInserts, 1, 'both entries are written in one statement')
    assert.ok(reorder.statements <= 8, `reordering a saved list took ${reorder.statements} statements`)
    view = await order.orderView(pool, scope)
    assert.deepEqual(view.entries.map(entry => entry.id), ids)
    assert.deepEqual(view.entries.map(entry => entry.model), ['acct-sonnet-b', 'acct-opus-b'])
    await assert.rejects(order.changeOrder(pool, scope, { kind: 'reorder', ids: [view.entries[0].id] }), { code: 'executionRuleOrderInvalid' })
    await order.changeOrder(pool, scope, { kind: 'remove', id: view.entries[0].id })
    const last = (await order.orderView(pool, scope)).entries[0]
    const empty = await measureEdit({ kind: 'remove', id: last.id })
    assert.equal(empty.entryInserts, 0, 'an empty list needs no entry insert')
    assert.ok(empty.statements <= 7, `emptying a saved list took ${empty.statements} statements`)
    view = await order.orderView(pool, scope)
    assert.deepEqual([view.entries, view.customized], [[], true], 'an emptied list stays empty')
    // 云端 is the default (decision 2026-11-02-2330); 本地 is stored.
    assert.equal(view.location, 'cloud')
    await order.changeOrder(pool, scope, { kind: 'location', location: 'local' })
    assert.equal((await order.orderView(pool, scope)).location, 'local')
    // Another person's list is their own.
    const other = await person('order-other')
    assert.equal((await order.orderView(pool, other)).location, 'cloud')
  })

  await t.test('dispatch: the first model a device that takes part reported; then the next; a thread\'s own model first; nothing says why', async () => {
    const scope = await person('order-dispatch')
    await order.changeOrder(pool, scope, { kind: 'location', location: 'local' })
    const claude = await subscribe(scope, 'claude', ['acct-opus-c', 'acct-sonnet-c'])
    const ctx = { ...scope, botId: null }
    // No computer connected yet: no device can run it, and the card says so.
    const empty = await resolveModelDispatch(pool, ctx)
    assert.deepEqual([empty.kind === 'none' && empty.reason, empty.kind === 'none' && empty.card.description], ['noDevice', '还没有连接电脑'])
    const off = await device(scope.ownerId, [{ harness: 'claude_code', installed: true, modelSlots: [{ slot: 'top', model: 'acct-opus-c', name: 'Top' }] }], false)
    assert.equal((await resolveModelDispatch(pool, ctx)).kind, 'none', '参与调度 off: never picked')
    const mac = await device(scope.ownerId, [{ harness: 'claude_code', installed: true, modelSlots: [{ slot: 'top', model: 'acct-opus-c', name: 'Top' }, { slot: 'mid', model: 'acct-sonnet-c', name: 'Mid' }] }])
    const first = await resolveModelDispatch(pool, ctx)
    assert.deepEqual(first.kind === 'device' && [first.deviceId, first.agentId, first.model], [mac.id, mac.agents.claude_code, 'acct-opus-c'])
    assert.notEqual(first.kind === 'device' && first.deviceId, off.id)
    // The run's subscription is the entry's: the Agent's latest binding is that account and model.
    const bound = (await pool.query('SELECT id,"connectionId"::text AS c,"modelId" FROM byos_bindings WHERE "consumerId"=$1 ORDER BY "createdAt" DESC LIMIT 1', [mac.agents.claude_code])).rows[0]
    assert.deepEqual([bound.c, bound.modelId], [claude, 'acct-opus-c'])
    assert.equal(first.kind === 'device' && first.subscriptionBindingId, bound.id, 'dispatch carries the exact binding, independently of its CLI model slot')
    // Switching back and forth reuses one row per account, revision and model; the last one asked is the latest.
    const agentBindings = async () => (await pool.query<{ modelId: string }>('SELECT "modelId" FROM byos_bindings WHERE "consumerId"=$1 ORDER BY "createdAt" DESC,id DESC', [mac.agents.claude_code])).rows.map(row => row.modelId)
    for (const model of ['acct-sonnet-c', 'acct-opus-c', 'acct-sonnet-c', 'acct-opus-c']) await bindAgentToConnection(pool, scope, mac.agents.claude_code, 'claude_code', claude, model)
    assert.deepEqual(await agentBindings(), ['acct-opus-c', 'acct-sonnet-c'])
    // A reconnect is a new revision: a new row, the old one left as it was for runs frozen on it.
    await pool.query('UPDATE byos_connections SET epoch=epoch+1 WHERE id=$1', [claude])
    await bindAgentToConnection(pool, scope, mac.agents.claude_code, 'claude_code', claude, 'acct-opus-c')
    const revisions = (await pool.query<{ r: string }>('SELECT "connectionRevision"::text AS r FROM byos_bindings WHERE "consumerId"=$1 AND "modelId"=$2 ORDER BY "createdAt" DESC', [mac.agents.claude_code, 'acct-opus-c'])).rows.map(row => Number(row.r))
    assert.deepEqual([revisions.length, revisions[0] - revisions[1]], [2, 1])
    await pool.query('UPDATE byos_connections SET epoch=epoch-1 WHERE id=$1', [claude])
    // Used up: the next allowed model.
    await order.changeOrder(pool, scope, { kind: 'add', entries: [{ harness: 'claude_code', model: 'acct-sonnet-c', source: { kind: 'subscription', connectionId: claude } }] })
    await pool.query('UPDATE byos_connections SET quota=$2 WHERE id=$1', [claude, allowance('claude', 1)])
    const spent = await resolveModelDispatch(pool, ctx)
    assert.deepEqual([spent.kind, spent.kind === 'none' && spent.reason], ['none', 'unavailable'], 'one account for both: both used up')
    await pool.query('UPDATE byos_connections SET quota=NULL WHERE id=$1', [claude])
    // The subscription switched off (启用 off): its models read 订阅已停用 and nothing runs on them.
    await pool.query('UPDATE byos_connections SET paused=true WHERE id=$1', [claude])
    assert.deepEqual((await order.orderView(pool, scope)).entries.map(entry => entry.block?.reason), ['paused', 'paused'])
    assert.equal((await resolveModelDispatch(pool, ctx)).kind, 'none')
    await pool.query('UPDATE byos_connections SET paused=false WHERE id=$1', [claude])
    await pool.query('UPDATE byos_connections SET quota=$2 WHERE id=$1', [claude, allowance('claude')])
    // A key model on Claude Code: any installed Claude Code runs it.
    const key = await keys.addApiKey(pool, scope.ownerId, { provider: 'deepseek', apiKey: `sk-${randomBytes(12).toString('hex')}` }, { fetch: (async () => Response.json({ data: [{ id: 'key-model-c' }] })) as unknown as typeof fetch })
    // The thread's own model goes first.
    const picked = await resolveModelDispatch(pool, ctx, { harness: 'claude_code', model: 'key-model-c' })
    assert.deepEqual(picked.kind === 'device' && [picked.model, picked.entry.source], ['key-model-c', { kind: 'api_key', keyId: key.id }])
    // An entry that names its key runs on that key, not on the first key that lists the model too.
    const second = await keys.addApiKey(pool, scope.ownerId, { provider: 'custom', name: 'Gateway', baseUrl: 'https://gateway.example.com/v1', protocol: 'anthropic', apiKey: `sk-${randomBytes(12).toString('hex')}`, models: ['key-model-c', 'acct-sonnet-c'] },
      { fetch: (async () => Response.json({ data: [] })) as unknown as typeof fetch, resolve: async () => ['93.184.216.34'] })
    assert.notEqual(second.id, key.id)
    const { runCredentialSource } = await import('../lib/run-credential-source')
    const source = (keyId?: string, model = 'key-model-c') => runCredentialSource(pool, { ...scope, harness: 'claude_code', model, keyId, subscription: null })
    assert.equal((await source(second.id)).apiKey?.keyId, second.id)
    assert.equal((await source()).apiKey?.keyId, key.id, 'no key named: the first that lists it')
    assert.deepEqual(await source(randomUUID()), { subscription: null }, 'another key cannot replace a named key')
    assert.deepEqual(await source(key.id, 'deepseek/key-model-c'), { subscription: null }, 'a named key cannot substitute a preset alias')
    assert.equal((await source(second.id, 'acct-sonnet-c')).apiKey?.keyId, second.id)
    assert.deepEqual(await runCredentialSource(pool, { ...scope, harness: 'claude_code', model: 'acct-sonnet-c', subscription: null,
      selection: { modelDispatch: { location: 'local', mode: 'picked', entry: { id: randomUUID(), harness: 'claude_code',
        model: 'acct-sonnet-c', source: { kind: 'local_cli' } } } } }), { subscription: null }, 'an explicitly selected local CLI ignores a matching key and subscription')
    await keys.removeApiKey(pool, scope.ownerId, second.id)
    const named = await resolveModelDispatch(pool, ctx, { harness: 'claude_code', model: 'acct-sonnet-c' })
    assert.equal(named.kind === 'device' && named.model, 'acct-sonnet-c')
    // The thread's model is the only one tried; it never falls back to the list, which has a model that runs (opus).
    const notOffered = await resolveModelDispatch(pool, ctx, { harness: 'codex', model: 'acct-opus-c' })
    assert.deepEqual([notOffered.kind, notOffered.kind === 'none' && notOffered.reason, notOffered.kind === 'none' && notOffered.card.description], ['none', 'notOffered', '没有订阅或 Key 能用 Codex 跑 acct-opus-c'])
    // Only the Agent named (「派给 Codex」): the DeepSeek key speaks the OpenAI protocol too, so it offers its model on Codex
    // (decision 2026-11-02-1620); no computer here has Codex, so the card says so for that model.
    const noCodex = await resolveModelDispatch(pool, ctx, { harness: 'codex' })
    assert.deepEqual([noCodex.kind === 'none' && noCodex.reason, noCodex.kind === 'none' && noCodex.card.description], ['pickedNoDevice', '没有电脑能用 Codex 跑 key-model-c'])
    // With only a Claude subscription nothing offers Codex at all, so the card names the Agent alone.
    const claudeOnlyPerson = await person('order-dispatch-claude-only')
    await subscribe(claudeOnlyPerson, 'claude', ['acct-opus-d'])
    const nothingOnCodex = await resolveModelDispatch(pool, { ...claudeOnlyPerson, botId: null }, { harness: 'codex' })
    assert.deepEqual([nothingOnCodex.kind === 'none' && nothingOnCodex.reason, nothingOnCodex.kind === 'none' && nothingOnCodex.card.description], ['notOffered', '没有订阅或 Key 能用 Codex'])
    // Only Claude Code named: its first model in the list, the same one the list would run.
    const claudeOnly = await resolveModelDispatch(pool, ctx, { harness: 'claude_code' })
    assert.equal(claudeOnly.kind === 'device' && claudeOnly.entry.harness, 'claude_code')
    const byList = await resolveModelDispatch(pool, ctx)
    assert.equal(claudeOnly.kind === 'device' && claudeOnly.model, byList.kind === 'device' && byList.model)
    await subscribe(scope, 'codex', ['acct-codex-z'])
    // Codex connected but not in the list: its first offered model, and the card says what keeps it from running.
    const codexOnly = await resolveModelDispatch(pool, ctx, { harness: 'codex' })
    assert.deepEqual([codexOnly.kind === 'none' && codexOnly.reason, codexOnly.kind === 'none' && codexOnly.card.description], ['pickedNoDevice', '没有电脑能用 Codex 跑 acct-codex-z'])
    const noComputer = await resolveModelDispatch(pool, ctx, { harness: 'codex', model: 'acct-codex-z' })
    assert.deepEqual([noComputer.kind === 'none' && noComputer.reason, noComputer.kind === 'none' && noComputer.card.description, noComputer.kind === 'none' && noComputer.card.options.map(option => option.action)],
      ['pickedNoDevice', '没有电脑能用 Codex 跑 acct-codex-z', ['connectServer', 'modelSettings']])
    await pool.query('UPDATE byos_connections SET paused=true WHERE id=$1', [claude])
    const paused = await resolveModelDispatch(pool, ctx, { harness: 'claude_code', model: 'acct-sonnet-c' })
    assert.deepEqual([paused.kind === 'none' && paused.reason, paused.kind === 'none' && paused.card.description], ['pickedUnavailable', 'Claude Code 的 acct-sonnet-c 暂时不可用'])
    await pool.query('UPDATE byos_connections SET paused=false WHERE id=$1', [claude])
    // Official Cloud edition forbids BYO E2B: cloudNotConfigured never offers e2bKey.
    const cloud = await resolveModelDispatch(pool, ctx, null, 'cloud')
    assert.deepEqual([cloud.kind, cloud.kind === 'none' && cloud.reason, cloud.kind === 'none' && cloud.card.description, cloud.kind === 'none' && cloud.card.options.map(option => option.action)], ['none', 'cloudNotConfigured', '云端暂时无法启动', ['modelSettings']])
    // An emptied list: noModels.
    for (const entry of (await order.orderView(pool, scope)).entries) await order.changeOrder(pool, scope, { kind: 'remove', id: entry.id })
    const none = await resolveModelDispatch(pool, ctx)
    assert.deepEqual([none.kind, none.kind === 'none' && none.reason], ['none', 'noModels'])
  })

  await t.test('a named computer fixes where, not which model: the thread\'s own model, else the list in order, among what it runs; else it says what it lacks', async () => {
    const scope = await person('order-named')
    await subscribe(scope, 'claude', ['acct-opus-n'])
    const chatgpt = await subscribe(scope, 'codex', ['acct-codex-n'])
    const ctx = { ...scope, botId: null }
    // The list (untouched): Claude Code's opus, then Codex.
    assert.deepEqual((await order.orderView(pool, scope)).entries.map(entry => [entry.harness, entry.model]), [['claude_code', 'acct-opus-n'], ['codex', 'acct-codex-n']])
    const both = await device(scope.ownerId, [
      { harness: 'claude_code', installed: true, modelSlots: [{ slot: 'top', model: 'acct-opus-n', name: 'Top' }] },
      { harness: 'codex', installed: true, modelSlots: [{ slot: 'acct-codex-n', model: 'acct-codex-n', name: 'acct-codex-n' }] },
    ])
    const codexOnly = await device(scope.ownerId, [{ harness: 'codex', installed: true, modelSlots: [{ slot: 'acct-codex-n', model: 'acct-codex-n', name: 'acct-codex-n' }] }])
    const claudeOnly = await device(scope.ownerId, [{ harness: 'claude_code', installed: true, modelSlots: [{ slot: 'top', model: 'acct-opus-n', name: 'Top' }] }])
    // Named computer and the thread's own Codex model: Codex runs it there, though the list starts with Claude Code.
    const asked = await resolveModelDispatch(pool, ctx, { harness: 'codex', model: 'acct-codex-n' }, undefined, both.id)
    assert.deepEqual(asked.kind === 'device' && [asked.deviceId, asked.agentId, asked.entry.harness, asked.entry.source], [both.id, both.agents.codex, 'codex', { kind: 'subscription', connectionId: chatgpt }])
    // Named computer that lacks Codex: refused with what it lacks; Claude Code is never put in its place.
    const lacking = await resolveModelDispatch(pool, ctx, { harness: 'codex', model: 'acct-codex-n' }, undefined, claudeOnly.id)
    assert.deepEqual([lacking.kind, lacking.kind === 'none' && lacking.reason, lacking.kind === 'none' && lacking.card.description], ['none', 'namedDevice', '这台电脑没装 Codex'])
    // No model of the thread's own: single-Agent dispatch never silently falls back from preferred Claude Code to Codex (#4074);
    // explicit Codex dispatch runs Codex on codexOnly, while opus runs on both.
    const noFallback = await resolveModelDispatch(pool, ctx, null, undefined, codexOnly.id)
    assert.deepEqual([noFallback.kind, noFallback.kind === 'none' && noFallback.reason], ['none', 'namedDevice'])
    const listed = await resolveModelDispatch(pool, ctx, null, undefined, codexOnly.id, { harness: 'codex' })
    assert.deepEqual(listed.kind === 'device' && [listed.deviceId, listed.entry.harness, listed.model], [codexOnly.id, 'codex', 'acct-codex-n'])
    const first = await resolveModelDispatch(pool, ctx, null, undefined, both.id)
    assert.deepEqual(first.kind === 'device' && [first.deviceId, first.entry.harness], [both.id, 'claude_code'])
    // An installed broker takes the credential model even when its shortcut report differs.
    const elsewhere = await device(scope.ownerId, [{ harness: 'codex', installed: true, modelSlots: [{ slot: 'other', model: 'other-model', name: 'other' }] }])
    const unreported = await resolveModelDispatch(pool, ctx, { harness: 'codex', model: 'acct-codex-n' }, undefined, elsewhere.id)
    assert.deepEqual(unreported.kind === 'device' && [unreported.deviceId, unreported.model], [elsewhere.id, 'acct-codex-n'])
    // An empty report likewise does not constrain credential models.
    const silent = await device(scope.ownerId, [{ harness: 'codex', installed: true }])
    const silentRun = await resolveModelDispatch(pool, ctx, { harness: 'codex', model: 'acct-codex-n' }, undefined, silent.id)
    assert.deepEqual(silentRun.kind === 'device' && [silentRun.deviceId, silentRun.model], [silent.id, 'acct-codex-n'])
    // Its Mikka too old to take a subscription run (no subscriptionBroker): it says so.
    const old = await device(scope.ownerId, [{ harness: 'codex', installed: true, subscriptionBroker: false }])
    const stale = await resolveModelDispatch(pool, ctx, { harness: 'codex', model: 'acct-codex-n' }, undefined, old.id)
    assert.equal(stale.kind === 'none' && stale.card.description, 'Laptop 的 Mikka 需要更新')
    // A model of the thread's own that no subscription or key offers on that Agent (a DeepSeek key runs on Claude Code): refused, not swapped.
    const notOffered = await resolveModelDispatch(pool, ctx, { harness: 'codex', model: 'deepseek-flash' }, undefined, both.id)
    assert.deepEqual([notOffered.kind, notOffered.kind === 'none' && notOffered.card.description], ['none', '没有订阅或 Key 能用 Codex 跑 deepseek-flash'])
    // 运行位置 云端 does not move a run the person pinned to a computer.
    await order.changeOrder(pool, scope, { kind: 'location', location: 'cloud' })
    assert.equal((await resolveModelDispatch(pool, ctx, null, undefined, codexOnly.id, { harness: 'codex' })).kind, 'device')
  })

  await t.test('subscription dispatch depends on runtime readiness, not exact device model reports', async () => {
    // Claude Max connected, 本地, computers online and taking part with Claude Code installed; models reported or not (Alex, 2026-11-03).
    const scope = await person('order-unreported')
    await order.changeOrder(pool, scope, { kind: 'location', location: 'local' })
    await subscribe(scope, 'claude', ['acct-opus-u'])
    const ctx = { ...scope, botId: null }
    const row = async () => (await order.orderView(pool, scope)).entries[0].block
    assert.deepEqual(await row(), { reason: 'noDevice', device: { why: 'none' } })
    await device(scope.ownerId, [{ harness: 'claude_code', installed: true }], false, { name: 'MacBook Pro' })
    assert.deepEqual(await row(), { reason: 'noDevice', device: { why: 'off', device: 'MacBook Pro', count: 1 } })
    await device(scope.ownerId, [{ harness: 'claude_code', installed: true }], true, { name: 'Server', online: false })
    assert.deepEqual(await row(), { reason: 'noDevice', device: { why: 'offline', device: 'Server', count: 1 } })
    await device(scope.ownerId, [{ harness: 'codex', installed: true }], true, { name: 'Linux box' })
    assert.deepEqual(await row(), { reason: 'noDevice', device: { why: 'notInstalled', device: 'Linux box', count: 1 } })
    const old = await device(scope.ownerId, [{ harness: 'claude_code', installed: true, subscriptionBroker: false }], true, { name: 'Old Mac' })
    assert.deepEqual(await row(), { reason: 'noDevice', device: { why: 'needsUpdate', device: 'Old Mac', count: 1 } })
    const card = await resolveModelDispatch(pool, ctx)
    assert.deepEqual([card.kind === 'none' && card.reason, card.kind === 'none' && card.card.description], ['noDevice', 'Old Mac 的 Mikka 需要更新'])
    // The first ready injection-capable Agent can run the credential model.
    const elsewhere = await device(scope.ownerId, [{ harness: 'claude_code', installed: true, models: ['acct-other-u'] }], true, { name: 'Elsewhere' })
    assert.equal(await row(), null)
    const run = await resolveModelDispatch(pool, ctx)
    assert.deepEqual(run.kind === 'device' && [run.deviceId, run.model], [elsewhere.id, 'acct-opus-u'])
    assert.notEqual(run.kind === 'device' && run.deviceId, old.id, 'an old daemon without credential injection remains excluded')

  })

  await t.test('failed subscription startup checks reach default, named-device and picked-model cards as safe human copy', async () => {
    const scope = await person('order-runtime-check')
    const model = 'acct-codex-preflight'
    await subscribe(scope, 'codex', [model])
    await order.changeOrder(pool, scope, { kind: 'location', location: 'local' })
    const ctx = { ...scope, botId: null }
    const machine = await device(scope.ownerId, [{ harness: 'codex', installed: true, models: [model] }])
    const words = (await import('../messages/zh-CN.json')).default.RunErrors.subscription_local_runtime_unavailable
    for (const detail of ['env_not_clean', 'cli_missing', 'cli_version_mismatch', 'adapter_start_failed'] as const) {
      await pool.query('UPDATE devices SET harnesses=$2 WHERE id=$1', [machine.id, JSON.stringify([{ harness: 'codex', installed: detail !== 'cli_missing', subscriptionBroker: true, subscriptionPreflight: detail, models: [model] }])])
      const reports = [await resolveModelDispatch(pool, ctx), await resolveModelDispatch(pool, ctx, { harness: 'codex', model }), await resolveModelDispatch(pool, ctx, { harness: 'codex', model }, undefined, machine.id)]
      for (const report of reports) {
        assert.equal(report.kind, 'none')
        assert.equal(report.kind === 'none' && report.card.description, words[detail])
        assert.doesNotMatch(report.kind === 'none' ? report.card.description : '', /subscription_local_runtime_unavailable|env_not_clean|cli_missing|cli_version_mismatch|adapter_start_failed/)
      }
      const row = (await order.orderView(pool, scope)).entries[0]
      assert.equal(row.block?.reason, 'noDevice')
      assert.equal(row.block?.reason === 'noDevice' && row.block.device.why, 'subscriptionRuntimeUnavailable')
      assert.equal(row.block?.reason === 'noDevice' && row.block.device.why !== 'none' && row.block.device.detail, detail)
    }
    await pool.query('UPDATE devices SET harnesses=$2 WHERE id=$1', [machine.id, JSON.stringify([{ harness: 'codex', installed: true, subscriptionBroker: true, models: [model] }])])
    assert.equal((await resolveModelDispatch(pool, ctx)).kind, 'device')
  })

  await t.test('本地: a server before a computer, then the least busy, then the one that joined first; 会先用 names the same device dispatch picks', async () => {
    const scope = await person('order-server-first')
    await subscribe(scope, 'claude', ['acct-opus-s'])
    const ctx = { ...scope, botId: null }
    const claude = [{ harness: 'claude_code', installed: true, models: ['acct-opus-s'] }]
    const mac = await device(scope.ownerId, claude, true, { name: 'Mac', joinedMinutesAgo: 600 })
    let view = await order.orderView(pool, scope)
    assert.equal(firstName(view), 'Mac', 'only a computer: it')
    const server = await device(scope.ownerId, claude, true, { name: 'instance-a', server: true, joinedMinutesAgo: 60 })
    const later = await device(scope.ownerId, claude, true, { name: 'instance-b', server: true, joinedMinutesAgo: 30 })
    view = await order.orderView(pool, scope)
    const run = await resolveModelDispatch(pool, ctx)
    assert.deepEqual([firstName(view), run.kind === 'device' && run.deviceId], ['instance-a', server.id], 'a server before the computer that joined first; of two idle servers, the earlier')
    // A run not yet ended on instance-a: the idle server takes the next one; an ended run does not count.
    await pool.query(`INSERT INTO agent_runs (id,"userId","agentId","deviceId",status) VALUES ($1,$2,$3,$4,'running')`, [randomUUID(), scope.ownerId, server.agents.claude_code, server.id])
    await pool.query(`INSERT INTO agent_runs (id,"userId","agentId","deviceId",status) VALUES ($1,$2,$3,$4,'succeeded'),($5,$2,$6,$7,'succeeded')`,
      [randomUUID(), scope.ownerId, later.agents.claude_code, later.id, randomUUID(), later.agents.claude_code, later.id])
    view = await order.orderView(pool, scope)
    const next = await resolveModelDispatch(pool, ctx)
    assert.deepEqual([firstName(view), next.kind === 'device' && next.deviceId], ['instance-b', later.id])
    // Both servers offline: the computer.
    await pool.query(`UPDATE devices SET "lastSeenAt"=now()-interval '1 hour',"sessionClosedAt"=clock_timestamp() WHERE id = ANY($1)`, [[server.id, later.id]])
    view = await order.orderView(pool, scope)
    const fallback = await resolveModelDispatch(pool, ctx)
    assert.deepEqual([firstName(view), fallback.kind === 'device' && fallback.deviceId], ['Mac', mac.id])
    // Nothing can run: no 会先用.
    await pool.query('UPDATE devices SET enabled=false WHERE id=$1', [mac.id])
    assert.equal(firstName(await order.orderView(pool, scope)), null)
  })

  await t.test('API keys require a configured gateway for Settings, the thread picker and dispatch; subscriptions stay independent', async t => {
    const scope = await person('order-gateway')
    const { id: keyId } = await keys.addApiKey(pool, scope.ownerId, { provider: 'openai', apiKey: `sk-${randomBytes(12).toString('hex')}` }, {
      fetch: (async () => Response.json({ data: [{ id: 'gpt-5' }] })) as unknown as typeof fetch,
    })
    await order.changeOrder(pool, scope, { kind: 'preferred', harness: 'codex' })
    await order.changeOrder(pool, scope, { kind: 'add', at: 0, entries: [{ model: 'gpt-5', harness: 'codex', source: { kind: 'api_key', keyId } }] })
    const local = await device(scope.ownerId, [{ harness: 'codex', installed: true }])
    t.mock.property(process, 'env', { ...process.env, MIKKA_LITELLM_MASTER_KEY: '' })
    const blocked = await order.orderView(pool, scope)
    assert.equal(blocked.entries[0].block?.reason, 'gatewayNotConfigured')
    assert.equal(blocked.first, null)
    assert.ok(!('threadDevices' in blocked))
    const dispatch = () => resolveModelDispatch(pool, { ...scope, botId: null }, null, 'local', local.id, { agentId: local.agents.codex, harness: 'codex', skipCatalogueRefresh: true })
    assert.equal((await dispatch()).kind, 'none')
    const connectionId = await subscribe(scope, 'codex', ['subscription-only'])
    await order.changeOrder(pool, scope, { kind: 'add', at: 1, entries: [{ model: 'subscription-only', harness: 'codex', source: { kind: 'subscription', connectionId } }] })
    const { first, entries } = await order.orderView(pool, scope)
    assert.equal(entries[1].block, null)
    assert.equal(first?.kind === 'device' && first.id, local.id)
    const result = await dispatch()
    assert.equal(result.kind === 'device' && result.model, 'subscription-only')
    process.env.MIKKA_LITELLM_MASTER_KEY = 'synthetic-restored'
    assert.equal((await order.orderView(pool, scope)).entries[0].block, null)
  })

  await t.test('Worker settings distinguish duplicate device names and keep the preferred harness', async () => {
    const scope = await person('explicit-thread-target')
    await subscribe(scope, 'claude', ['claude-work'])
    await subscribe(scope, 'codex', ['codex-work'])
    await order.changeOrder(pool, scope, { kind: 'preferred', harness: 'claude_code' })
    const cli = { harness: 'codex', installed: true, subscriptionBroker: true }
    const local = await device(scope.ownerId, [cli], true, { name: 'Codex workstation' })
    await device(scope.ownerId, [cli], false)
    await device(scope.ownerId, [cli], true, { online: false })
    await device(scope.ownerId, [{ ...cli, subscriptionBroker: false }])
    const view = await order.orderView(pool, scope)
    assert.equal(view.preferredHarness, 'claude_code')
    assert.equal(view.places.devices.find(d => d.id === local.id)?.stage, 'notInstalled')
    assert.equal(view.places.devices.find(d => d.id === local.id)?.name, 'Codex workstation')
    const other = await device(scope.ownerId, [cli], true, { name: 'Codex workstation' })
    const sameName = await order.orderView(pool, scope)
    for (const {id} of [local,other]) {
      const label = sameName.places.devices.find(device=>device.id===id)?.name
      assert.ok(label?.startsWith('Codex workstation …') && label.endsWith(id.slice(-6)))
    }
  })

  await t.test('移出列表 then 撤销 restores order; device readiness has no per-model catalogue', async () => {
    const scope = await person('order-undo')
    const claude = await subscribe(scope, 'claude', ['acct-opus-u2', 'acct-sonnet-u2', 'acct-haiku-u2'])
    const source = { kind: 'subscription' as const, connectionId: claude }
    await order.changeOrder(pool, scope, { kind: 'add', entries: [{ harness: 'claude_code', model: 'acct-sonnet-u2', source }, { harness: 'claude_code', model: 'acct-haiku-u2', source }] })
    let view = await order.orderView(pool, scope)
    assert.deepEqual(view.entries.map(entry => entry.model), ['acct-opus-u2', 'acct-sonnet-u2', 'acct-haiku-u2'])
    await order.changeOrder(pool, scope, { kind: 'remove', id: view.entries[1].id })
    await order.changeOrder(pool, scope, { kind: 'add', at: 1, entries: [{ harness: 'claude_code', model: 'acct-sonnet-u2', source }] })
    view = await order.orderView(pool, scope)
    assert.deepEqual(view.entries.map(entry => entry.model), ['acct-opus-u2', 'acct-sonnet-u2', 'acct-haiku-u2'], 'back in its place')
    await order.changeOrder(pool, scope, { kind: 'add', at: 99, entries: [{ harness: 'claude_code', model: 'acct-sonnet-u2', source }] })
    assert.equal((await order.orderView(pool, scope)).entries.length, 3, 'already listed: nothing added')
    await assert.rejects(order.changeOrder(pool, scope, { kind: 'add', at: -1, entries: [{ harness: 'claude_code', model: 'acct-opus-u2', source }] }))
    // Devices expose runtime/presence readiness, never a second model catalogue.
    const mac = await device(scope.ownerId, [{ harness: 'claude_code', installed: true, models: ['acct-opus-u2', 'acct-sonnet-u2'] }], false, { name: 'Mac', online: false })
    const codexBox = await device(scope.ownerId, [{ harness: 'codex', installed: true }], true, { name: 'codex-box' })
    const old = await device(scope.ownerId, [{ harness: 'claude_code', installed: true, subscriptionBroker: false }], true, { name: 'old' })
    view = await order.orderView(pool, scope)
    assert.equal('deviceModels' in view, false)
    assert.deepEqual([mac, codexBox, old].map(item => view.places.devices.find(place => place.id === item.id)?.stage),
      ['off', 'notInstalled', 'needsUpdate'])
  })

  await t.test('the one-off migration keeps everyone\'s first choice: 优先使用的 Agent becomes the first row\'s Agent', async () => {
    const { readFile } = await import('node:fs/promises')
    const sql = await readFile(new URL('../drizzle/20261105041500_preferred_agent_from_first_row.sql', import.meta.url), 'utf8')
    const saved = await person('migration-first-row'), untouched = await person('migration-untouched')
    const codex = await subscribe(saved, 'codex', ['first-codex']), claude = await subscribe(saved, 'claude', ['second-claude'])
    await order.changeOrder(pool, saved, { kind: 'add', entries: [{ harness: 'codex', model: 'first-codex', source: { kind: 'subscription', connectionId: codex } }, { harness: 'claude_code', model: 'second-claude', source: { kind: 'subscription', connectionId: claude } }] })
    const stored = (await order.readOrder(pool, saved)).entries
    await order.changeOrder(pool, saved, { kind: 'reorder', ids: [stored.find(row => row.model === 'first-codex')!.id, ...stored.filter(row => row.model !== 'first-codex').map(row => row.id)] })
    await pool.query('UPDATE model_order_settings SET "preferredHarness"=\'claude_code\' WHERE "ownerId"=$1', [saved.ownerId])
    await subscribe(untouched, 'codex', ['only-codex'])
    await order.changeOrder(pool, untouched, { kind: 'location', location: 'local' })

    // Other files in this package run concurrently on the same database. A
    // live dispatch preference must survive this historical migration fixture.
    const concurrent = await person('migration-concurrent-dispatch')
    const concurrentClaude = await subscribe(concurrent, 'claude', ['parallel-claude'])
    const concurrentCodex = await subscribe(concurrent, 'codex', ['parallel-codex'])
    await order.changeOrder(pool, concurrent, { kind: 'add', entries: [
      { harness: 'claude_code', model: 'parallel-claude', source: { kind: 'subscription', connectionId: concurrentClaude } },
      { harness: 'codex', model: 'parallel-codex', source: { kind: 'subscription', connectionId: concurrentCodex } },
    ] })
    await order.changeOrder(pool, concurrent, { kind: 'preferred', harness: 'codex' })
    await device(concurrent.ownerId, [
      { harness: 'claude_code', installed: true, models: ['parallel-claude'] },
      { harness: 'codex', installed: true, models: ['parallel-codex'] },
    ])
    const concurrentBefore = await order.readOrder(pool, concurrent)
    assert.equal(concurrentBefore.entries[0].harness, 'claude_code')
    const dispatchConcurrent = () => resolveModelDispatch(pool, { ...concurrent, botId: null }, undefined, 'local')
    const before = await dispatchConcurrent()
    assert.equal(before.kind === 'device' && before.model, 'parallel-codex')

    // Replay the unmodified whole-table migration only against this case's
    // private copies. A transaction alone would still rewrite sibling fixtures.
    const migration = await pool.connect()
    try {
      await migration.query('BEGIN')
      await migration.query('SET LOCAL search_path=pg_temp,public')
      await migration.query('CREATE TEMP TABLE model_order_settings (LIKE public.model_order_settings INCLUDING ALL) ON COMMIT DROP')
      await migration.query('CREATE TEMP TABLE model_order_entries (LIKE public.model_order_entries INCLUDING ALL) ON COMMIT DROP')
      for (const table of ['model_order_settings', 'model_order_entries']) {
        await migration.query(`INSERT INTO pg_temp.${table} SELECT * FROM public.${table} WHERE "ownerId"=ANY($1::text[])`, [[saved.ownerId, untouched.ownerId]])
      }
      await migration.query(sql); await migration.query(sql)
      assert.equal((await order.readOrder(migration, saved)).preferredHarness, 'codex', 'its first row runs on Codex')
      assert.equal((await order.readOrder(migration, untouched)).preferredHarness, 'claude_code', 'an untouched list keeps its setting')
    } finally {
      await migration.query('ROLLBACK')
      migration.release()
    }
    assert.equal((await order.readOrder(pool, saved)).preferredHarness, 'claude_code', 'migration replay leaves the shared source rows unchanged')
    assert.deepEqual(await order.readOrder(pool, concurrent), concurrentBefore, 'the migration fixture cannot overwrite another dispatch scope')
    const after = await dispatchConcurrent()
    assert.equal(after.kind === 'device' && after.model, 'parallel-codex')
  })

  await t.test('changing the preferred Agent only locks and writes the scoped setting', async t => {
    const scope = await person('order-preferred-query')
    // Observe the actual checkout, including a client wrapped for commit effects.
    const trace = (client: import('pg').PoolClient) => t.mock.method(client, 'query')
    let traced!: ReturnType<typeof trace>
    pool.once('acquire', client => { traced = trace(client) })
    await order.changeOrder(pool, scope, { kind: 'preferred', harness: 'codex' })
    const statements = traced.mock.calls.map(call => call.arguments[0])
    traced.mock.restore()
    assert.deepEqual(statements.map(sql => sql.trim().split(/\s+/)[0]), ['BEGIN', 'SELECT', 'INSERT', 'COMMIT'])
    assert.match(statements[1], /pg_advisory_xact_lock/)
    assert.match(statements[2], /INSERT INTO model_order_settings/)
    assert.equal((await order.readOrder(pool, scope)).preferredHarness, 'codex')
  })

  await t.test('a model the account no longer reports stays listed, marked modelGone; never deleted', async t => {
    const scope = await person('order-model-gone')
    const connection = await subscribe(scope, 'claude', ['claude-opus-gone', 'claude-sonnet-kept'])
    await order.changeOrder(pool, scope, { kind: 'add', entries: ['claude-opus-gone', 'claude-sonnet-kept'].map(model => ({ harness: 'claude_code' as const, model, source: { kind: 'subscription' as const, connectionId: connection } })) })
    // 刷新模型 stored a catalogue without the Opus model.
    await pool.query(`UPDATE byos_connections SET "modelCatalog"=$2::jsonb WHERE id=$1`, [connection, JSON.stringify({ revision: '1', models: ['claude-sonnet-kept'] })])
    const view = await order.orderView(pool, scope)
    const gone = view.entries.find(entry => entry.model === 'claude-opus-gone')
    assert.equal(gone?.block?.reason, 'modelGone')
    assert.notEqual(view.entries.find(entry => entry.model === 'claude-sonnet-kept')?.block?.reason, 'modelGone')
    // An API key too: its provider's /models no longer lists one (重新获取模型); a key listing nothing says nothing more.
    const key = await keys.addApiKey(pool, scope.ownerId, { provider: 'custom', name: 'Proxy', baseUrl: 'https://proxy.example.com/v1',
      protocol: 'openai', apiKey: randomBytes(16).toString('hex') }, { fetch: async () => Response.json({ data: [{ id: 'ds-gone' }, { id: 'ds-kept' }] }), resolve: async () => ['93.184.216.34'] })
    await order.changeOrder(pool, scope, { kind: 'add', entries: ['ds-gone', 'ds-kept'].map(model => ({ harness: 'claude_code' as const, model, source: { kind: 'api_key' as const, keyId: key.id } })) })
    const { botId } = await coordinatorBot(scope.ownerId, scope.workspaceId, { backfill: false })
    await keys.setBotApiKeyChoice(pool, scope, botId, key.id, 'ds-gone')
    const freeze = () => freezeBotModel({ ...scope, botId }, dependencies)
    const original = await freeze()
    await pool.query('UPDATE byos_connections SET paused=true WHERE id=$1', [connection])
    await pool.query('UPDATE model_api_keys SET models=$2::jsonb WHERE id=$1', [key.id, JSON.stringify(['ds-kept'])])
    assert.equal((await order.orderView(pool, scope)).entries.find(entry => entry.model === 'ds-gone')?.block?.reason, 'modelGone')
    await assert.rejects(freeze(), { code: 'executionModelUnknown' })
    await keys.setBotApiKeyChoice(pool, scope, botId, key.id, 'ds-kept')
    assert.equal((await freeze()).model, 'ds-kept')
    gatewayCatalog(t)
    const { resolveFrozenHostedModel } = await import('../lib/subscription-model-snapshot')
    const replay = await resolveFrozenHostedModel({ ...scope, botId }, original, dependencies)
    assert.ok(typeof replay === 'object' && replay.modelId === 'ds-gone', 'the previous turn keeps its frozen model')
    await pool.query("UPDATE model_api_keys SET protocol='anthropic' WHERE id=$1", [key.id])
    await assert.rejects(freeze(), { code: 'executionModelUnknown' }, 'an incompatible custom route cannot answer a chat')
    await pool.query('UPDATE model_api_keys SET models=\'[]\'::jsonb WHERE id=$1', [key.id])
    assert.equal((await order.orderView(pool, scope)).entries.find(entry => entry.model === 'ds-gone')?.block?.reason, 'missing')
    // 移除 the subscription: 已移除, not 未连接或不可用.
    await pool.query(`UPDATE byos_connections SET state='disconnected',"secretName"=NULL,"secretDigest"=NULL,"removedAt"=now() WHERE id=$1`, [connection])
    assert.equal((await order.orderView(pool, scope)).entries.find(entry => entry.model === 'claude-sonnet-kept')?.block?.reason, 'removed')
  })

  await t.test('优先使用的 Agent and a row\'s Agent: a DeepSeek model both Agents run goes on the preferred one; a row switches; 0 credentials for the empty state', async () => {
    const empty = await person('order-agent-empty')
    assert.equal((await order.orderView(pool, empty)).credentials, 0, 'nothing connected: the empty state asks to connect one (C8)')
    const scope = await person('order-agent')
    await subscribe(scope, 'claude', ['acct-opus-p'])
    const deepseek = await keys.addApiKey(pool, scope.ownerId, { provider: 'deepseek', apiKey: `sk-${randomBytes(12).toString('hex')}` }, { fetch: (async () => Response.json({ data: [{ id: 'ds-a' }, { id: 'ds-b' }] })) as unknown as typeof fetch })
    const key = { kind: 'api_key' as const, keyId: deepseek.id }
    let view = await order.orderView(pool, scope)
    assert.deepEqual([view.preferredHarness, view.credentials], ['claude_code', 2])
    assert.deepEqual(view.entries.map(entry => [entry.model, entry.harness, entry.agents]), [['acct-opus-p', 'claude_code', ['claude_code']]], 'a two-Agent key adds no Codex model to the default')
    // An untouched list follows the preferred Agent at read time: Codex has the DeepSeek model now.
    await order.changeOrder(pool, scope, { kind: 'preferred', harness: 'codex' })
    view = await order.orderView(pool, scope)
    assert.deepEqual([view.preferredHarness, view.customized, view.entries.map(entry => [entry.model, entry.harness])], ['codex', false, [['acct-opus-p', 'claude_code'], ['ds-a', 'codex']]])
    // A stored list: each Agent keeps its own rows; switching 优先使用的 Agent moves none (decision 2026-11-05-0400).
    await order.changeOrder(pool, scope, { kind: 'add', entries: [{ harness: 'codex', model: 'ds-b', source: key }] })
    await order.changeOrder(pool, scope, { kind: 'preferred', harness: 'claude_code' })
    view = await order.orderView(pool, scope)
    assert.deepEqual(view.entries.map(entry => [entry.model, entry.harness, entry.agents.length]), [['acct-opus-p', 'claude_code', 1], ['ds-a', 'codex', 2], ['ds-b', 'codex', 2]])
    // One row's Agent: it moves to the other list, keeping its place in the stored order.
    await order.changeOrder(pool, scope, { kind: 'harness', id: view.entries[1].id, harness: 'claude_code' })
    view = await order.orderView(pool, scope)
    assert.deepEqual(view.entries.map(entry => [entry.model, entry.harness]), [['acct-opus-p', 'claude_code'], ['ds-a', 'claude_code'], ['ds-b', 'codex']], 'same place in the list')
    await assert.rejects(order.changeOrder(pool, scope, { kind: 'harness', id: view.entries[0].id, harness: 'codex' }), { code: 'executionModelUnknown' }, 'a Claude subscription model has no Codex')
    await order.changeOrder(pool, scope, { kind: 'add', entries: [{ harness: 'codex', model: 'ds-a', source: key }] })
    view = await order.orderView(pool, scope)
    await assert.rejects(order.changeOrder(pool, scope, { kind: 'harness', id: view.entries[1].id, harness: 'codex' }), { code: 'executionRuleOrderInvalid' }, 'already listed on that Agent')
    // One Agent's reorder: its rows take each other's places; the other Agent's rows do not move.
    const [opus, claudeDs, codexB, codexA] = view.entries
    await order.changeOrder(pool, scope, { kind: 'reorder', ids: [claudeDs.id, opus.id] })
    view = await order.orderView(pool, scope)
    assert.deepEqual(view.entries.map(entry => entry.id), [claudeDs.id, opus.id, codexB.id, codexA.id])
    await assert.rejects(order.changeOrder(pool, scope, { kind: 'reorder', ids: [claudeDs.id, codexB.id] }), { code: 'executionRuleOrderInvalid' }, 'one Agent at a time, all of its rows')
    await assert.rejects(order.changeOrder(pool, scope, { kind: 'reorder', ids: [claudeDs.id] }), { code: 'executionRuleOrderInvalid' })
    // Single-Agent dispatch (decision 2026-11-17-1800, #4074): preferred Claude Code never silently falls back to Codex;
    // explicit Codex dispatch follows the Codex list in its reordered order.
    await device(scope.ownerId, [{ harness: 'codex', installed: true }], true, { name: 'codex-only' })
    await order.changeOrder(pool, scope, { kind: 'reorder', ids: [codexA.id, codexB.id] })
    const blocked = await resolveModelDispatch(pool, { ...scope, botId: null })
    assert.deepEqual([blocked.kind, blocked.kind === 'none' && blocked.reason], ['none', 'cloudTemporarilyUnavailable'])
    const run = await resolveModelDispatch(pool, { ...scope, botId: null }, undefined, undefined, undefined, { harness: 'codex' })
    assert.deepEqual(run.kind === 'device' && [run.entry.model, run.entry.harness, run.entry.source], ['ds-a', 'codex', key])
  })

  await t.test('native credits follow the current catalogue while a connected credential keeps its own offer', async t => {
    const scope = { ...await person('credits-dispatch'), botId: null }
    await device(scope.ownerId, [{ harness: 'claude_code', installed: true }, { harness: 'codex', installed: true }], true, { name: 'both' })
    const asked = { harness: 'claude_code', model: creditsModel } as const
    const data: string[] = [asked.model]
    const catalogue = gatewayCatalog(t, data)
    const { modelNotAllowed } = await import('../lib/model-dispatch')
    assert.equal(await modelNotAllowed(pool, scope, asked), null)
    const run = await resolveModelDispatch(pool, scope, asked, 'local')
    assert.equal(run.kind, 'device')
    assert.deepEqual([run.entry.harness, run.entry.model, run.entry.source], [asked.harness, asked.model, { kind: 'credits' }])
    assert.equal(run.subscriptionBindingId, undefined, 'Mikka 额度 binds no subscription')
    assert.equal(catalogue.mock.callCount(), 1)
    data.length = 0
    const dropped = await resolveModelDispatch(pool, scope, asked, 'local')
    assert.equal(dropped.kind, 'none')
    assert.equal(dropped.reason, 'notOffered')
    // A bare model id is not a catalogue model: still only what a credential offers.
    const bare = await resolveModelDispatch(pool, scope, { harness: 'claude_code', model: 'deepseek-v4-pro' }, 'local')
    assert.deepEqual(bare.kind === 'none' && bare.reason, 'notOffered')
    // A custom endpoint can serve a qualified ID. A corrupt subscription cannot take it or switch to the key.
    const key = await keys.addApiKey(pool, scope.ownerId, { provider: 'custom', name: 'Proxy', baseUrl: 'https://proxy.example.com/v1',
      protocol: 'openai', apiKey: randomBytes(16).toString('hex') }, { fetch: async () => Response.json({ data: [{ id: asked.model }] }), resolve: async () => ['93.184.216.34'] })
    const { ExecutionSettings } = await import('../lib/execution-settings')
    const { resolveBotModelChoice } = await import('../lib/bot-model-choice')
    const { botModelMenu, chooseBotModel } = await import('../lib/bot-model-menu')
    const { botId } = await coordinatorBot(scope.ownerId, scope.workspaceId, { backfill: false })
    const settings = new ExecutionSettings(pool)
    const connectionId = await subscribe(scope, 'claude', [randomUUID(), randomUUID()])
    const [original, replacement] = await settings.chatModels(scope)
    await settings.setBotModel(scope, botId, original.bindingId)
    await pool.query(`UPDATE byos_bindings SET "modelId"=$2 WHERE "connectionId"=$1 AND "modelId"=$3`, [connectionId, asked.model, original.modelId])
    await pool.query(`UPDATE byos_connections SET "modelCatalog"=NULL WHERE id=$1`, [connectionId])
    await assert.rejects(resolveBotModelChoice(pool, settings, scope, botId), { code: 'executionModelUnknown' })
    const exactEntry = { ...asked, id: 'stale', source: { kind: 'subscription' as const, connectionId } }
    const exact = await resolveModelDispatch(pool, scope, asked, 'local', undefined, { exactEntry, skipCatalogueRefresh: true })
    assert.equal(exact.kind === 'none' && exact.reason, 'notOffered')
    const byok = await resolveModelDispatch(pool, scope, asked, 'local', undefined, { skipCatalogueRefresh: true })
    assert.deepEqual(byok.kind === 'device' && byok.entry.source, { kind: 'api_key', keyId: key.id })
    assert.equal(catalogue.mock.callCount(), 2)
    const menu = await botModelMenu(pool, settings, scope, botId)
    assert.deepEqual([menu.current.kind, menu.current.chosen, menu.current.available], ['none', true, false])
    const options = menu.groups.flatMap(group => group.options)
    assert.equal(options.find(option => option.route?.connectionId === key.id)?.capabilities?.effortSource, 'none')
    const route = options.find(option => option.id === replacement.bindingId)
    assert.ok(route?.entryId)
    const freeze = () => freezeBotModel({ ...scope, botId }, dependencies)
    await assert.rejects(freeze(), { code: 'executionModelUnknown' }, 'reading the menu leaves the saved selection untouched')
    const chosen = await chooseBotModel(pool, settings, scope, botId, route.entryId)
    assert.deepEqual([chosen.current.modelId, chosen.current.available, (await freeze()).model], [replacement.modelId, true, replacement.modelId])
  })

  await t.test('OpenAI-compatible API keys appear on both Claude Code and Codex and server-advertised speed tiers + defaultServiceTier persist and dispatch', async () => {
    const scope = await person('gateway-openai-compat-effort')
    const codexSub = await subscribe(scope, 'codex', ['gpt-5.3-codex', 'gpt-fast-only', 'gpt-no-priority'])
    await pool.query(
      `UPDATE byos_connections SET "modelCatalog"=jsonb_build_object(
         'revision','1',
         'models',jsonb_build_array('gpt-5.3-codex','gpt-fast-only','gpt-no-priority'),
         'priorityVersion',1,
         'effortSupport',jsonb_build_object('gpt-5.3-codex',jsonb_build_array('xhigh')),
         'prioritySupport',jsonb_build_object('gpt-5.3-codex',true,'gpt-fast-only',true,'gpt-no-priority',false),
         'ultrafastSupport',jsonb_build_object('gpt-5.3-codex',true,'gpt-fast-only',false,'gpt-no-priority',false)
       ) WHERE id=$1`,
      [codexSub],
    )
    const openaiKey = await keys.addApiKey(pool, scope.ownerId, { provider: 'openai', apiKey: `sk-${randomBytes(12).toString('hex')}` }, {
      fetch: (async () => Response.json({
        data: [
          { id: 'gpt-5-compat', service_tiers: [] },
          { id: 'gpt-key-ultra', service_tiers: [{ id: 'priority' }, { id: 'ultrafast' }] },
        ],
      })) as unknown as typeof fetch,
    })
    const customOpenAi = await keys.addApiKey(pool, scope.ownerId, { provider: 'custom', name: 'OpenRouter Proxy', baseUrl: 'https://openrouter.example.com/api/v1', protocol: 'openai', apiKey: `sk-${randomBytes(12).toString('hex')}` }, { fetch: (async () => Response.json({ data: [{ id: 'google/gemini-2.5-pro' }] })) as unknown as typeof fetch, resolve: async () => ['93.184.216.34'] })
    await keys.addApiKey(pool, scope.ownerId, { provider: 'deepseek', apiKey: randomBytes(16).toString('hex') }, {
      fetch: async () => Response.json({ data: [{ id: 'dual-route', service_tiers: ['priority', 'ultrafast'] }] }) })
    let view = await order.orderView(pool, scope)
    assert.deepEqual(view.candidates.filter(c => c.model === 'dual-route').map(c => [c.harness, c.speedModes]),
      [['claude_code', ['fast']], ['codex', ['fast', 'ultrafast']]])
    assert.equal(view.defaultEffort, 'medium')
    assert.equal(view.defaultServiceTier, 'standard')
    const openaiHarnesses = [...new Set(view.candidates.filter(c => c.source.kind === 'api_key' && c.source.keyId === openaiKey.id).map(c => c.harness))].sort()
    const customHarnesses = view.candidates.filter(c => c.source.kind === 'api_key' && c.source.keyId === customOpenAi.id).map(c => c.harness).sort()
    assert.deepEqual(openaiHarnesses, ['claude_code', 'codex'])
    assert.deepEqual(customHarnesses, ['claude_code', 'codex'])
    const codexUltra = view.candidates.find(c => c.source.kind === 'subscription' && c.model === 'gpt-5.3-codex')
    const codexFastOnly = view.candidates.find(c => c.source.kind === 'subscription' && c.model === 'gpt-fast-only')
    const codexNoPriority = view.candidates.find(c => c.source.kind === 'subscription' && c.model === 'gpt-no-priority')
    const keyEmptyTiers = view.candidates.find(c => c.source.kind === 'api_key' && c.model === 'gpt-5-compat')
    const keyUltraTiers = view.candidates.find(c => c.source.kind === 'api_key' && c.model === 'gpt-key-ultra')
    assert.deepEqual(codexUltra?.speedModes, ['fast', 'ultrafast'])
    assert.deepEqual(codexFastOnly?.speedModes, ['fast'])
    assert.equal(codexNoPriority?.speedModes, undefined)
    assert.equal(keyEmptyTiers?.speedModes, undefined, 'explicit empty service_tiers from /models must never fall back to hardcoded names')
    assert.deepEqual(keyUltraTiers?.speedModes, ['fast', 'ultrafast'])
    await order.changeOrder(pool, scope, { kind: 'effort', effort: 'xhigh' })
    await order.changeOrder(pool, scope, { kind: 'serviceTier', serviceTier: 'ultrafast' })
    view = await order.orderView(pool, scope)
    assert.equal(view.defaultEffort, 'xhigh')
    assert.equal(view.defaultServiceTier, 'ultrafast')
    await device(scope.ownerId, [{ harness: 'codex', installed: true }], true, { name: 'codex-speed-runner' })
    const keyTarget = { harness: 'codex' as const, model: 'gpt-key-ultra' }
    const dispatchKey = () => resolveModelDispatch(pool, { ...scope, botId: null }, keyTarget, 'local')
    assert.equal((await dispatchKey()).kind, 'device')
    await pool.query(`INSERT INTO bot_model_choices ("ownerId","workspaceId","botKey","apiKeyId","apiKeyModel",pro)
      VALUES ($1,$2,'coordinator',$3,$4,true)`, [scope.ownerId, scope.workspaceId, openaiKey.id, keyTarget.model])
    const blocked = await dispatchKey()
    assert.equal(blocked.kind === 'none' && blocked.reason, 'pickedUnavailable')
    const ultraRun = await resolveModelDispatch(pool, { ...scope, botId: null }, { harness: 'codex', model: 'gpt-5.3-codex' }, 'local')
    assert.equal(ultraRun.kind === 'device' && ultraRun.serviceTier, 'ultrafast')
    assert.equal(ultraRun.kind === 'device' && ultraRun.effort, 'xhigh')
    const fastOnlyRun = await resolveModelDispatch(pool, { ...scope, botId: null }, { harness: 'codex', model: 'gpt-fast-only' }, 'local')
    assert.equal(fastOnlyRun.kind === 'device' && fastOnlyRun.serviceTier, undefined, 'ultrafast preference must not dispatch on a model advertising only fast')
    await order.changeOrder(pool, scope, { kind: 'serviceTier', serviceTier: 'standard' })
    assert.equal((await order.orderView(pool, scope)).defaultServiceTier, 'standard')
  })

})

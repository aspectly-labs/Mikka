import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { Pool } from 'pg'
import { freezeWorkerDefinition } from '../lib/agent-kit/worker'

// 「API 与订阅」 API keys against real Postgres: the migrations replay, keys are
// checked with the provider and stored sealed, a key is a person's or a
// workspace's and never shared (decision 2026-11-27-1740), and a run gets only
// its owner's own key or its workspace's key (orchestration.md § 2, § 6).
const databaseURL = process.env.E2E_DATABASE_URL
if (process.env.REQUIRE_DB === '1' && !databaseURL) throw new Error('API key database test URL required')

const env = { WORKSPACE_SECRETS_KEY: randomBytes(32).toString('hex') }
// Fake keys made per run, so no key-shaped literal sits in the repository.
const fakeKey = (label: string) => `test-${label}-${randomBytes(12).toString('hex')}`
const [wrongKey, downKey, firstKey, newKey, customKey, gatewayKey, localKey] = ['wrong', 'down', 'first', 'new', 'custom', 'gateway', 'local'].map(fakeKey)
const models = (ids: string[]) => new Response(JSON.stringify({ data: ids.map(id => ({ id, object: 'model' })) }), { status: 200, headers: { 'content-type': 'application/json' } })

test('API keys: migration replay, sealed storage, workspace keys, picker order and run authorization', { skip: !databaseURL }, async () => {
  const url = new URL(databaseURL!)
  assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname))
  assert.ok(url.pathname.endsWith('_e2e'))
  const store = await import('../lib/model-api-keys')
  const admin = new Pool({ connectionString: databaseURL })
  const schema = `api_keys_${randomUUID().replaceAll('-', '')}`
  await admin.query(`CREATE SCHEMA ${schema}`)
  const pool = new Pool({ connectionString: databaseURL, options: `-c search_path=${schema}`, max: 2 })
  const { workspacePool } = await import('../lib/workspace-db')
  const previousWorkspace = { connectionString: workspacePool.options.connectionString, options: workspacePool.options.options }
  Object.assign(workspacePool.options, { connectionString: databaseURL, options: `-c search_path=${schema}` })
  try {
    await pool.query(`CREATE TABLE "user" (id text PRIMARY KEY);
      INSERT INTO "user" VALUES ('alice'),('bob'),('carol');
      CREATE TABLE byos_connections (id uuid PRIMARY KEY, "ownerId" text, "workspaceId" text, "removedAt" timestamptz, "modelCatalog" jsonb);
      CREATE TABLE byos_bindings ("connectionId" uuid, "modelId" text);
      CREATE TABLE bots (id uuid PRIMARY KEY, "workspaceId" uuid NOT NULL, "ownerId" text);
      CREATE TABLE mikka_workspaces (id uuid PRIMARY KEY,kind text NOT NULL CHECK (kind IN ('personal','team')), "requireTwoFactor" boolean, "twoFactorRequiredAt" timestamptz);
      CREATE TABLE mikka_workspace_members ("workspaceId" uuid,"userId" text,status text);
      CREATE TABLE bot_device_models (device_id uuid);
      CREATE TABLE bot_model_choices ("ownerId" text NOT NULL, "workspaceId" uuid NOT NULL, "botKey" text NOT NULL, "bindingId" uuid, PRIMARY KEY ("ownerId","workspaceId","botKey"));
      CREATE TABLE agent_runs (id uuid PRIMARY KEY, "userId" text NOT NULL, "botId" uuid, "workspaceId" uuid, "deviceId" uuid, "agentDefinition" jsonb, status text NOT NULL, "stopRequestedAt" timestamptz, "leaseExpiresAt" timestamptz, "updatedAt" timestamptz)`)
    await pool.query(await readFile(new URL('../drizzle/20261101020201_workspace_personal_policies.sql', import.meta.url), 'utf8'))
    await pool.query(await readFile(new URL('../drizzle/20261109035020_organization_governance.sql', import.meta.url), 'utf8'))
    await pool.query(await readFile(new URL('../drizzle/20261206210000_member_outbox_seat_sync_recovery.sql', import.meta.url), 'utf8'))
    const migration = await readFile(new URL('../drizzle/20261101021000_model_api_keys.sql', import.meta.url), 'utf8')
    await pool.query(migration)
    await pool.query(migration)
    const webSearchPreference = await readFile(new URL('../drizzle/20261127230400_api_key_web_search_preference.sql', import.meta.url), 'utf8')
    await pool.query(webSearchPreference)
    await pool.query(webSearchPreference)
    const choiceMigration = await readFile(new URL('../drizzle/20261101021100_bot_api_key_choice.sql', import.meta.url), 'utf8')
    await pool.query(choiceMigration)
    await pool.query(choiceMigration)
    await pool.query(await readFile(new URL('../drizzle/20261230043322_preserve_bot_model_choices.sql', import.meta.url), 'utf8'))
    const errorMigration = await readFile(new URL('../drizzle/20261102120000_model_api_key_models_error.sql', import.meta.url), 'utf8')
    await pool.query(errorMigration)
    await pool.query(errorMigration)
    const responsesMigration = await readFile(new URL('../drizzle/20261102190000_model_api_key_responses_api.sql', import.meta.url), 'utf8')
    await pool.query(responsesMigration)
    await pool.query(responsesMigration)
    const enabledMigration = await readFile(new URL('../drizzle/20261108120101_enabled_models.sql', import.meta.url), 'utf8')
    await pool.query(enabledMigration)
    await pool.query(enabledMigration)
    // Decision 2026-11-15-1900: a chat's Mikka 额度 model.
    const creditsMigration = await readFile(new URL('../drizzle/20261115175552_bot_model_choices_credits_model.sql', import.meta.url), 'utf8')
    await pool.query(creditsMigration)
    await pool.query(creditsMigration)
    // Decision 2026-11-15-2000: a custom endpoint's turned-off request features; replays cleanly.
    const gatewayMigration = await readFile(new URL('../drizzle/20261115204738_model_gateway_tokens.sql', import.meta.url), 'utf8')
    await pool.query(gatewayMigration)
    await pool.query(gatewayMigration)
    await pool.query(await readFile(new URL('../drizzle/20261125234000_chat_model_modes_and_preferred_routes.sql', import.meta.url), 'utf8'))
    const daybreakMigration = await readFile(new URL('../drizzle/20261126165656_daybreak_access_and_choice.sql', import.meta.url), 'utf8')
    await pool.query(daybreakMigration)
    await pool.query(daybreakMigration)
    // Decision 2026-11-23: multiple API keys per preset provider + persisted defaultEffort; replays cleanly.
    await pool.query('CREATE TABLE IF NOT EXISTS model_order_settings ("ownerId" text NOT NULL, "workspaceId" uuid NOT NULL, PRIMARY KEY ("ownerId","workspaceId"))')
    const multiKeyMigration = await readFile(new URL('../drizzle/20261124010135_multi_api_keys_and_default_effort.sql', import.meta.url), 'utf8')
    await pool.query(multiKeyMigration)
    await pool.query(multiKeyMigration)
    // Decision 2026-11-27-1740: the migration withdraws every share, and what relied on another person's key.
    await pool.query('CREATE TABLE IF NOT EXISTS model_order_entries (id uuid PRIMARY KEY, "ownerId" text NOT NULL, "workspaceId" uuid NOT NULL, position integer NOT NULL, harness text NOT NULL, model text NOT NULL, "sourceKind" text NOT NULL, "sourceId" uuid NOT NULL)')
    const legacyKey = randomUUID(), legacyWorkspace = randomUUID(), legacyRun = randomUUID(), ownRun = randomUUID()
    await pool.query(`INSERT INTO model_api_keys (id,"ownerId",provider,protocol,ciphertext,iv,"keyVersion",last4) VALUES ($1,'bob','deepseek','openai','x','x',1,'abcd')`, [legacyKey])
    await pool.query('INSERT INTO model_api_key_shares ("keyId","workspaceId") VALUES ($1,$2)', [legacyKey, legacyWorkspace])
    await pool.query(`INSERT INTO agent_runs (id,"userId",status,"agentDefinition") VALUES ($1,'carol','running',$3),($2,'bob','running',$3)`, [legacyRun, ownRun, JSON.stringify({ apiKey: { keyId: legacyKey, model: 'm' } })])
    await pool.query(`INSERT INTO bot_model_choices ("ownerId","workspaceId","botKey","apiKeyId","apiKeyModel") VALUES ('carol',$1,'coordinator',$2,'m'),('bob',$1,'coordinator',$2,'m')`, [legacyWorkspace, legacyKey])
    await pool.query(`INSERT INTO model_order_entries VALUES ($1,'carol',$3,0,'codex','m','api_key',$2),($4,'bob',$3,0,'codex','m','api_key',$2)`, [randomUUID(), legacyKey, legacyWorkspace, randomUUID()])
    const personalOrWorkspace = await readFile(new URL('../drizzle/20261127173719_model_api_keys_personal_or_workspace.sql', import.meta.url), 'utf8')
    await pool.query(personalOrWorkspace)
    await pool.query(personalOrWorkspace)
    const protocolsAndHeaders = await readFile(new URL('../drizzle/20261201134506_model_api_key_protocols_and_custom_headers.sql', import.meta.url), 'utf8')
    await pool.query(protocolsAndHeaders)
    await pool.query(protocolsAndHeaders)
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM model_api_key_shares')).rows[0].n, 0, 'every share row is withdrawn')
    await assert.rejects(pool.query('INSERT INTO model_api_key_shares ("keyId","workspaceId") VALUES ($1,$2)', [legacyKey, legacyWorkspace]), { code: '23514' }, 'and none can be added again')
    assert.deepEqual((await pool.query('SELECT "userId","stopRequestedAt" IS NOT NULL AS stopped FROM agent_runs WHERE id=ANY($1::uuid[]) ORDER BY "userId"', [[legacyRun, ownRun]])).rows,
      [{ userId: 'bob', stopped: false }, { userId: 'carol', stopped: true }], 'only the run on another person\'s key stops')
    assert.deepEqual((await pool.query('SELECT "ownerId","apiKeyId" FROM bot_model_choices WHERE "workspaceId"=$1 ORDER BY "ownerId"', [legacyWorkspace])).rows,
      [{ ownerId: 'bob', apiKeyId: legacyKey }, { ownerId: 'carol', apiKeyId: null }], 'only a choice naming another person\'s key is cleared')
    assert.deepEqual((await pool.query('SELECT "ownerId" FROM model_order_entries WHERE "sourceId"=$1', [legacyKey])).rows, [{ ownerId: 'bob' }])
    await pool.query('DELETE FROM agent_runs; DELETE FROM bot_model_choices; DELETE FROM model_order_entries; DELETE FROM model_api_keys')

    const personal = { id: randomUUID(), kind: 'personal' as const, name: 'Personal' }
    const team = { id: randomUUID(), kind: 'team' as const, name: 'Team workspace' }
    await pool.query('INSERT INTO mikka_workspaces(id,kind) VALUES ($1,$2),($3,$4)', [personal.id, personal.kind, team.id, team.kind])
    await pool.query('INSERT INTO mikka_workspace_members VALUES ($1,\'alice\',\'active\'),($1,\'bob\',\'active\'),($1,\'carol\',\'active\')', [team.id])
    assert.equal((await store.listApiKeys(pool, 'alice', personal)).apiKeyWebSearch, false)
    await store.setApiKeyWebSearch(pool, 'alice', true)
    assert.equal((await store.listApiKeys(pool, 'alice', team)).apiKeyWebSearch, true)
    assert.equal((await store.listApiKeys(pool, 'bob', team)).apiKeyWebSearch, false)
    await store.setApiKeyWebSearch(pool, 'alice', false)
    assert.equal((await store.listApiKeys(pool, 'alice', personal)).apiKeyWebSearch, false)
    // A personal workspace uses its owner's credentials; the team also has its own key, added by an admin.

    // A rejected key is never stored.
    const calls: { url: string; headers: Record<string, string> }[] = []
    const fetchWith = (response: () => Response) => (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), headers: init?.headers as Record<string, string> })
      return response()
    }) as typeof fetch
    await assert.rejects(store.addApiKey(pool, 'alice', { provider: 'deepseek', apiKey: wrongKey }, { env, fetch: fetchWith(() => new Response('{}', { status: 401 })) }), { code: 'apiKeyInvalid' })
    await assert.rejects(store.addApiKey(pool, 'alice', { provider: 'deepseek', apiKey: downKey }, { env, fetch: fetchWith(() => new Response('', { status: 503 })) }), { code: 'apiKeyUnverifiable' })
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM model_api_keys')).rows[0].n, 0)
    assert.equal(calls[0].url, 'https://api.deepseek.com/models')
    assert.equal(calls[0].headers.authorization, `Bearer ${wrongKey}`)

    // A preset key: checked, listed, sealed, last four only.
    const secret = firstKey
    let anthropic = await store.addApiKey(pool, 'alice', { provider: 'anthropic', apiKey: secret }, { env, fetch: fetchWith(() => models(['claude-opus-5-5', 'claude-sonnet-5-5'])) })
    assert.equal(calls.at(-1)!.headers['x-api-key'], secret)
    assert.deepEqual({ ...anthropic, id: undefined }, { id: undefined, provider: 'anthropic', name: null, baseUrl: null, protocol: 'anthropic', last4: firstKey.slice(-4), models: ['claude-opus-5-5', 'claude-sonnet-5-5'], modelsError: null, responsesApi: true })
    const raw = (await pool.query('SELECT * FROM model_api_keys WHERE id=$1', [anthropic.id])).rows[0]
    assert.ok(!JSON.stringify(raw).includes(secret), 'stored sealed')
    // Additional keys and explicit replacements both get their own authorization id.
    const secondAnthropic = await store.addApiKey(pool, 'alice', { provider: 'anthropic', name: 'Secondary', apiKey: newKey }, { env, fetch: fetchWith(() => models(['claude-opus-5-5'])) })
    assert.notEqual(secondAnthropic.id, anthropic.id)
    assert.equal(secondAnthropic.name, 'Secondary')
    await store.removeApiKey(pool, 'alice', secondAnthropic.id)
    const replaced = await store.addApiKey(pool, 'alice', { provider: 'anthropic', apiKey: newKey, replaceId: anthropic.id }, { env, fetch: fetchWith(() => models(['claude-opus-5-5'])) })
    assert.notEqual(replaced.id, anthropic.id)
    await assert.rejects(store.openGatewayApiKey(pool, anthropic.id, env), { code: 'apiKeyNotFound' })
    assert.equal(replaced.last4, newKey.slice(-4))
    anthropic = replaced
    const renamed = await store.updateApiKey(pool, 'alice', anthropic.id, { name: 'Primary Anthropic' }, { env })
    assert.equal(renamed.id, anthropic.id)
    assert.equal(renamed.name, 'Primary Anthropic')
    assert.equal(renamed.last4, newKey.slice(-4))
    await store.updateApiKey(pool, 'alice', anthropic.id, { name: null }, { env })

    // Custom providers: https on a public address only; the person's own model list wins.
    await assert.rejects(store.addApiKey(pool, 'alice', { provider: 'custom', name: 'Internal', baseUrl: 'http://example.com/v1', protocol: 'openai', apiKey: customKey }, { env, fetch: fetchWith(() => models([])) }), { code: 'apiKeyBaseUrlInvalid' })
    await assert.rejects(store.addApiKey(pool, 'alice', { provider: 'custom', name: 'Internal', baseUrl: 'https://10.0.0.8/v1', protocol: 'openai', apiKey: customKey }, { env, fetch: fetchWith(() => models([])) }), { code: 'apiKeyBaseUrlInvalid' })
    await assert.rejects(store.addApiKey(pool, 'alice', { provider: 'custom', name: 'Internal', baseUrl: 'https://llm.internal.example/v1', protocol: 'openai', apiKey: customKey }, { env, fetch: fetchWith(() => models([])), resolve: async () => ['192.168.1.4'] }), { code: 'apiKeyBaseUrlInvalid' })
    await assert.rejects(store.addApiKey(pool, 'alice', { provider: 'custom', name: 'Local', baseUrl: 'http://127.0.0.1:9/v1', protocol: 'openai', apiKey: customKey }, { env: { ...env, MIKKA_MODEL_KEY_LOOPBACK: '1', VERCEL: '1' }, fetch: fetchWith(() => models([])) }), { code: 'apiKeyBaseUrlInvalid' })
    const gateway = await store.addApiKey(pool, 'bob', { provider: 'custom', name: 'Gateway', baseUrl: 'https://gateway.example.com/v1/', protocol: 'openai', apiKey: gatewayKey, models: ['qwen-max', 'qwen-max'] }, { env, fetch: fetchWith(() => models(['a', 'b'])), resolve: async () => ['93.184.216.34'] })
    // LiteLLM converts the CLI protocol; adding a key only reads its model catalogue.
    assert.equal(calls.at(-1)!.url, 'https://gateway.example.com/v1/models')
    assert.equal(gateway.responsesApi, true)
    assert.deepEqual([gateway.baseUrl, gateway.protocol, gateway.models], ['https://gateway.example.com/v1', 'openai', ['qwen-max']])
    // Decision 2026-11-15-2000: the owner turns off request features the provider rejects; only the off ones are kept.
    assert.equal(gateway.features, undefined, 'every feature on by default')
    await store.setApiKeyFeatures(pool, 'bob', gateway.id, { thinking: false, strict: true })
    assert.deepEqual((await store.openGatewayApiKey(pool, gateway.id, env)).features, { thinking: false })
    await assert.rejects(store.setApiKeyFeatures(pool, 'alice', gateway.id, { thinking: false }), { code: 'apiKeyNotFound' }, 'only the owner')
    await store.setApiKeyFeatures(pool, 'bob', gateway.id, {})
    assert.deepEqual((await store.openGatewayApiKey(pool, gateway.id, env)).features, {})
    const local = await store.addApiKey(pool, 'bob', { provider: 'custom', name: 'Local', baseUrl: 'http://127.0.0.1:8787', protocol: 'anthropic', apiKey: localKey }, { env: { ...env, MIKKA_MODEL_KEY_LOOPBACK: '1' }, fetch: fetchWith(() => models(['glm-5'])) })
    assert.equal(calls.at(-1)!.url, 'http://127.0.0.1:8787/v1/models')

    // 重新获取模型 (decision 2026-11-02-1200): the stored key asks the provider again; its answer is the list.
    const refetched = await store.refreshApiKeyModels(pool, 'alice', anthropic.id, { env, fetch: fetchWith(() => models(['claude-opus-5-5', 'claude-haiku-5-5'])) })
    assert.equal(refetched.id, anthropic.id)
    assert.deepEqual([calls.at(-1)!.url, calls.at(-1)!.headers['x-api-key']], ['https://api.anthropic.com/v1/models?limit=1000', newKey])
    assert.deepEqual([refetched.models, refetched.modelsError], [['claude-opus-5-5', 'claude-haiku-5-5'], null])
    // Detection (#2938) reads the provider's model list only: connecting, replacing and re-reading a key never sends a paid request.
    assert.ok(calls.every(call => new URL(call.url).pathname.endsWith('/models')), 'only the model list is read')
    // A failed answer keeps the last list and says why, for the key's row; a good one clears the reason.
    const refused = await store.refreshApiKeyModels(pool, 'alice', anthropic.id, { env, fetch: fetchWith(() => new Response('{}', { status: 401 })) })
    assert.deepEqual([refused.models, refused.modelsError], [['claude-opus-5-5', 'claude-haiku-5-5'], 'invalid'])
    assert.equal((await store.refreshApiKeyModels(pool, 'alice', anthropic.id, { env, fetch: fetchWith(() => new Response('', { status: 503 })) })).modelsError, 'unavailable')
    assert.equal((await store.listApiKeys(pool, 'alice', personal)).keys[0].modelsError, 'unavailable', 'the page reads the reason')
    assert.equal((await store.refreshApiKeyModels(pool, 'alice', anthropic.id, { env, fetch: fetchWith(() => models(['claude-opus-5-5'])) })).modelsError, null)
    // Only the owner asks; a custom provider that lists nothing keeps the models it was added with.
    await assert.rejects(store.refreshApiKeyModels(pool, 'bob', anthropic.id, { env, fetch: fetchWith(() => models(['x'])) }), { code: 'apiKeyNotFound' })
    assert.deepEqual((await store.refreshApiKeyModels(pool, 'bob', gateway.id, { env, fetch: fetchWith(() => models([])), resolve: async () => ['93.184.216.34'] })).models, ['qwen-max'])
    // DNS rebinding: the custom provider's name now points inside; the refetch asks nothing and keeps the list.
    let asked = false
    const rebound = await store.refreshApiKeyModels(pool, 'bob', gateway.id, { env, fetch: fetchWith(() => { asked = true; return models(['x']) }), resolve: async () => ['10.0.0.8'] })
    assert.equal(asked, false, 'a provider whose host resolves to a private address is not asked')
    assert.deepEqual([rebound.models, rebound.modelsError], [['qwen-max'], 'unavailable'])
    assert.deepEqual((await store.refreshApiKeyModels(pool, 'alice', anthropic.id, { env, fetch: fetchWith(() => models([])) })).models, [], 'a preset that lists nothing has nothing')
    await store.refreshApiKeyModels(pool, 'alice', anthropic.id, { env, fetch: fetchWith(() => models(['claude-opus-5-5'])) })

    // Decision 2026-11-27-1740: a person's key is never shared into a workspace; a team
    // workspace adds its own key, sealed to the workspace and recorded with who added it.
    const teamKey = fakeKey('team')
    const workspaceOwner = { workspaceId: team.id }
    const teamGateway = await store.addApiKey(pool, workspaceOwner, { provider: 'custom', name: 'Team gateway', baseUrl: 'https://team.example.com/v1', protocol: 'openai', apiKey: teamKey, models: ['team-model'] },
      { env, addedBy: 'bob', fetch: fetchWith(() => models(['team-model'])), resolve: async () => ['93.184.216.34'] })
    assert.deepEqual((await pool.query('SELECT "ownerId","workspaceId"::text AS "workspaceId","addedBy" FROM model_api_keys WHERE id=$1', [teamGateway.id])).rows[0],
      { ownerId: null, workspaceId: team.id, addedBy: 'bob' })
    assert.equal((await store.openGatewayApiKey(pool, teamGateway.id, env)).apiKey, teamKey)
    await assert.rejects(pool.query('UPDATE model_api_keys SET "ownerId"=\'bob\' WHERE id=$1', [teamGateway.id]), { code: '23514' }, 'a key is a person\'s or a workspace\'s, never both')
    // It is not its adder's: Bob cannot manage it as his own; the workspace (through its admin, checked by the action) can.
    await assert.rejects(store.updateApiKey(pool, 'bob', teamGateway.id, { name: 'Mine now' }, { env }), { code: 'apiKeyNotFound' })
    await assert.rejects(store.setApiKeyFeatures(pool, 'bob', teamGateway.id, { thinking: false }), { code: 'apiKeyNotFound' })
    assert.deepEqual(await store.removeApiKey(pool, 'bob', teamGateway.id), { removed: false })
    assert.equal((await store.updateApiKey(pool, workspaceOwner, teamGateway.id, { name: 'Team' }, { env })).name, 'Team')
    await assert.rejects(store.updateApiKey(pool, { workspaceId: personal.id }, teamGateway.id, { name: 'Elsewhere' }, { env }), { code: 'apiKeyNotFound' }, 'another workspace does not own it')
    // A person's key cannot be rotated into the workspace, nor the workspace's into a person.
    await assert.rejects(store.addApiKey(pool, workspaceOwner, { provider: 'custom', name: 'Taken', baseUrl: 'https://gateway.example.com/v1', protocol: 'openai', apiKey: gatewayKey, replaceId: gateway.id },
      { env, fetch: fetchWith(() => models(['qwen-max'])), resolve: async () => ['93.184.216.34'] }), { code: 'apiKeyNotFound' })
    await assert.rejects(store.addApiKey(pool, 'bob', { provider: 'custom', name: 'Taken', baseUrl: 'https://team.example.com/v1', protocol: 'openai', apiKey: teamKey, replaceId: teamGateway.id },
      { env, fetch: fetchWith(() => models(['team-model'])), resolve: async () => ['93.184.216.34'] }), { code: 'apiKeyNotFound' })

    // The page: an admin manages the workspace's keys under 工作区连接 (`shared: true`, one-release name); a member only their own.
    const bobPage = await store.listApiKeys(pool, 'bob', team, true)
    assert.deepEqual(bobPage.keys.map(key => [key.name, key.shared]), [['Gateway', false], ['Local', false], ['Team', true]])
    assert.equal(bobPage.canShare, true)
    assert.deepEqual(bobPage.sharedKeys, [])
    assert.ok(!JSON.stringify(bobPage).includes('test-'), 'views never carry the key')
    const carolPage = await store.listApiKeys(pool, 'carol', team)
    assert.deepEqual(carolPage.sharedKeys.map(key => [key.id, key.ownerName]), [[teamGateway.id, team.name]])
    assert.deepEqual([carolPage.keys, carolPage.canShare], [[], false], 'a member who is not an admin manages only their own keys')
    assert.equal((await store.listApiKeys(pool, 'bob', personal, true)).canShare, false, 'a personal workspace has no workspace connections')

    // The picker: the person's own keys first, then the workspace's own; never another member's personal key.
    assert.deepEqual((await store.usableApiKeys(pool, 'alice', team.id)).map(key => [key.provider, key.mine, key.workspace]), [['anthropic', true, false], ['custom', false, true]])
    assert.deepEqual((await store.usableApiKeys(pool, 'carol', team.id)).map(key => [key.id, key.ownerId]), [[teamGateway.id, team.id]], 'Carol gets the workspace\'s key, never Alice\'s or Bob\'s')
    assert.deepEqual((await store.usableApiKeys(pool, 'bob', team.id)).map(key => [key.name, key.mine]), [['Gateway', true], ['Local', true], ['Team', false]])
    assert.deepEqual((await store.usableApiKeys(pool, 'alice', personal.id)).map(key => key.provider), ['anthropic'], 'the workspace key stays in its workspace')
    assert.deepEqual(await store.usableApiKeys(pool, 'alice', team.id, gateway.id), [], 'Bob\'s personal key is never selectable by Alice')
    // 团队权限 › 订阅与 API Key: on (the default), a member's own keys first, then the workspace's;
    // off, runs in this workspace get the workspace's keys only. Other workspaces are untouched.
    await pool.query('INSERT INTO workspace_personal_policies ("workspaceId",subscriptions) VALUES ($1,false)', [team.id])
    assert.deepEqual((await store.usableApiKeys(pool, 'alice', team.id)).map(key => key.id), [teamGateway.id], 'off: only the workspace key')
    assert.deepEqual(await store.usableApiKeys(pool, 'alice', team.id, anthropic.id), [], 'off: her own key cannot be selected here')
    assert.deepEqual((await store.usableApiKeys(pool, 'alice', personal.id)).map(key => key.id), [anthropic.id], 'her own workspace keeps her key')
    await assert.rejects(store.openApiKeyForChat(pool, 'alice', team.id, anthropic.id, env), { code: 'apiKeyNotFound' }, 'off: Bot chat cannot open her own key here')
    await pool.query('UPDATE workspace_personal_policies SET subscriptions=true WHERE "workspaceId"=$1', [team.id])
    assert.deepEqual((await store.usableApiKeys(pool, 'alice', team.id)).map(key => key.id), [anthropic.id, teamGateway.id], 'on: her own first, then the workspace\'s')
    const anotherWorkspace = { id: randomUUID(), kind: 'team' as const, name: 'Team workspace' }
    await pool.query('INSERT INTO mikka_workspaces(id,kind) VALUES ($1,$2)', [anotherWorkspace.id, anotherWorkspace.kind])
    assert.deepEqual((await store.usableApiKeys(pool, 'alice', anotherWorkspace.id)).map(key => [key.id, key.mine]), [[anthropic.id, true]], 'an own key works in another workspace')
    assert.equal((await store.listApiKeys(pool, 'alice', anotherWorkspace)).keys.some(key => key.id === anthropic.id), true, 'the account key is still manageable in the other workspace')

    // The real catalogue trigger marks a newly reported model disabled. Keep
    // it in both catalogues so dropping modelSettings cannot pass by omission.
    const disabledModel = 'fixture-disabled-api-key-model'
    await pool.query('UPDATE model_api_keys SET models=models || $2::jsonb WHERE id=ANY($1::uuid[])', [[anthropic.id, teamGateway.id], JSON.stringify([disabledModel])])
    const catalogues = (await pool.query('SELECT id,models,"modelSettings" FROM model_api_keys WHERE id=ANY($1::uuid[])', [[anthropic.id, teamGateway.id]])).rows
    assert.equal(catalogues.length, 2)
    for (const key of catalogues) {
      assert.ok(key.models.includes(disabledModel))
      assert.deepEqual(key.modelSettings.models[disabledModel], { enabled: false, fresh: true, manual: false })
    }
    const governedScope = { ownerId: 'alice', workspaceId: team.id }
    assert.deepEqual((await store.usableApiKeys(pool, 'alice', team.id, anthropic.id)).map(key => [key.mine, key.models]), [[true, ['claude-opus-5-5']]], 'disabled models stay hidden')
    assert.deepEqual((await store.listApiKeys(pool, 'alice', team)).sharedKeys.map(key => key.models), [['team-model']])
    assert.deepEqual((await store.usableApiKeys(pool, 'alice', team.id, teamGateway.id)).map(key => key.models), [['team-model']], 'the workspace key gets the same enabled-model filter')
    // Allowing API keys as a model source keeps owner and workspace boundaries intact.
    const organization = randomUUID()
    await pool.query('INSERT INTO mikka_organizations(id,name,"createdBy") VALUES ($1,\'Fixture organization\',\'bob\')', [organization])
    await pool.query('INSERT INTO mikka_organization_workspaces("workspaceId","organizationId") VALUES ($1,$2)', [team.id, organization])
    await pool.query(`INSERT INTO mikka_organization_resource_policies("organizationId","allowedModelProviders") VALUES ($1,'["api-key"]')`, [organization])
    assert.deepEqual((await store.usableApiKeys(pool, 'alice', team.id)).map(key => key.id), [anthropic.id, teamGateway.id])
    await assert.rejects(store.setBotApiKeyChoice(pool, governedScope, null, teamGateway.id, disabledModel), { code: 'executionModelUnknown' })
    assert.deepEqual(await store.setBotApiKeyChoice(pool, governedScope, null, teamGateway.id, 'team-model'), { keyId: teamGateway.id, model: 'team-model', harnesses: ['claude_code', 'codex'] })
    assert.equal((await store.openApiKeyForChat(pool, 'alice', team.id, teamGateway.id, env)).keyOwnerId, team.id)
    await assert.rejects(store.openApiKeyForChat(pool, 'alice', team.id, gateway.id, env), { code: 'apiKeyNotFound' }, 'another member\'s personal key never opens for Alice')
    await assert.rejects(store.setBotApiKeyChoice(pool, governedScope, null, gateway.id, 'qwen-max'), { code: 'executionModelUnknown' })
    await pool.query(`UPDATE mikka_organization_resource_policies SET "allowedModelProviders"='[]' WHERE "organizationId"=$1`, [organization])
    for (const key of [anthropic, teamGateway]) {
      await assert.rejects(store.openApiKeyForChat(pool, 'alice', team.id, key.id, env), { detail: 'access_denied' })
    }
    await pool.query('DELETE FROM mikka_organizations WHERE id=$1', [organization])

    // A bot's saved model can be an API key's: usable here, reaching bot chats, a model the key lists.
    const scope = { ownerId: 'alice', workspaceId: team.id }
    const aliceBot = randomUUID()
    await pool.query('INSERT INTO bots (id,"workspaceId","ownerId") VALUES ($1,$2,$3)', [aliceBot, team.id, 'alice'])
    await assert.rejects(store.setBotApiKeyChoice(pool, scope, aliceBot, anthropic.id, 'not-listed'), { code: 'executionModelUnknown' })
    await assert.rejects(store.setBotApiKeyChoice(pool, scope, randomUUID(), anthropic.id, 'claude-opus-5-5'), { code: 'botNotFound' })
    assert.deepEqual(await store.setBotApiKeyChoice(pool, scope, aliceBot, teamGateway.id, 'team-model'), { keyId: teamGateway.id, model: 'team-model', harnesses: ['claude_code', 'codex'] })
    assert.deepEqual(await store.setBotApiKeyChoice(pool, scope, null, anthropic.id, 'claude-opus-5-5'), { keyId: anthropic.id, model: 'claude-opus-5-5', harnesses: ['claude_code'] })
    const savedChoice = async (botKey: string) => (await pool.query(`SELECT "apiKeyId","apiKeyModel" FROM bot_model_choices
      WHERE "ownerId"=$1 AND "workspaceId"=$2 AND "botKey"=$3`, [scope.ownerId, scope.workspaceId, botKey])).rows[0]
    assert.deepEqual(await savedChoice(aliceBot), { apiKeyId: teamGateway.id, apiKeyModel: 'team-model' })
    await assert.rejects(pool.query(`INSERT INTO bot_model_choices VALUES ('alice',$1,'both',$2,$3,'m')`, [team.id, randomUUID(), anthropic.id]), { code: '23514' }, 'a choice is a binding or a key, not both')
    // A run uses the chosen model in its own workspace even when chat names another key.
    const { runCredentialSource } = await import('../lib/run-credential-source')
    const coordinator = (workspaceId: string) => runCredentialSource(pool, { ownerId: 'alice', workspaceId,
      harness: 'codex', model: 'team-model', keyId: teamGateway.id, subscription: null })
    await store.setBotApiKeyChoice(pool, scope, null, teamGateway.id, 'team-model')
    assert.deepEqual(await savedChoice('coordinator'), { apiKeyId: teamGateway.id, apiKeyModel: 'team-model' })
    await store.setBotApiKeyChoice(pool, scope, null, anthropic.id, 'claude-opus-5-5')
    await pool.query('UPDATE workspace_personal_policies SET subscriptions=false WHERE "workspaceId"=$1', [team.id])
    assert.deepEqual((await coordinator(team.id)).apiKey, { keyId: teamGateway.id, model: 'team-model' })
    await pool.query('UPDATE workspace_personal_policies SET subscriptions=true WHERE "workspaceId"=$1', [team.id])
    assert.equal((await coordinator(anotherWorkspace.id)).apiKey, undefined)
    // An Anthropic-only custom provider serves threads, not bot chats.
    await assert.rejects(store.setBotApiKeyChoice(pool, { ownerId: 'bob', workspaceId: team.id }, null, local.id, 'glm-5'), { code: 'executionModelUnknown' })
    // Each bot-chat model call opens the key again through the same rule.
    assert.deepEqual(await store.openApiKeyForChat(pool, 'alice', team.id, teamGateway.id, env), { apiKey: teamKey, baseUrl: 'https://team.example.com/v1', keyOwnerId: team.id, provider: 'custom', protocol: 'openai', responsesApi: true })
    await pool.query('UPDATE mikka_workspace_members SET status=\'suspended\' WHERE "workspaceId"=$1 AND "userId"=\'alice\'', [team.id])
    await assert.rejects(store.openApiKeyForChat(pool, 'alice', team.id, teamGateway.id, env), { code: 'apiKeyNotFound' }, 'a suspended member loses the workspace key')
    await pool.query('UPDATE mikka_workspace_members SET status=\'active\' WHERE "workspaceId"=$1 AND "userId"=\'alice\'', [team.id])
    await pool.query('UPDATE mikka_workspace_members SET status=\'suspended\' WHERE "workspaceId"=$1 AND "userId"=\'bob\'', [team.id])
    assert.equal((await store.openApiKeyForChat(pool, 'alice', team.id, teamGateway.id, env)).keyOwnerId, team.id, 'the adder leaving keeps the workspace key')
    await pool.query('UPDATE mikka_workspace_members SET status=\'active\' WHERE "workspaceId"=$1 AND "userId"=\'bob\'', [team.id])
    assert.equal((await store.openApiKeyForChat(pool, 'alice', team.id, anthropic.id, env)).baseUrl, 'https://api.anthropic.com/v1')
    assert.equal((await store.openApiKeyForChat(pool, 'alice', anotherWorkspace.id, anthropic.id, env)).keyOwnerId, 'alice', 'Bot chat uses its own key across workspaces')
    await assert.rejects(store.openApiKeyForChat(pool, 'carol', team.id, anthropic.id, env), { code: 'apiKeyNotFound' })

    // Run authorization: only an active run on its owner's own key, or on its workspace's key.
    const teamBot = randomUUID(), personalBot = randomUUID()
    await pool.query('INSERT INTO bots VALUES ($1,$2),($3,$4)', [teamBot, team.id, personalBot, personal.id])
    const run = randomUUID(), done = randomUUID(), carolRun = randomUUID(), loose = randomUUID(), workspaceRun = randomUUID(), borrowedRun = randomUUID()
    await pool.query(`INSERT INTO agent_runs (id,"userId","botId",status) VALUES ($1,'alice',$2,'running'),($3,'alice',$2,'succeeded'),($4,'carol',$2,'queued'),($5,'bob',NULL,'running'),($6,'alice',$2,'running'),($7,'carol',$2,'running')`,
      [run, teamBot, done, carolRun, loose, workspaceRun, borrowedRun])
    const workspaceDefinition = freezeWorkerDefinition({ harness: 'codex', instructions: '', prompt: 'Team task', parent: null, executionId: null, model: 'team-model', apiKey: { keyId: teamGateway.id, model: 'team-model' } })
    await pool.query('UPDATE agent_runs SET "agentDefinition"=$1 WHERE id=ANY($2::uuid[])', [JSON.stringify(workspaceDefinition), [workspaceRun, carolRun]])
    const borrowedDefinition = freezeWorkerDefinition({ harness: 'claude_code', instructions: '', prompt: 'Borrowed task', parent: null, executionId: null, model: 'claude-opus-5-5', apiKey: { keyId: anthropic.id, model: 'claude-opus-5-5' } })
    await pool.query('UPDATE agent_runs SET "agentDefinition"=$1 WHERE id=$2', [JSON.stringify(borrowedDefinition), borrowedRun])
    const stopped = async (id: string) => Boolean((await pool.query('SELECT "stopRequestedAt" FROM agent_runs WHERE id=$1', [id])).rows[0].stopRequestedAt)
    assert.deepEqual(await store.validateRunApiKey(pool, run, anthropic.id), { ownerId: 'alice', workspaceId: team.id })
    const otherBot = randomUUID(), otherRun = randomUUID()
    await pool.query('INSERT INTO bots (id,"workspaceId","ownerId") VALUES ($1,$2,$3)', [otherBot, anotherWorkspace.id, 'alice'])
    await pool.query('INSERT INTO agent_runs (id,"userId","botId",status) VALUES ($1,$2,$3,\'running\')', [otherRun, 'alice', otherBot])
    assert.equal((await store.validateRunApiKey(pool, otherRun, anthropic.id)).ownerId, 'alice', 'an Agent uses its own key across workspaces')
    await assert.rejects(store.validateRunApiKey(pool, otherRun, teamGateway.id), { code: 'apiKeyNotFound' }, 'a workspace key never serves a run in another workspace')
    await assert.rejects(store.validateRunApiKey(pool, run, teamGateway.id), { code: 'apiKeyNotFound' }, 'an unbound historical run cannot newly take a workspace key')
    assert.deepEqual(await store.validateRunApiKey(pool, workspaceRun, teamGateway.id), { ownerId: team.id, workspaceId: team.id })
    assert.deepEqual(await store.validateRunApiKey(pool, carolRun, teamGateway.id), { ownerId: team.id, workspaceId: team.id }, 'every member\'s run uses the workspace key')
    await assert.rejects(store.validateRunApiKey(pool, done, anthropic.id), { code: 'apiKeyNotFound' }, 'finished runs get nothing')
    await assert.rejects(store.validateRunApiKey(pool, borrowedRun, anthropic.id), { code: 'apiKeyNotFound' }, 'a run frozen on another member\'s personal key gets nothing')
    // Off: a run in the team cannot be handed its owner's own key; the workspace key still serves it.
    await pool.query('UPDATE workspace_personal_policies SET subscriptions=false WHERE "workspaceId"=$1', [team.id])
    await assert.rejects(store.validateRunApiKey(pool, run, anthropic.id), { code: 'apiKeyNotFound' }, 'off: the owner\'s own key is refused at claim')
    assert.deepEqual(await store.validateRunApiKey(pool, workspaceRun, teamGateway.id), { ownerId: team.id, workspaceId: team.id }, 'off: the workspace key still serves')
    assert.equal((await store.validateRunApiKey(pool, otherRun, anthropic.id)).ownerId, 'alice', 'off in one team does not reach another workspace')
    await pool.query('UPDATE workspace_personal_policies SET subscriptions=true WHERE "workspaceId"=$1', [team.id])
    assert.deepEqual(await store.validateRunApiKey(pool, loose, local.id), { ownerId: 'bob', workspaceId: null }, 'a run without a bot may use its owner\'s own key')
    await assert.rejects(store.validateRunApiKey(pool, loose, anthropic.id), { code: 'apiKeyNotFound' })
    // Both CLI protocols are converted by LiteLLM; key authorization is independent of that protocol.
    const deepseekKey = `sk-${randomUUID()}`
    const deepseek = await store.addApiKey(pool, 'alice', { provider: 'deepseek', apiKey: deepseekKey }, { env, fetch: fetchWith(() => models(['deepseek-flash'])) })
    // Its own run, so the runs above keep the keys they were handed.
    const deepRun = randomUUID()
    await pool.query(`INSERT INTO agent_runs (id,"userId","botId",status) VALUES ($1,'alice',$2,'running')`, [deepRun, teamBot])
    assert.deepEqual(await store.validateRunApiKey(pool, deepRun, deepseek.id), { ownerId: 'alice', workspaceId: team.id })
    assert.deepEqual((await store.setBotApiKeyChoice(pool, scope, null, deepseek.id, 'deepseek-flash')).harnesses, ['claude_code', 'codex'])
    await store.setBotApiKeyChoice(pool, scope, null, anthropic.id, 'claude-opus-5-5')
    await store.removeApiKey(pool, 'alice', deepseek.id)
    assert.equal(await stopped(deepRun), true, 'removing the key stops the run that was handed it')
    // The adder leaving the workspace keeps the workspace key and its runs; their own keys' runs there stop.
    const { stopRunsUsingApiKeys } = await import('../lib/model-api-key-runs')
    // Turning the switch off stops runs there on members' own keys, never those on the workspace's key.
    const ownTeamRun = randomUUID()
    await pool.query(`INSERT INTO agent_runs (id,"userId","botId",status) VALUES ($1,'alice',$2,'running')`, [ownTeamRun, teamBot])
    await store.validateRunApiKey(pool, ownTeamRun, anthropic.id)
    assert.equal(await stopRunsUsingApiKeys(pool, { workspaceId: team.id, personalOnly: true }) >= 1, true)
    assert.equal(await stopped(ownTeamRun), true, 'a run on her own key in the team stops')
    assert.equal(await stopped(carolRun), false, 'a run on the workspace key goes on')
    assert.equal(await stopped(otherRun), false, 'a run in another workspace goes on')
    await stopRunsUsingApiKeys(pool, { ownerId: 'bob', workspaceId: team.id })
    assert.equal(await stopped(carolRun), false, 'a workspace key run goes on when its adder leaves')
    assert.deepEqual(await store.validateRunApiKey(pool, carolRun, teamGateway.id), { ownerId: team.id, workspaceId: team.id })
    // A copied ciphertext does not open on another row, nor under another owner.
    await pool.query('UPDATE model_api_keys SET ciphertext=(SELECT ciphertext FROM model_api_keys WHERE id=$1), iv=(SELECT iv FROM model_api_keys WHERE id=$1) WHERE id=$2', [local.id, gateway.id])
    await assert.rejects(store.openGatewayApiKey(pool, gateway.id, env), { code: 'apiKeyNotFound' })
    await pool.query('UPDATE model_api_keys SET "workspaceId"=NULL,"ownerId"=\'bob\' WHERE id=$1', [teamGateway.id])
    await assert.rejects(store.openGatewayApiKey(pool, teamGateway.id, env), { code: 'apiKeyNotFound' }, 'a workspace key handed to a person does not open')
    await pool.query('UPDATE model_api_keys SET "ownerId"=NULL,"workspaceId"=$2 WHERE id=$1', [teamGateway.id, team.id])
    assert.equal((await store.openGatewayApiKey(pool, teamGateway.id, env)).apiKey, teamKey)

    // A Chat Completions provider is accepted without a model-generation probe.
    const chatKey = `sk-${randomUUID()}`
    const probes: string[] = []
    const chatFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      probes.push(`${init?.method ?? 'GET'} ${String(input)}`)
      return models(['chat-1'])
    }) as typeof fetch
    let chatOnly = await store.addApiKey(pool, 'alice', { provider: 'custom', name: 'Chat only', baseUrl: 'https://chat.example.com/v1', protocol: 'openai', apiKey: chatKey }, { env, fetch: chatFetch, resolve: async () => ['93.184.216.34'] })
    assert.deepEqual(probes, ['GET https://chat.example.com/v1/models'])
    assert.deepEqual([chatOnly.responsesApi, chatOnly.models], [true, ['chat-1']])
    assert.deepEqual((await store.setBotApiKeyChoice(pool, scope, null, chatOnly.id, 'chat-1')).harnesses, ['claude_code', 'codex'])
    assert.equal((await store.openApiKeyForChat(pool, 'alice', team.id, chatOnly.id, env)).baseUrl, 'https://chat.example.com/v1')
    assert.equal((await store.refreshApiKeyModels(pool, 'alice', chatOnly.id, { env, fetch: chatFetch, resolve: async () => ['93.184.216.34'] })).responsesApi, true)
    assert.deepEqual(probes, ['GET https://chat.example.com/v1/models', 'GET https://chat.example.com/v1/models'])
    await store.setBotApiKeyChoice(pool, scope, null, anthropic.id, 'claude-opus-5-5')
    // A custom endpoint change revokes active runs. Reordering identical
    // headers must not contact the provider a second time.
    const customHeaders = { 'X-Route': 'test', 'X-A': 'a' }
    const discovery = {
      env, resolve: async () => ['93.184.216.34'],
      fetch: fetchWith(() => Response.json({ data: [{ id: 'chat-1', service_tiers: ['priority'] }] })),
    }
    // While one endpoint edit waits on provider IO, rotate the secret and
    // start a run using the new credential. The stale edit must stop nothing.
    const originalChat = chatOnly.id
    await store.setBotApiKeyChoice(pool, scope, null, originalChat, 'chat-1')
    const preferenceId = randomUUID(), unclaimed = randomUUID(), unrelatedRun = randomUUID()
    await pool.query(`INSERT INTO model_order_entries VALUES ($1,'alice',$2,0,'codex','chat-1','api_key',$3)`, [preferenceId, team.id, originalChat])
    await pool.query(`INSERT INTO agent_runs (id,"userId","workspaceId",status,"agentDefinition") VALUES
      ($1,'alice',$3,'queued',$4),($2,'bob',$3,'queued',$4)`,
    [unclaimed, unrelatedRun, team.id, { apiKey: { keyId: originalChat, model: 'chat-1' } }])
    const chatRun = randomUUID(), rotatedKey = fakeKey('new-chat')
    const lease = new Date(Date.now() + 60_000)
    await assert.rejects(store.updateApiKey(pool, 'alice', chatOnly.id, { customHeaders }, {
      ...discovery,
      fetch: async () => {
        chatOnly = await store.updateApiKey(pool, 'alice', chatOnly.id, { apiKey: rotatedKey }, discovery)
        await pool.query(`INSERT INTO agent_runs (id,"userId","botId",status,"leaseExpiresAt")
          VALUES ($1,'alice',$2,'running',$3)`, [chatRun, teamBot, lease])
        assert.deepEqual(await store.validateRunApiKey(pool, chatRun, chatOnly.id), { ownerId: 'alice', workspaceId: team.id })
        return models(['stale'])
      },
    }), { code: 'apiKeyNotFound' })
    assert.notEqual(chatOnly.id, originalChat)
    await assert.rejects(store.validateRunApiKey(pool, unclaimed, originalChat), { code: 'apiKeyNotFound' })
    await assert.rejects(store.validateRunApiKey(pool, unclaimed, chatOnly.id), { code: 'apiKeyNotFound' })
    assert.equal(await stopped(unclaimed), false, 'claim will terminate with the missing frozen credential')
    assert.equal(await stopped(unrelatedRun), false)
    await assert.rejects(store.openApiKeyForChat(pool, 'alice', team.id, originalChat, env), { code: 'apiKeyNotFound' })
    assert.equal((await savedChoice('coordinator')).apiKeyId, originalChat)
    assert.equal((await pool.query('SELECT "sourceId" FROM model_order_entries WHERE id=$1', [preferenceId])).rows[0].sourceId, originalChat)
    await store.setBotApiKeyChoice(pool, scope, null, anthropic.id, 'claude-opus-5-5')
    const assertStillRunning = async () => {
      const { rows } = await pool.query('SELECT "stopRequestedAt","leaseExpiresAt" FROM agent_runs WHERE id=$1', [chatRun])
      assert.deepEqual(rows, [{ stopRequestedAt: null, leaseExpiresAt: lease }])
      const current = await store.openApiKeyForChat(pool, 'alice', team.id, chatOnly.id, env)
      assert.equal(current.apiKey === rotatedKey, true)
      assert.equal(current.baseUrl, 'https://chat.example.com/v1')
      assert.equal(current.customHeaders, undefined)
    }
    await assertStillRunning()
    // A failure at COMMIT rolls back both the credential write and run revocation.
    await pool.query(`CREATE FUNCTION fail_key_change() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'synthetic key failure'; END $$;
      CREATE CONSTRAINT TRIGGER fail_key_change AFTER UPDATE OR DELETE ON model_api_keys
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fail_key_change()`)
    await assert.rejects(store.updateApiKey(pool, 'alice', chatOnly.id, { customHeaders }, discovery), { code: 'P0001' })
    await assertStillRunning()
    await assert.rejects(store.removeApiKey(pool, 'alice', chatOnly.id), { code: 'P0001' })
    await assertStillRunning()
    // A failed run stop must also roll back a replacement's new endpoint and secret.
    await pool.query(`DROP TRIGGER fail_key_change ON model_api_keys;
      CREATE TRIGGER reject_stop BEFORE UPDATE OF "stopRequestedAt" ON agent_runs
        FOR EACH ROW EXECUTE FUNCTION fail_key_change()`)
    await assert.rejects(store.addApiKey(pool, 'alice', {
      provider: 'custom', name: 'Replacement', protocol: 'openai', baseUrl: 'https://changed.example.com/v1',
      apiKey: fakeKey('replacement'), replaceId: chatOnly.id, customHeaders,
    }, discovery), { code: 'P0001' })
    await assertStillRunning()
    await pool.query('DROP TRIGGER reject_stop ON agent_runs')
    const previousTarget = chatOnly.id
    chatOnly = await store.updateApiKey(pool, 'alice', chatOnly.id, { customHeaders }, discovery)
    assert.notEqual(chatOnly.id, previousTarget)
    await assert.rejects(store.openGatewayApiKey(pool, previousTarget, env), { code: 'apiKeyNotFound' })
    assert.equal(await stopped(chatRun), true)
    assert.equal(calls.at(-1)!.headers['X-Route'], 'test')
    const beforeReorder = calls.length
    const reordered = await store.updateApiKey(pool, 'alice', chatOnly.id, { customHeaders: { 'X-A': 'a', 'X-Route': 'test' } }, discovery)
    assert.equal(reordered.id, chatOnly.id)
    assert.equal(calls.length, beforeReorder)
    const opened = await store.openApiKeyForChat(pool, 'alice', team.id, chatOnly.id, env)
    assert.deepEqual(opened.customHeaders, customHeaders)
    assert.ok(opened.apiKey === rotatedKey)
    assert.deepEqual(opened.modelSpeedModes, { 'chat-1': ['fast'] })
    await store.refreshApiKeyModels(pool, 'alice', chatOnly.id, { ...discovery, fetch: chatFetch })
    assert.equal((await store.openApiKeyForChat(pool, 'alice', team.id, chatOnly.id, env)).modelSpeedModes, undefined)
    const previousUrl = chatOnly.id
    chatOnly = await store.updateApiKey(pool, 'alice', previousUrl, { baseUrl: 'https://changed.example.com/v1' }, discovery)
    assert.notEqual(chatOnly.id, previousUrl)
    assert.equal((await store.openApiKeyForChat(pool, 'alice', team.id, chatOnly.id, env)).baseUrl, 'https://changed.example.com/v1')
    await assert.rejects(store.openGatewayApiKey(pool, previousUrl, env), { code: 'apiKeyNotFound' })
    const previousProtocol = chatOnly.id
    chatOnly = await store.updateApiKey(pool, 'alice', previousProtocol, { protocol: 'openai_responses' }, discovery)
    assert.notEqual(chatOnly.id, previousProtocol)
    const reopened = await store.openApiKeyForChat(pool, 'alice', team.id, chatOnly.id, env)
    assert.equal(reopened.protocol, 'openai_responses')
    assert.ok(reopened.apiKey === rotatedKey)
    await assert.rejects(store.openGatewayApiKey(pool, previousProtocol, env), { code: 'apiKeyNotFound' })
    // Pause the first transaction at COMMIT. The second must wait on it, not
    // on our barrier, even if revocation has already scanned the run mappings.
    const barrier = randomBytes(3).readUIntBE(0, 3)
    await pool.query(`CREATE FUNCTION pause_commit() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN PERFORM pg_advisory_xact_lock(${barrier}); RETURN NULL; END $$;
      CREATE CONSTRAINT TRIGGER pause_write AFTER UPDATE OR DELETE ON model_api_keys
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION pause_commit();
      CREATE CONSTRAINT TRIGGER pause_claim AFTER INSERT ON model_api_key_runs
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION pause_commit()`)
    const observer = await admin.connect()
    const waitForBlock = async (holder: number) => {
      const end = Date.now() + 3500
      do {
        const { rows } = await observer.query<{ pid: number }>(
          'SELECT pid FROM pg_locks WHERE NOT granted AND $1::int=ANY(pg_blocking_pids(pid))', [holder])
        if (rows.length) return rows[0].pid
        await new Promise(resolve => setTimeout(resolve, 5))
      } while (Date.now() < end)
      throw new Error('expected a waiting transaction')
    }
    const interleave = async (first: () => Promise<unknown>, second: () => Promise<unknown>) => {
      const { rows: [{ pid }] } = await observer.query('SELECT pg_backend_pid() AS pid, pg_advisory_lock($1)', [barrier])
      const writer = first()
      let waiter: Promise<unknown> | undefined
      try {
        const blocked = await waitForBlock(pid)
        waiter = second()
        await waitForBlock(blocked)
      } finally {
        await observer.query('SELECT pg_advisory_unlock($1)', [barrier])
        await Promise.all([writer, waiter])
      }
    }
    const queued = randomUUID(), pending = randomUUID(), metadata = randomUUID()
    await pool.query(`INSERT INTO agent_runs (id,"userId","botId",status)
      VALUES ($1,'alice',$4,'queued'),($2,'alice',$4,'queued'),($3,'alice',$4,'queued')`, [queued, pending, metadata, teamBot])
    const claim = (id: string) => store.validateRunApiKey(pool, id, chatOnly.id)
    const edit = async (route: string) => {
      chatOnly = await store.updateApiKey(pool, 'alice', chatOnly.id, { customHeaders: { 'X-Route': route } }, discovery)
    }
    try {
      assert.deepEqual(Object.keys((await store.apiKeyOwnerOf(pool, chatOnly.id))!).sort(), ['ownerId', 'workspaceId'])
      // Renaming and refreshing the same catalogue must not block a run.
      await interleave(() => store.updateApiKey(pool, 'alice', chatOnly.id, { name: 'Renamed' }, discovery), () => claim(metadata))
      const refresh = (fetch: typeof chatFetch) => store.refreshApiKeyModels(pool, 'alice', chatOnly.id, { ...discovery, fetch })
      await interleave(() => refresh(chatFetch), () => claim(metadata))
      assert.equal((await pool.query('SELECT "keyId" FROM model_api_key_runs WHERE "runId"=$1', [metadata])).rows[0].keyId, chatOnly.id)
      assert.equal(await stopped(metadata), false)
      await interleave(async () => {
        chatOnly = await store.updateApiKey(pool, 'alice', chatOnly.id, { apiKey: fakeKey('rotated') }, discovery)
      }, () => assert.rejects(claim(pending), { code: 'apiKeyNotFound' }))
      assert.equal(await stopped(metadata), true, 'rotating only the secret stops the registered run')
      await interleave(() => refresh(fetchWith(() => new Response('', { status: 401 }))),
        () => assert.rejects(claim(pending), { code: 'apiKeyInvalid' }))
      await refresh(chatFetch)
      await interleave(() => edit('first'), () => assert.rejects(claim(pending), { code: 'apiKeyNotFound' }))
      await interleave(() => claim(queued), () => edit('second'))
      assert.equal(await stopped(queued), true, 'an earlier claim is visible to revocation')

      // A retry of an already registered claim locks the run before checking
      // its profile's key FOR SHARE. Revocation must never invert that order.
      const repeat = randomUUID()
      await pool.query(`INSERT INTO agent_runs (id,"userId","botId",status) VALUES ($1,'alice',$2,'queued')`, [repeat, teamBot])
      await claim(repeat)
      const retry = await pool.connect()
      let change: Promise<unknown> | undefined
      try {
        await retry.query('BEGIN')
        const { rows: [{ pid }] } = await retry.query('SELECT pg_backend_pid() AS pid FROM agent_runs WHERE id=$1 FOR UPDATE', [repeat])
        change = edit('third')
        await waitForBlock(pid)
        await retry.query('SELECT id FROM model_api_keys WHERE id=$1 FOR SHARE NOWAIT', [chatOnly.id])
      } finally {
        await retry.query('ROLLBACK')
        retry.release()
        await change
      }
      assert.equal(await stopped(repeat), true)
      await interleave(() => store.removeApiKey(pool, 'alice', chatOnly.id), () => assert.rejects(claim(pending), { code: 'apiKeyNotFound' }))
      assert.equal((await pool.query('SELECT 1 FROM model_api_key_runs WHERE "runId"=$1', [pending])).rowCount, 0)
    } finally {
      observer.release()
      await pool.query('DROP TRIGGER pause_write ON model_api_keys; DROP TRIGGER pause_claim ON model_api_key_runs')
    }

    // Removing keys: only the owner (a person, or the workspace through its admin).
    await pool.query('UPDATE agent_runs SET "stopRequestedAt"=NULL')
    assert.deepEqual(await store.removeApiKey(pool, 'alice', local.id), { removed: false }, 'only the owner removes a key')
    assert.deepEqual(await store.removeApiKey(pool, 'bob', local.id), { removed: true })
    assert.equal(await stopped(loose), true, 'deleting a key stops the run that has it')
    // Deletion leaves only the unusable choice id. Recovery requires explicit selection.
    await store.removeApiKey(pool, 'alice', anthropic.id)
    assert.equal((await savedChoice('coordinator')).apiKeyId, anthropic.id)
    assert.ok(await savedChoice(aliceBot), 'the workspace key choice stays')
    assert.equal(await stopped(run), true, 'removing her own Anthropic key stops its own run')
    assert.equal(await stopped(carolRun), false, 'other keys\' runs go on')
    const replacement = await store.updateApiKey(pool, workspaceOwner, teamGateway.id, { apiKey: fakeKey('workspace') }, discovery)
    assert.notEqual(replacement.id, teamGateway.id)
    assert.deepEqual(await store.apiKeyOwnerOf(pool, replacement.id), { ownerId: null, workspaceId: team.id })
    assert.equal(await stopped(carolRun), true, 'replacing the workspace key stops every member\'s run on it')
    assert.deepEqual(await store.removeApiKey(pool, workspaceOwner, replacement.id), { removed: true })
    assert.equal((await savedChoice(aliceBot)).apiKeyId, teamGateway.id)
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM model_api_key_shares')).rows[0].n, 0)

    assert.equal((await store.listApiKeys(pool, 'alice', personal)).quotaRecovery, 'owner_choice')
    assert.equal((await store.listApiKeys(pool, 'alice', team, true)).quotaRecovery, 'owner_choice')

    // Daybreak grants belong to the exact key and come only from its catalogue.
    const openaiSecret = fakeKey('openai-daybreak')
    const opaqueId = `lab/${randomUUID()}`
    let openaiKey = await store.addApiKey(pool, 'alice', { provider: 'openai', apiKey: openaiSecret },
      { env, fetch: async () => models([opaqueId, 'gpt-6-cyber', 'gpt-6.1-sol']) })
    assert.equal(openaiKey.daybreak, undefined)

    const catalogueCalls: string[] = []
    const refreshAccess = (now: string, data: unknown[]) => store.refreshApiKeyDaybreak(pool, 'alice', openaiKey.id, {
      env, now: new Date(now),
      fetch: async (input, init) => {
        const request = new Request(input, init)
        catalogueCalls.push(`${request.method} ${request.url}`)
        return Response.json({ data })
      },
    })
    const catalogueRefreshed = await refreshAccess('2026-11-26T12:00:00.000Z', [
      { id: opaqueId, available_access_programs: { cyber: ['daybreak_blue', 'daybreak_red'] } },
      { id: 'gpt-6-cyber', available_access_programs: { cyber: ['daybreak_blue'] } },
      { id: 'disabled', available_access_programs: { cyber: ['daybreak_red'], daybreak_availability: 'unavailable' } },
    ])
    assert.equal(catalogueRefreshed.failure, undefined)
    assert.deepEqual(catalogueRefreshed.access, {
      granted: [opaqueId, 'gpt-6-cyber'],
      tiers: ['blue', 'red'],
      grants: [
        { tier: 'blue', granted: [opaqueId, 'gpt-6-cyber'] },
        { tier: 'red', granted: [opaqueId] },
      ],
      checkedAt: '2026-11-26T12:00:00.000Z',
    })
    assert.deepEqual((await store.openApiKeyForChat(pool, 'alice', team.id, openaiKey.id, env)).daybreak, catalogueRefreshed.access)

    for (const [status, failure] of [[429, 'unavailable'], [503, 'unavailable'], [401, 'invalid'], [403, 'invalid']] as const) {
      const failed = await store.refreshApiKeyDaybreak(pool, 'alice', openaiKey.id, {
        env, fetch: async () => new Response(null, { status }),
      })
      assert.equal(failed.failure, failure)
      assert.deepEqual(failed.access, catalogueRefreshed.access)
    }

    // A successful list replaces old grants. Denials win even across duplicate entries.
    const denied = await refreshAccess('2026-11-26T12:10:00.000Z', [
      { id: 'gpt-6-cyber' },
      { id: 'gpt-6.1-sol' },
      { id: opaqueId, available_access_programs: { cyber: ['daybreak_red'], daybreak_availability: 'enrollment_required' } },
      { id: opaqueId, available_access_programs: { cyber: ['daybreak_red'] } },
      { id: 'restricted', available_access_programs: { cyber: ['daybreak_blue'] } },
      { id: 'restricted', available_access_programs: { daybreak_availability: 'unavailable_for_model' } },
    ])
    assert.deepEqual(catalogueCalls, ['GET https://api.openai.com/v1/models', 'GET https://api.openai.com/v1/models'])
    assert.equal(denied.failure, undefined)
    assert.deepEqual(denied.access, { granted: [], checkedAt: '2026-11-26T12:10:00.000Z' })
    assert.deepEqual((await store.openApiKeyForChat(pool, 'alice', team.id, openaiKey.id, env)).daybreak, denied.access)

    // Even a failed refresh may only return grants for the current credential.
    const interrupted = store.refreshApiKeyDaybreak(pool, 'alice', openaiKey.id, {
      env,
      fetch: async () => {
        openaiKey = await store.updateApiKey(pool, 'alice', openaiKey.id, { apiKey: fakeKey('openai-rotated') },
          { env, fetch: async () => models(['gpt-6.1-sol']) })
        return new Response(null, { status: 503 })
      },
    })
    await assert.rejects(interrupted, { code: 'apiKeyNotFound' })
    assert.equal((await store.openApiKeyForChat(pool, 'alice', team.id, openaiKey.id, env)).daybreak, undefined)

    // Concurrent key rotation during refreshApiKeyDaybreak fences the stale write so the rotated key stays clean.
    const staleRefresh = store.refreshApiKeyDaybreak(pool, 'alice', openaiKey.id, {
      env,
      now: new Date('2026-11-26T12:15:00.000Z'),
      fetch: (async () => {
        openaiKey = await store.updateApiKey(pool, 'alice', openaiKey.id, { apiKey: fakeKey('openai-rotated-mid-refresh') }, { env, fetch: async () => models(['gpt-6-cyber']) })
        return Response.json({
          data: [{ id: 'gpt-6-cyber', available_access_programs: { cyber: ['daybreak_red'] } }],
        })
      }) as typeof fetch,
    })
    await assert.rejects(staleRefresh, { code: 'apiKeyNotFound' }, 'stale refresh must discard grants when key rotated concurrently')
    assert.equal((await store.openApiKeyForChat(pool, 'alice', team.id, openaiKey.id, env)).daybreak, undefined)
    // A model listing also belongs to the exact credential that made the request.
    const current = store.refreshApiKeyModels(pool, 'alice', openaiKey.id, {
      env,
      fetch: async () => {
        openaiKey = await store.updateApiKey(pool, 'alice', openaiKey.id, {
          apiKey: fakeKey('rotated-during-list'),
        }, { env, fetch: async () => models(['current']) })
        return models(['retired'])
      },
    })
    await assert.rejects(current, { code: 'apiKeyNotFound' })
    assert.deepEqual((await store.usableApiKeys(pool, 'alice', team.id, openaiKey.id))[0].models, ['current'], 'an old listing cannot replace a rotated credential’s models')
    await assert.rejects(store.addApiKey(pool, 'alice', {
      provider: 'openai', apiKey: fakeKey('replacement'), replaceId: openaiKey.id,
    }, {
      env,
      fetch: async () => {
        await store.removeApiKey(pool, 'alice', openaiKey.id)
        return models(['retired'])
      },
    }), { code: 'apiKeyNotFound' }, 'a pending rotation cannot recreate a deleted key')
    assert.deepEqual(await store.usableApiKeys(pool, 'alice', team.id, openaiKey.id), [])
  } finally {
    Object.assign(workspacePool.options, previousWorkspace)
    await workspacePool.end()
    await pool.end()
    await admin.query(`DROP SCHEMA ${schema} CASCADE`)
    await admin.end()
  }
})

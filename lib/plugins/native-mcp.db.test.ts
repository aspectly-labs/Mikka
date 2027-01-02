import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { Pool } from 'pg'
import { PersonalPluginStore } from './store'
import { createMcpSchema } from './contracts'
import { isE2eTarget, E2E_DB_RULE } from '../../tests/helpers/e2e-target.mjs'

const url = process.env.E2E_DATABASE_URL
if (url) assert.ok(isE2eTarget(url), E2E_DB_RULE)
else if (process.env.REQUIRE_DB === '1') throw new Error('Native MCP tests require E2E_DATABASE_URL')

test('native connection exports only the frozen authorized endpoints and encrypted STDIO environment', { skip: !url }, async () => {
  const schema = `native_mcp_${randomUUID().replaceAll('-','')}`
  const admin = new Pool({connectionString:url}), pool = new Pool({connectionString:url,options:`-c search_path=${schema}`})
  await admin.query(`CREATE SCHEMA ${schema}`)
  try {
    await pool.query(`CREATE TABLE "user"(id text PRIMARY KEY); INSERT INTO "user" VALUES('owner'),('other'); CREATE TABLE workspace_app_policies(app text)`)
    for (const migration of ['20261031040000_personal_plugins.sql','20261104003000_mcp_workspace_shares.sql','20261112030000_native_task_mcp.sql','20261120185217_mcp_connection_details.sql','20261127170716_workspace_mcp_servers.sql']) await pool.query(await readFile(new URL('../../drizzle/'+migration,import.meta.url),'utf8'))
    const store = new PersonalPluginStore(pool,{WORKSPACE_SECRETS_KEY:randomBytes(32).toString('hex')})
    const secret = `synthetic-${randomUUID()}`
    const bareStdio = await store.createMcp('owner',createMcpSchema.parse({name:'BareLocal',transport:'stdio',command:'node',args:['bare.js']}))
    assert.equal(bareStdio.authKind, 'none')
    const promotedStdio = await store.updateMcp('owner',{id:bareStdio.id,env:{BARE_TOKEN:'set'}})
    assert.equal(promotedStdio.authKind, 'env')
    const clearedStdio = await store.updateMcp('owner',{id:bareStdio.id,env:{}})
    assert.equal(clearedStdio.authKind, 'none')
    await store.deleteMcp('owner', bareStdio.id)
    const native = await store.createMcp('owner',createMcpSchema.parse({name:'Local',transport:'stdio',command:'node',args:['server.js'],cwd:'/workspace/repo',env:{SERVICE_TOKEN:secret}}))
    assert.equal(native.authKind, 'env')
    const remote = await store.createMcp('owner',createMcpSchema.parse({name:'Remote',url:'https://mcp.acme.dev/rpc',headers:{Authorization:`Bearer ${secret}`,'X-Account':'test'}}))
    const authority = {requester:'owner',workspaceId:null,servers:[native,remote].map(s=>({id:s.id,name:s.name,revision:s.revision,ownerId:'owner',grantId:null}))}
    assert.ok(!JSON.stringify(await store.listMcp('owner')).includes(secret))
    assert.ok(!(await pool.query('SELECT ciphertext FROM personal_mcp_servers')).rows.some(row=>row.ciphertext.includes(secret)))
    const exported = await store.nativeMcpConnections('owner',authority)
    assert.deepEqual(exported[0],{name:`mcp_${native.id.replaceAll('-','')}`,transport:'stdio',command:'node',args:['server.js'],cwd:'/workspace/repo',env:{SERVICE_TOKEN:secret}})
    assert.deepEqual(exported[1],{name:`mcp_${remote.id.replaceAll('-','')}`,transport:'http',url:'https://mcp.acme.dev/rpc',headers:{Authorization:`Bearer ${secret}`,'X-Account':'test'}})
    await assert.rejects(store.nativeMcpConnections('other',authority),/mcpUnavailable/)
    await store.updateMcp('owner',{id:native.id,env:{SERVICE_TOKEN:'rotated'}})
    await assert.rejects(store.nativeMcpConnections('owner',authority),/mcpUnavailable/)
    const changed = await store.mcpConnection('owner',native.id)
    assert.ok(changed.native?.transport === 'stdio')
    assert.equal(changed.native.env.SERVICE_TOKEN,'rotated')
    // Upgrade a previously scoped installation without making its credential globally available.
    const workspace = randomUUID(), team = randomUUID(), environment = randomUUID()
    await pool.query('INSERT INTO mcp_server_environments VALUES ($1,$2,$3)', [remote.id, workspace, environment])
    await pool.query("INSERT INTO mcp_server_tools(server_id,tool_name,enabled) VALUES ($1,'write',false)", [remote.id])
    await pool.query(`INSERT INTO workspace_mcp_servers(id,workspace_id,server_key,name,url,transport,environment_id)
      VALUES ($1,$2,'team','Team','https://mcp.example.com','http',$3)`, [team, workspace, environment])
    await pool.query(await readFile(new URL('../../drizzle/20270101022336_retire_mcp_environment_bindings.sql', import.meta.url), 'utf8'))
    const upgraded = await store.listMcp('owner')
    assert.deepEqual(upgraded.find(s => s.id === remote.id), { ...remote, enabled: false, revision: remote.revision + 1 })
    assert.equal(upgraded.find(s => s.id === native.id)?.enabled, true)
    assert.deepEqual((await pool.query('SELECT enabled,revision,environment_id FROM workspace_mcp_servers')).rows,
      [{ enabled: false, revision: 2, environment_id: null }])
    await assert.rejects(pool.query('INSERT INTO mcp_server_environments VALUES ($1,$2,$3)', [remote.id,workspace,environment]), { code: '23514' })
    await assert.rejects(pool.query('UPDATE workspace_mcp_servers SET environment_id=$1', [environment]), { code: '23514' })
    await assert.rejects(store.mcpConnection('owner',remote.id),/mcpUnavailable/)
    await store.updateMcp('owner', { id: remote.id, enabled: true })
    await assert.rejects(store.nativeMcpAssignment('owner', { ...authority, servers: [authority.servers[1]] }), /mcpUnavailable/)
    const local = { ...authority.servers[0], revision: changed.revision }
    await assert.rejects(store.nativeMcpAssignment('owner', { ...authority, environmentId: environment, servers: [local] } as unknown as typeof authority), /mcpUnavailable/)
    const resumed = await store.nativeMcpAssignment('owner', { ...authority, servers: [local] })
    assert.deepEqual(resumed.authority, { ...authority, servers: [local] })
    assert.equal(resumed.servers[0].transport, 'stdio')
    const restored = await store.mcpConnection('owner', remote.id)
    assert.deepEqual(restored.disabledTools, ['write'])
    assert.equal(restored.headers.Authorization, `Bearer ${secret}`)
  } finally { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end() }
})

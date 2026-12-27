import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { createWritePolicySettings } from './write-policy-settings'

function fixture() {
 const scope = { ownerId:'owner', botId:randomUUID(), workspaceId:randomUUID() }
 const state = { permissions:{} as Record<string,string>, version:0, member:true, role:'admin', commits:0, closed:0, writes:0 }
 let staged: Record<string,string> | undefined
 const pool = { connect:async () => ({ release() {}, query:async (sql:string, args:unknown[]=[]) => {
  if (sql === 'BEGIN' || sql === 'ROLLBACK') { staged = undefined; return { rows:[] } }
  if (sql === 'COMMIT') { if (staged) { state.permissions=staged; state.version++ }; state.commits++; return { rows:[] } }
  if (sql.includes('pg_advisory_xact_lock')) return { rows:[] }
  if (sql.startsWith('select external_write_permissions')) return { rows:[{permissions:state.permissions,version:String(state.version)}] }
  if (sql.startsWith('insert into workspace_computer_policies')) { state.writes++; staged=args[1] as Record<string,string>; return { rows:[{permissions:staged,version:String(state.version+1)}] } }
  throw Error('unexpected query')
 } }) } as unknown as Parameters<typeof createWritePolicySettings>[0]
 const settings=createWritePolicySettings(pool, s => s.botId ? async () => {
  if (!state.member) throw Error('membership revoked')
  return {
   check:async()=>{ if (!state.member) throw Error('membership revoked') },
   close:async()=>{state.closed++},
   workspaceClient:{ query:(async (sql:string, args:unknown[]) => {
    assert.match(sql, /mikka_workspace_members.*status='active' for share/)
    assert.deepEqual(args, [scope.workspaceId, scope.ownerId])
    return { rows:[{ role:state.role }] }
   }) as unknown as PoolClient['query'] },
  }
 } : undefined)
 return {settings,scope,state,pool}
}
test('workspace settings are scoped, versioned, and acquire membership before commit',async()=>{
 const f=fixture()
 assert.deepEqual(await f.settings.setWorkspace(f.scope,{write_document:'allow'},'0'),{permissions:{write_document:'allow'},version:'1'})
 assert.equal(f.state.closed,1)
 await assert.rejects(f.settings.setWorkspace(f.scope,{write_document:'deny'},'0'),/writePolicyChanged/)
 assert.deepEqual(f.state.permissions,{write_document:'allow'})
 f.state.member=false
 await assert.rejects(f.settings.setWorkspace(f.scope,{write_document:'deny'},'1'),/membership revoked/)
 assert.deepEqual(f.state.permissions,{write_document:'allow'})
 f.state.member=true
 assert.deepEqual(await f.settings.readWorkspace(f.scope),{permissions:{write_document:'allow'},version:'1'})
 assert.equal(f.state.writes, 1)
 assert.equal(f.state.version, 1)
 await assert.rejects(f.settings.readWorkspace({ ...f.scope, workspaceId: null }), /agentScopeNotFound/)
})

test('a member can read legacy choices but only an admin can write', async () => {
 const { settings, scope, state, pool } = fixture()
 state.permissions = { write_document: 'ask' }
 state.role = 'member'
 assert.deepEqual(await settings.readWorkspace(scope), { permissions: { write_document: 'allow' }, version: '0' })
 await assert.rejects(settings.setWorkspace(scope, {}, '0'), /workspaceAccessDenied/)
 await assert.rejects(createWritePolicySettings(pool, () => undefined).setWorkspace(scope, {}, '0'), /agentScopeNotFound/)
 assert.equal(state.writes, 0)
 assert.equal(state.closed, 2)
 assert.equal(state.commits, 1)
})

test('writes accept at most 100 allow or deny choices with a canonical version', async () => {
 const { settings, scope, state } = fixture()
 const permissions = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`tool_${i}`, i % 2 ? 'allow' : 'deny']))
 for (const invalid of [{ browser_payment:'ask' }, { send_slack_message:'ask' }, { ...permissions, extra:'deny' }])
  await assert.rejects(async () => settings.setWorkspace(scope, invalid, '0'), { name: 'ZodError' })
 await assert.rejects(async () => settings.setWorkspace(scope, {}, '00'), { name: 'ZodError' })
 assert.equal(state.writes, 0)
 assert.deepEqual(await settings.setWorkspace(scope, permissions, '0'), { permissions, version: '1' })
})

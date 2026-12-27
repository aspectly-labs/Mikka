import assert from 'node:assert/strict'
import test from 'node:test'
import { disableIssueSync } from '../lib/issue-scope-store'

const workspaceId='53100000-0000-4000-8000-000000000004'
const issueId='53100000-0000-4000-8000-000000000005'
function reset(extra = {}) {
  const probe={
    workspace:{id:workspaceId,kind:'team',ownerId:'owner'},activeMembers:new Set(['owner','other']),locks:[] as string[],
    issue:{id:issueId,userId:'owner',workspaceId,ownershipState:'bound',revision:1,scope:'workspace',scopeVersion:1,status:'todo',linearSyncPolicy:'explicit',linearSyncBlocked:false,content:{type:'doc'}},
    link:false,writes:0,versions:0,...extra,
  }
  ;(globalThis as typeof globalThis & {scopeStoreProbe:typeof probe}).scopeStoreProbe=probe
  return probe
}
const input={id:issueId,revision:1}
test('one owner action disables provider sync without changing the task tenant; replay remains stale',async()=>{
  const p=reset()
  assert.ok('issue' in await disableIssueSync({id:'owner'},workspaceId,input))
  assert.equal(p.writes,1);assert.equal(p.versions,1)
  assert.equal(p.issue.workspaceId,workspaceId);assert.equal(p.issue.scope,'workspace')
  assert.equal(p.issue.linearSyncPolicy,'disabled');assert.equal(p.issue.linearSyncBlocked,true)
  assert.deepEqual(p.locks,['workspaces','workspace_members','issues'])
  assert.deepEqual(await disableIssueSync({id:'owner'},workspaceId,input),{error:'issueStale'})
  assert.equal(p.writes,1)
})
test('an owner whose workspace membership was revoked cannot change provider policy',async()=>{
  const p=reset();p.activeMembers.delete('owner')
  await assert.rejects(disableIssueSync({id:'owner'},workspaceId,input),{code:'workspaceAccessDenied'})
  assert.equal(p.writes,0);assert.equal(p.versions,0)
  assert.equal(p.issue.workspaceId,workspaceId);assert.equal(p.issue.linearSyncPolicy,'explicit')
})
test('the locked task must match the workspace, owner and revision', async () => {
  const p = reset()
  assert.deepEqual(await disableIssueSync({ id: 'other' }, workspaceId, input), { error: 'issueScopeOwnerOnly' })
  assert.deepEqual(await disableIssueSync({ id: 'owner' }, workspaceId, { ...input, revision: 2 }), { error: 'issueStale' })
  p.issue.workspaceId = '53100000-0000-4000-8000-000000000099'
  assert.deepEqual(await disableIssueSync({ id: 'owner' }, workspaceId, input), { error: 'issueScopeOwnerOnly' })
  assert.equal(p.writes, 0)
  assert.equal(p.versions, 0)
})

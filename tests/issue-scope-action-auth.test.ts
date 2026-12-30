import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { createTaskOnly, getIssue, promoteIssueToTeam } from '../app/actions/issues'
import { runAction } from '../lib/action-error'
import { actAs } from '../lib/acting-user'
import { agentActor } from '../lib/activity-actor'

function teamTask() {
  return { version: 1, intent: 'create_only', workspaceId: randomUUID(), requestId: randomUUID(), teamId: randomUUID(),
    title: 'Task', content: { type: 'doc', content: [] }, status: 'todo', priority: 'normal' } satisfies Parameters<typeof createTaskOnly>[0]
}

// The loader supplies a null session. This exercises authentication before any
// task or workspace query; it does not open a DB or mutate fixtures.
test('team creation, promotion and task reads serialize missing authentication', async () => {
  const id=randomUUID()
  const results=await Promise.all([
    createTaskOnly(teamTask()),
    promoteIssueToTeam({ requestId:randomUUID(), issueId:id, revision:1, teamId:randomUUID(), expectedTeamId:null }),
    // Reading a task is an action result too: an unreadable link must not become an HTTP 500.
    getIssue(id),
  ])
  for(const result of results) assert.deepEqual(result,{error:'authRequired',params:undefined})
})

test('unexpected failures still propagate through the action error boundary',async()=>{
  await assert.rejects(runAction(async()=>{throw new Error('unexpected failure')}),/unexpected failure/)
})

test('an internal acting context cannot impersonate a human team choice',async()=>{
  const input=teamTask()
  assert.deepEqual(await actAs('synthetic-user',()=>createTaskOnly(input)),{error:'teamIssueAccessDenied',params:undefined})
  assert.deepEqual(await actAs('synthetic-user',()=>createTaskOnly(input),agentActor(randomUUID())),{error:'teamIssueAccessDenied',params:undefined})
  const promotion={requestId:randomUUID(),issueId:randomUUID(),revision:1,teamId:input.teamId,expectedTeamId:null}
  assert.deepEqual(await actAs('synthetic-user',()=>promoteIssueToTeam(promotion)),{error:'teamIssueAccessDenied'})
  assert.deepEqual(await actAs('synthetic-user',()=>promoteIssueToTeam(promotion),agentActor(randomUUID())),{error:'teamIssueAccessDenied'})
})

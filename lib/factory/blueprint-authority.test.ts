import test from 'node:test'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import { load } from 'js-yaml'
import { foremanResultPath } from './blueprint-engine'
import { executableBlueprint, type FactoryBlueprint } from './blueprint-spec'
import { foremanInstructions, triageInstructions } from '../eve/foreman/session'
import { blueprintWorker, completedPath, resumeWorker } from './blueprint-authority'
import { CORE_FACTORY_BLUEPRINT as core, blueprintReceipt, blueprintToYaml, factoryBlueprintSchema } from './blueprint-spec'
import { foremanDelegation, verifiedDelegation } from './foreman-decision'

test('changing a route changes both the selected stage and worker for the same request',()=>{
  const facts={outcome:'pull_request',needsSpec:false} as const
  const before=foremanDelegation(facts)
  assert.equal(before.workerId,'implementer')
  const draft=factoryBlueprintSchema.parse(load(blueprintToYaml(core)))
  const route=draft.stages.find(stage=>stage.id==='triage')!.to.find(edge=>edge.rule?.needsSpec===false)!
  route.to='spec'
  const edited=foremanDelegation(facts,draft)
  assert.equal(edited.stage,'spec')
  assert.equal(edited.workerId,'planner')
  assert.notEqual(edited.digest,before.digest)
  assert.throws(()=>blueprintWorker('execute',before,draft),{code:'factoryTransition'})
  assert.throws(()=>verifiedDelegation(edited),{code:'factoryTransition'})
  delete draft.stages.find(stage=>stage.id==='spec')!.workerId
  assert.throws(()=>foremanDelegation(facts,draft),{code:'factoryTransition'})
  assert.ok(Object.isFrozen(core.stages[0].to))
})

test('neither a forged handoff nor a retry can skip or repeat a stage',()=>{
  const original=foremanDelegation({outcome:'pull_request',needsSpec:true})
  const resumed=resumeWorker('spec', original)
  assert.equal(blueprintWorker('spec',resumed).workerId,'planner')
  assert.deepEqual(resumed.transitionIds,[])
  assert.throws(()=>blueprintWorker('execute',resumed),{code:'factoryTransition'})
  assert.throws(()=>verifiedDelegation({...original,stage:'execute'}),{code:'factoryTransition'})
  assert.throws(()=>completedPath(original,'spec','pull_request',false),{code:'factoryTransition'})
  assert.throws(()=>completedPath(blueprintReceipt([]),'approval','pull_request',false),{code:'factoryTransition'})
  assert.deepEqual(completedPath(blueprintReceipt([]),'publish','pull_request',false).transitionIds,['handoff:1'])
  assert.deepEqual(completedPath(blueprintReceipt([]),'approval','deliverable',true).transitionIds,['handoff:1'])
})

test('a completed read-only issue requires both its exact arrival and the graph-approved answer exit', () => {
  const facts = { outcome:'answer', needsSpec:false } as const
  const start = foremanDelegation(facts)
  const attemptId = randomUUID()
  const again = (path:ReturnType<typeof completedPath>) => foremanDelegation({
    ...facts, continuation:{
      issueId:randomUUID(),taskId:randomUUID(),runId:randomUUID(),attemptId,stage:'execute',outcome:'answer',
      revision:3,candidateId:null,accepted:false,currentStage:'execute',currentAttemptId:attemptId,status:'passed',path,
    },
  })
  const answered = completedPath(start,'execute','answer',false)
  const original = structuredClone(answered)
  const next = again(answered)
  assert.equal(next.workerId,start.workerId)
  assert.equal(next.resumedVia,start.transitionIds.at(-1))
  assert.deepEqual(again(completedPath(next,'execute','answer',false)).resumedVia,next.resumedVia)
  assert.deepEqual(answered,original)
  assert.throws(()=>blueprintWorker('execute',answered),{code:'factoryTransition'})
  for (const path of [
    { ...answered,digest:'not-current' },
    { ...answered,transitionIds:start.transitionIds },
    { ...answered,transitionIds:answered.transitionIds.slice(start.transitionIds.length) },
    { ...answered,transitionIds:[...answered.transitionIds,'unknown'] },
    { ...answered,transitionIds:[...start.transitionIds,'handoff:1'] },
  ]) assert.throws(()=>again(path),{code:'factoryTransition'})
})

test('the deployed graph must bind Eve intake, every worker and both human decisions', () => {
  const bad = (edit:(draft:FactoryBlueprint)=>void) => {
    const draft = structuredClone(core)
    edit(draft)
    assert.throws(() => executableBlueprint(draft))
  }
  bad(d => {delete d.stages[0].workerId})
  bad(d => {delete d.stages[0].intake})
  bad(d => {d.entry = 'implement'})
  bad(d => {d.stages.push({id:'router',name:'Unbound',to:[{to:'review',when:'always'}]})})
  bad(d => {delete d.stages[3].workerId})
  for (const index of [0,1]) bad(d => {
    const [removed] = d.gates.splice(index,1)
    delete d.stages.find(node => node.id === removed.stageId)!.gate
  })
})

test('Eve receives the declared intake conditions, waiting and completion use the graph', () => {
  const triage = core.stages[0]
  for (const prompt of [foremanInstructions,triageInstructions]) {
    assert.ok(prompt.includes(triage.intake!.question))
    assert.ok(prompt.includes(triage.intake!.execution))
    for(const edge of triage.to) assert.ok(prompt.includes(edge.when))
  }
  assert.equal(foremanResultPath(core,'question').status,'waiting')
  const direct = structuredClone(core)
  direct.stages[0].to[0].to = 'completed'
  direct.scopes[0].to[0].rule = {outcomeIn:['answer']}
  assert.deepEqual(foremanResultPath(executableBlueprint(direct),'answer'),{
    intake:['start','start:work','triage:0','work:0'], status:'passed',
  })
  const blocked = structuredClone(core)
  blocked.stages[0].to[0].to = 'implement'
  assert.throws(()=>foremanResultPath(blocked,'answer'), {code:'factoryTransition'})
  assert.equal(foremanResultPath(core,'answer').handoff?.stage, 'approval')
})

test('stageWorkerId routes review to a custom reviewer UUID and falls back to built-in reviewer when unset', async () => {
  const { stageWorkerId } = await import('./worker-route')
  const { contentOnlyAgentProfile, parseAgentProfile, profileStage } = await import('./agent-profile-definition')
  const customReviewerId = randomUUID()
  assert.equal(stageWorkerId('review', customReviewerId), customReviewerId)
  assert.equal(stageWorkerId('review', null), 'reviewer')
  assert.equal(stageWorkerId('review', undefined), 'reviewer')
  assert.equal(stageWorkerId('review', 'default'), 'reviewer')
  assert.equal(stageWorkerId('spec', customReviewerId), customReviewerId)
  assert.equal(stageWorkerId('execute', customReviewerId), customReviewerId)
  const stored = contentOnlyAgentProfile(parseAgentProfile({
    name: 'Strict Reviewer',
    conversationMode: 'persistent',
    instructions: 'Check invariants.',
    skills: [],
  }), 'review')
  assert.deepEqual(stored.roles, ['reviewer'])
  assert.equal(stored.conversationMode, undefined, 'review profiles stay strictly isolated')
  assert.equal(profileStage(stored), 'review')
})

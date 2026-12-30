import test from 'node:test'
import assert from 'node:assert/strict'
import { load } from 'js-yaml'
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

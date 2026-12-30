import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { foremanDelegation, verifiedDelegation, type DelegationFacts } from './foreman-decision'

function prior(overrides: Partial<NonNullable<DelegationFacts['continuation']>> = {}): NonNullable<DelegationFacts['continuation']> {
  return {
    issueId:randomUUID(), taskId:randomUUID(), runId:randomUUID(), attemptId:randomUUID(),
    candidateId:randomUUID(), currentAttemptId:randomUUID(), revision:4, status:'passed', accepted:true,
    stage:'execute', outcome:'pull_request', currentStage:'publish',
    path:foremanDelegation({outcome:'pull_request',needsSpec:false}), ...overrides,
  }
}

test('new work after acceptance gets only a fresh intake grant, with its own outcome and plan decision', () => {
  for (const continuation of [
    prior(),
    prior({currentStage:'approval',status:'pending'}),
    prior({currentStage:'approval',outcome:'deliverable'}),
  ]) {
    for (const needsSpec of [true,false]) {
      const fresh = {outcome:'deliverable',needsSpec} as const
      const grant = foremanDelegation({...fresh,continuation})
      assert.deepEqual(grant,foremanDelegation(fresh))
      assert.equal(grant.workerId,needsSpec ? 'planner' : 'implementer')
      assert.equal(grant.continuation,undefined)
      assert.deepEqual(verifiedDelegation(grant),grant)
      assert.throws(() => verifiedDelegation({...grant,continuation}),{code:'factoryTransition'})
    }
  }
})

test('an unaccepted revision retains the producer and outcome without approving or replaying the plan', () => {
  const continuation = prior({currentStage:'approval',status:'pending',accepted:false})
  const grant = foremanDelegation({outcome:'deliverable',needsSpec:true,continuation})
  assert.equal(grant.continuation?.runId,continuation.runId)
  assert.equal(grant.outcome,'pull_request')
  assert.equal(grant.needsSpec,false)
  assert.equal(grant.stage,'execute')
  assert.deepEqual(verifiedDelegation(grant),grant)
})

test('a request to inspect a pending change cannot authorize repair or assume its prior write grant', () => {
  const continuation = prior({ currentStage:'approval', status:'pending', accepted:false })
  const decision = foremanDelegation({ outcome:'answer', needsSpec:false, continuation })
  assert.equal(decision.continuation, undefined)
  assert.equal(decision.outcome, 'answer')
  assert.equal(decision.transitionIds.at(-1), 'triage:1')
  assert.deepEqual(verifiedDelegation(decision), decision)
  assert.throws(() => foremanDelegation({ outcome:'answer', needsSpec:false, continuation:{...continuation,status:'revoked'} }),
    {code:'factoryTransition'})
})

test('research follow-ups keep their scope and an edit starts again at intake', () => {
  const path = foremanDelegation({outcome:'answer',needsSpec:false})
  for (const issueId of [null, randomUUID()]) {
    const id = randomUUID()
    const continuation = prior({issueId, path:issueId ? {...path,transitionIds:[...path.transitionIds,'implement:0','work:0']} : path,
      outcome:'answer', accepted:false, candidateId:null,
      currentStage:'execute', currentAttemptId:id, attemptId:id})
    const more = foremanDelegation({outcome:'answer',needsSpec:false,continuation})
    assert.equal(more.continuation?.runId, continuation.runId)
    assert.deepEqual(verifiedDelegation(more), more)
    const edit = foremanDelegation({outcome:'deliverable',needsSpec:true,continuation})
    assert.equal(edit.continuation, undefined)
    assert.equal(edit.stage, 'spec')
    assert.deepEqual(verifiedDelegation(edit), edit)
  }
})

test('a finished stage without proof and a receipt for a different worker cannot open a new assignment', () => {
  for (const continuation of [
    prior({accepted:false}),
    prior({accepted:false,currentStage:'approval'}),
    prior({candidateId:null}),
    prior({issueId:null}),
    prior({stage:'review'}),
    prior({status:'revoked'}),
    prior({path:{digest:'outdated',transitionIds:[]}}),
  ]) assert.throws(() => foremanDelegation({outcome:'pull_request',needsSpec:true,continuation}),{code:'factoryTransition'})
})

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import {
  evaluateBlueprintNextStage,
  resolveBlueprintInitialStage,
  resolveBlueprintIntake,
  resolveBlueprintStageId,
  stageRequiresGate,
} from './blueprint-engine'
import { CORE_FACTORY_BLUEPRINT as core, factoryBlueprintSchema } from './blueprint-spec'
import { changeSchema, FACTORY_STAGES, type FactoryStage } from './contract'
import { factoryNextStage, factoryRepairTransition } from './flow'

const invalid = { name: 'FactoryError', code: 'factoryTransition' }
const next = (currentInternalStage: FactoryStage, facts: Omit<Parameters<typeof evaluateBlueprintNextStage>[1], 'currentInternalStage'> = {}) =>
  evaluateBlueprintNextStage(core, { currentInternalStage, ...facts })

test('the exact ordered rule and scope exit are recorded, even when destinations coincide', () => {
  const entry = ['start', 'start:work']
  const intake = (input: Parameters<typeof resolveBlueprintIntake>[1]) => resolveBlueprintIntake(core, input).transitionIds
  assert.deepEqual(intake({ missingInformation: ['Which repository?'] }), entry)
  assert.deepEqual(intake({ outcome: 'answer' }), [...entry, 'triage:1'])
  assert.deepEqual(intake({ outcome: 'deliverable' }), [...entry, 'triage:2'])
  assert.deepEqual(intake({ needsSpec: true }), [...entry, 'triage:3'])
  assert.deepEqual(next('spec').transitionIds, ['spec:0'])
  const revision = next('spec', { repair: true })
  assert.equal(revision.nextInternalStage, 'spec')
  assert.deepEqual(revision.transitionIds, ['spec:1'])
  assert.deepEqual(next('clarify', { outcome: 'answer', directAnswer: true }).transitionIds, ['triage:0', 'work:2'])
  assert.deepEqual(next('execute', { outcome: 'answer' }).transitionIds, ['implement:0', 'work:0'])
  assert.deepEqual(next('execute', { outcome: 'deliverable', directDelivery: true }).transitionIds, ['implement:1', 'work:1'])
  assert.deepEqual(next('execute', { reviewed: true }).transitionIds, ['implement:2', 'work:2'])
  assert.deepEqual(next('execute').transitionIds, ['implement:3'])
  assert.deepEqual(next('review', { repair: true }).transitionIds, ['review:0'])
  assert.deepEqual(next('review').transitionIds, ['review:1', 'work:2'])
  assert.deepEqual(next('approval', { repair: true }).transitionIds, ['handoff:0'])
  assert.deepEqual(next('approval').transitionIds, [])
  assert.deepEqual(next('publish').transitionIds, ['handoff:1'])
})

test('completion output cannot claim the host’s route or the identity of a different request', () => {
  const finish = { action: 'finish', status: 'passed', reason: 'Submitted' }
  assert.ok(changeSchema.safeParse({ ...finish, output: { completion: {} } }).success)
  for (const output of [{ blueprint: { transitionIds: ['handoff:1'] } }, { requestEpoch: randomUUID() }]) {
    assert.equal(changeSchema.safeParse({ ...finish, output }).success, false)
  }
})

test('missing context takes priority over planning, direct answers and immediate execution', () => {
  const start = (input: Parameters<typeof resolveBlueprintInitialStage>[1]) => resolveBlueprintInitialStage(core, input)
  assert.equal(start({}), 'execute')
  assert.equal(start({ outcome: 'pull_request', needsSpec: true }), 'spec')
  assert.equal(start({ outcome: 'answer', needsSpec: true }), 'execute')
  assert.equal(start({ outcome: 'answer', missingInformation: ['Target?'] }), 'clarify')
  assert.equal(start({ outcome: 'pull_request', missingPermissions: ['Repository'] }), 'clarify')
})

test('a direct answer visits handoff and completes without a decision, publication or implementation', () => {
  for (const needsSpec of [true, false]) {
    const question = { outcome: 'answer', needsSpec } as const
    const direct = next('clarify', { ...question, directAnswer: true })
    assert.equal(direct.nextInternalStage, 'approval')
    assert.equal(direct.matchedTransition.to, 'handoff')
    const finish = next('approval', question)
    assert.equal(finish.nextInternalStage, undefined)
    assert.equal(finish.matchedTransition.to, 'completed')
    assert.deepEqual(finish.transitionIds, ['handoff:1'])
    assert.equal(next('clarify', question).nextInternalStage, 'execute')
    for (const reviewed of [false, true]) assert.equal(next('execute', { ...question, reviewed }).nextInternalStage, undefined)
  }
  for (const stage of FACTORY_STAGES) assert.equal(stageRequiresGate(core, stage, 'answer'), null)
})

test('only the direct delivery route lets files leave the work scope without a review request', () => {
  for (const reviewed of [true, false]) {
    const delivery = { outcome: 'deliverable', reviewed } as const
    const direct = next('execute', { ...delivery, directDelivery: true })
    assert.equal(direct.nextInternalStage, undefined)
    assert.equal(direct.matchedTransition.rule?.directDelivery, true)
    assert.equal(next('execute', delivery).nextInternalStage, reviewed ? 'approval' : 'review')
    for (const outcome of ['pull_request', 'detect'] as const) {
      assert.equal(next('execute', { outcome, reviewed, directDelivery: true }).nextInternalStage, reviewed ? 'approval' : 'review')
    }
  }
})

test('plan and handoff each stop once at the declared gate and repairs return to implementation', () => {
  for (const outcome of ['pull_request', 'deliverable', 'detect'] as const) {
    assert.equal(next('clarify', { outcome, needsSpec: true, directAnswer: true }).nextInternalStage, 'spec')
    assert.equal(next('clarify', { outcome, needsSpec: false }).nextInternalStage, 'execute')
    assert.equal(next('spec', { outcome }).nextInternalStage, 'execute')
    assert.equal(next('execute', { outcome }).nextInternalStage, 'review')
    assert.equal(next('review', { outcome }).nextInternalStage, 'approval')
    assert.equal(next('approval', { outcome }).nextInternalStage, 'publish')
    assert.equal(next('publish', { outcome }).nextInternalStage, undefined)
    for (const stage of FACTORY_STAGES) {
      const expected = stage === 'spec' ? 'spec_approval' : stage === 'approval' ? 'human_review' : null
      assert.equal(stageRequiresGate(core, stage, outcome), expected)
    }
    for (const stage of ['review', 'approval'] as const) {
      assert.equal(factoryRepairTransition({ stage, route: { outcome } as never }).nextInternalStage, 'execute')
      assert.equal(next(stage, { outcome, repair: true }).matchedTransition.rule?.repair, true)
      assert.throws(() => factoryRepairTransition({ stage, route: { outcome: 'answer' } as never }), invalid)
    }
  }
})

test('scope exits participate in ordering, so a conflicting stage route cannot bypass review', () => {
  const conflicting = structuredClone(core)
  conflicting.scopes[0].to.unshift({ to: 'completed', when: 'Invalid default' })
  assert.throws(() => evaluateBlueprintNextStage(conflicting, { currentInternalStage: 'review' }), invalid)
  assert.equal(evaluateBlueprintNextStage(conflicting, { currentInternalStage: 'review', repair: true }).nextInternalStage, 'execute')
})

test('only an explicit completion is terminal, even for conditional routing stages', () => {
  const blueprint = factoryBlueprintSchema.parse({
    ...core,
    entry: 'router',
    stages: [...core.stages, { id: 'router', name: 'Router', to: [
      { to: 'router', when: 'cycle', rule: { outcomeIn: ['detect'] } },
      { to: 'implement', when: 'answer', rule: { outcomeIn: ['answer'] } },
      { to: 'completed', when: 'completion is not a valid entry', rule: { outcomeIn: ['deliverable'] } },
    ] }],
  })
  assert.equal(resolveBlueprintInitialStage(blueprint, { outcome: 'answer' }), 'execute')
  for (const outcome of ['pull_request', 'detect', 'deliverable'] as const) {
    assert.throws(() => resolveBlueprintInitialStage(blueprint, { outcome }), invalid)
  }
  assert.throws(() => evaluateBlueprintNextStage(blueprint, { currentInternalStage: 'invalid' as FactoryStage }), invalid)
  const incomplete = structuredClone(core)
  incomplete.stages.find(stage => stage.id === 'review')!.to.pop()
  assert.throws(() => evaluateBlueprintNextStage(incomplete, { currentInternalStage: 'review' }), invalid)
  assert.equal(evaluateBlueprintNextStage(incomplete, { currentInternalStage: 'review', repair: true }).nextInternalStage, 'execute')
})

test('resolveBlueprintStageId maps internal stages onto core diagram stage IDs', () => {
  assert.equal(resolveBlueprintStageId(core, 'clarify'), 'triage')
  assert.equal(resolveBlueprintStageId(core, 'spec'), 'spec')
  assert.equal(resolveBlueprintStageId(core, 'execute'), 'implement')
  assert.equal(resolveBlueprintStageId(core, 'review'), 'review')
  assert.equal(resolveBlueprintStageId(core, 'approval'), 'handoff')
  assert.equal(resolveBlueprintStageId(core, 'publish'), 'handoff')
})

test('a retired stage cannot be reached by a transition or added to a blueprint', () => {
  assert.equal(changeSchema.safeParse({ action: 'advance', stage: 'monitor', reason: 'retired' }).success, false)
  const handoff = core.stages.find(stage => stage.id === 'handoff')!
  const stages = core.stages.map(stage => stage === handoff ? { ...stage, internalStages: ['approval', 'publish', 'monitor'] } : stage)
  assert.equal(factoryBlueprintSchema.safeParse({ ...core, stages }).success, false)
})

test('factoryNextStage delegates cleanly through the declarative blueprint engine', async () => {
  const txWithReviewed = (reviewed: boolean) => ({
    query: async () => ({ rows: [{ reviewed }] }),
  }) as unknown as import('pg').PoolClient

  const baseTask = { id: randomUUID() }
  assert.equal(
    await factoryNextStage(txWithReviewed(false), { ...baseTask, stage: 'execute', route: { outcome: 'pull_request' } as never }),
    'review',
  )
  assert.equal(
    await factoryNextStage(txWithReviewed(true), { ...baseTask, stage: 'execute', route: { outcome: 'pull_request' } as never }),
    'approval',
  )
  assert.equal(
    await factoryNextStage(txWithReviewed(false), { ...baseTask, stage: 'execute', route: { outcome: 'answer' } as never }),
    undefined,
  )
  assert.equal(
    await factoryNextStage(txWithReviewed(false), { ...baseTask, stage: 'review', route: { outcome: 'detect' } as never }),
    'approval',
  )
})

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { CORE_FACTORY_BLUEPRINT } from './blueprint-spec'
import {
  BUILTIN_FACTORY_WORKERS,
  factoryWorkerSchema,
  resolveWorkerForStage,
  workerCreateInputSchema,
  workerUpdateInputSchema,
} from './worker-contract'

test('built-in Factory workers cover all 4 core work stages with implementer persistent and reviewer isolated', () => {
  assert.deepEqual(
    BUILTIN_FACTORY_WORKERS.map(worker => worker.id),
    ['triager', 'planner', 'implementer', 'reviewer'],
  )
  for (const worker of BUILTIN_FACTORY_WORKERS) {
    assert.equal(factoryWorkerSchema.parse(worker).id, worker.id)
  }
  const builtinIds = new Set(BUILTIN_FACTORY_WORKERS.map(worker => worker.id))
  for (const stage of CORE_FACTORY_BLUEPRINT.stages) {
    if (stage.workerId) assert.equal(builtinIds.has(stage.workerId), true)
  }
  assert.equal(BUILTIN_FACTORY_WORKERS.find(w => w.id === 'implementer')?.conversationMode, 'persistent')
  assert.equal(BUILTIN_FACTORY_WORKERS.find(w => w.id === 'reviewer')?.conversationMode, 'isolated')
})

test('fail-closed worker contract invariants reject persistent reviewers, unsupported harnesses and unpersisted overrides', () => {
  // Reviewer cannot use persistent conversation mode on any schema.
  const persistentReviewer = {
    id: 'custom-reviewer',
    name: 'Strict Reviewer',
    kind: 'custom',
    capabilityRole: 'reviewer',
    conversationMode: 'persistent',
    stageIds: ['review'],
  }
  assert.equal(factoryWorkerSchema.safeParse(persistentReviewer).success, false)
  assert.equal(
    workerCreateInputSchema.safeParse({
      name: 'Strict Reviewer',
      capabilityRole: 'reviewer',
      conversationMode: 'persistent',
    }).success,
    false,
  )
  assert.equal(
    workerUpdateInputSchema.safeParse({
      version: 1,
      name: 'Strict Reviewer',
      capabilityRole: 'reviewer',
      conversationMode: 'persistent',
    }).success,
    false,
  )

  const workerWithRouting = (routing: Record<string, unknown>) =>
    factoryWorkerSchema.safeParse({
      id: 'worker-a',
      name: 'Worker A',
      kind: 'custom',
      capabilityRole: 'implementer',
      routing,
    })
  assert.equal(workerWithRouting({ harness: 'eve_factory', place: 'device', provider: 'openrouter' }).success, false)
  assert.equal(workerWithRouting({ harness: 'inherit', place: 'device', provider: 'openrouter' }).success, false)
  assert.equal(workerWithRouting({ harness: 'eve_factory', place: 'cloud' }).success, false)
  assert.equal(workerWithRouting({ harness: 'codex', place: 'cloud', provider: 'openrouter' }).success, false)

  // Custom worker mutations reject non-default fields that content-only AgentProfileStore does not persist.
  const checkCustomRejection = (payload: Record<string, unknown>, expectedPath: string) => {
    const createRes = workerCreateInputSchema.safeParse({ name: 'Custom', ...payload })
    assert.equal(createRes.success, false)
    assert.equal(createRes.error.issues[0]?.path.join('.'), expectedPath)
    const updateRes = workerUpdateInputSchema.safeParse({ version: 1, name: 'Custom', ...payload })
    assert.equal(updateRes.success, false)
    const issue = updateRes.error.issues[0]
    const field = issue?.code === 'invalid_union' ? issue.errors[0]?.[0] : issue
    assert.equal(field?.path.join('.'),expectedPath)
  }
  checkCustomRejection({ routing: { harness: 'codex', place: 'cloud' } }, 'routing')
  checkCustomRejection({ routing: { harness: 'cursor', place: 'cloud', model: 'sonnet', source: { kind: 'api_key', keyId: '33333333-3333-4333-8333-333333333333' } } }, 'routing')
  checkCustomRejection({ routing: { harness: 'cursor', place: 'device', deviceId: '11111111-1111-4111-8111-111111111111', agentId: '22222222-2222-4222-8222-222222222222', model: 'sonnet', source: { kind: 'api_key', keyId: '33333333-3333-4333-8333-333333333333' } } }, 'routing')
  for (const capabilityRole of ['classifier', 'planner']) checkCustomRejection({ capabilityRole }, 'capabilityRole')
  checkCustomRejection({ capabilityRole: 'analyst', stageIds: ['implement'] }, 'stageIds')
  checkCustomRejection({ capabilityRole: 'implementer', stageIds: ['spec'] }, 'stageIds')
  checkCustomRejection({ capabilityRole: 'implementer', stageIds: ['review'] }, 'stageIds')
  checkCustomRejection({ capabilityRole: 'reviewer', stageIds: ['implement'] }, 'stageIds')
  checkCustomRejection({ capabilityRole: 'reviewer', conversationMode: 'persistent' }, 'conversationMode')
  checkCustomRejection({ stageIds: ['triage'] }, 'stageIds')

  // Creation defaults to implementation. Custom workers may opt into persistent conversations (except reviewers) and device local_cli Cursor.
  assert.equal(workerCreateInputSchema.parse({ name: 'New' }).capabilityRole, 'implementer')
  assert.equal(workerCreateInputSchema.parse({ name: 'Persistent', conversationMode: 'persistent' }).conversationMode, 'persistent')
  assert.equal(workerCreateInputSchema.safeParse({
    name: 'Cursor Local',
    routing: { harness: 'cursor', place: 'device', deviceId: '11111111-1111-4111-8111-111111111111', agentId: '22222222-2222-4222-8222-222222222222', model: 'sonnet', source: { kind: 'local_cli' } },
  }).success, true)
  assert.ok(workerCreateInputSchema.safeParse({ name: 'Plan', capabilityRole: 'analyst' }).success)
  assert.ok(workerCreateInputSchema.safeParse({ name: 'Plan', capabilityRole: 'analyst', stageIds: ['spec'] }).success)
  assert.ok(workerCreateInputSchema.safeParse({ name: 'Security Reviewer', capabilityRole: 'reviewer' }).success)
  assert.ok(workerCreateInputSchema.safeParse({ name: 'Security Reviewer', capabilityRole: 'reviewer', stageIds: ['review'], conversationMode: 'isolated' }).success)
  assert.ok(workerUpdateInputSchema.safeParse({ name: 'Revised', capabilityRole: 'analyst', stageIds: ['spec'] }).success)
  assert.ok(workerUpdateInputSchema.safeParse({ name: 'Revised Reviewer', capabilityRole: 'reviewer', stageIds: ['review'] }).success)
  assert.ok(!('capabilityRole' in workerUpdateInputSchema.parse({ name: 'Revised' })))
  assert.ok(!('conversationMode' in workerUpdateInputSchema.parse({ name: 'Revised' })))
  assert.equal(workerCreateInputSchema.safeParse({ name: 'Content Only', instructions: 'Be strict.' }).success, true)
  assert.equal(workerUpdateInputSchema.safeParse({ version: 1, name: 'Content Only', stageIds: ['implement'] }).success, true)

  // Duplicate stageIds/skills and extra fields fail closed.
  assert.equal(workerCreateInputSchema.safeParse({ name: 'Dup', stageIds: ['implement', 'implement'] }).success, false)
  assert.equal(workerCreateInputSchema.safeParse({ name: 'Extra', token: 'secret' }).success, false)
})

test('a Worker selects a concrete location, registered Agent and model account', () => {
  const source = { kind: 'api_key', keyId: randomUUID() }
  const model = { harness: 'codex', model: 'gpt-5', place: 'cloud' }
  const valid = (routing: unknown) => workerUpdateInputSchema.safeParse({ version: 1, routing }).success
  assert.equal(valid({ harness: 'inherit' }), false)
  assert.ok(valid({ ...model, source }))
  const local = { ...model, source, place: 'device', deviceId: randomUUID() }
  assert.equal(valid(local), false)
  assert.equal(valid({ ...model, source, deviceId: local.deviceId }), false)
  assert.equal(valid({ ...model, source, place: 'inherit' }), false)
  assert.ok(valid({ ...local, agentId: randomUUID() }))
  assert.ok(valid({ ...model, source: { kind: 'subscription', connectionId: randomUUID() } }))
  for (const incomplete of [model, { source }, { ...model, source: { kind: 'credits' } },
    { ...model, source: { ...source, connectionId: randomUUID() } }, { ...model, source: { ...source, keyId: 'default' } }])
    assert.equal(valid(incomplete), false)
})

test('resolveWorkerForStage maps internal and blueprint stages and leaves human gates unassigned', () => {
  assert.equal(resolveWorkerForStage('research'), null)
  assert.equal(resolveWorkerForStage('clarify')?.id, 'triager')
  assert.equal(resolveWorkerForStage('triage')?.id, 'triager')
  assert.equal(resolveWorkerForStage('spec')?.id, 'planner')
  assert.equal(resolveWorkerForStage('execute')?.id, 'implementer')
  assert.equal(resolveWorkerForStage('implement')?.id, 'implementer')
  assert.equal(resolveWorkerForStage('review')?.id, 'reviewer')
  assert.equal(resolveWorkerForStage('verify'), null)

  for (const humanStage of ['approval', 'publish', 'handoff']) {
    assert.equal(resolveWorkerForStage(humanStage), null)
  }
})

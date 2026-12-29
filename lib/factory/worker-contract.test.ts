import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { EVE_FACTORY_CONTRACT_VERSION, eveFactoryPlanSchema } from '../eve/factory/contract'
import { eveFactoryConversationAddress, eveFactoryScopeAuth, eveFactorySessionAuth } from '../eve/factory/session'
import { CORE_FACTORY_BLUEPRINT } from './blueprint-spec'
import { FactoryError } from './contract'
import {
  BUILTIN_FACTORY_WORKERS,
  factoryWorkerSchema,
  resolveWorkerExecutionRoute,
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

test('fail-closed worker contract invariants reject persistent reviewer, device eve_factory/provider, and unpersisted custom overrides', () => {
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

  // eve_factory and any provider route execute on cloud only (reject place === 'device').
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
  assert.equal(workerWithRouting({ harness: 'eve_factory', place: 'cloud', provider: 'openrouter' }).success, true)
  assert.equal(workerWithRouting({ harness: 'codex', place: 'cloud', provider: 'openrouter' }).success, false)

  // Custom worker mutations reject non-default fields that content-only AgentProfileStore does not persist.
  const checkCustomRejection = (payload: Record<string, unknown>, expectedPath: string) => {
    const createRes = workerCreateInputSchema.safeParse({ name: 'Custom', ...payload })
    assert.equal(createRes.success, false)
    assert.equal(createRes.error.issues[0]?.path.join('.'), expectedPath)
    const updateRes = workerUpdateInputSchema.safeParse({ version: 1, name: 'Custom', ...payload })
    assert.equal(updateRes.success, false)
    assert.equal(updateRes.error.issues[0]?.path.join('.'), expectedPath)
  }
  checkCustomRejection({ routing: { harness: 'codex', place: 'cloud' } }, 'routing')
  checkCustomRejection({ conversationMode: 'persistent' }, 'conversationMode')
  checkCustomRejection({ capabilityRole: 'analyst' }, 'capabilityRole')
  checkCustomRejection({ stageIds: ['review'] }, 'stageIds')

  // Default content-only custom worker payload succeeds (including echoing default stageIds: ['implement']).
  assert.equal(workerCreateInputSchema.safeParse({ name: 'Content Only', instructions: 'Be strict.' }).success, true)
  assert.equal(workerUpdateInputSchema.safeParse({ version: 1, name: 'Content Only', stageIds: ['implement'] }).success, true)

  // Duplicate stageIds/skills and extra fields fail closed.
  assert.equal(workerCreateInputSchema.safeParse({ name: 'Dup', stageIds: ['implement', 'implement'] }).success, false)
  assert.equal(workerCreateInputSchema.safeParse({ name: 'Extra', token: 'secret' }).success, false)
})

test('resolveWorkerForStage maps internal and blueprint stages and leaves human gates unassigned', () => {
  assert.equal(resolveWorkerForStage('research'), null)
  assert.equal(resolveWorkerForStage('clarify')?.id, 'triager')
  assert.equal(resolveWorkerForStage('triage')?.id, 'triager')
  assert.equal(resolveWorkerForStage('spec')?.id, 'planner')
  assert.equal(resolveWorkerForStage('execute')?.id, 'implementer')
  assert.equal(resolveWorkerForStage('implement')?.id, 'implementer')
  assert.equal(resolveWorkerForStage('review')?.id, 'reviewer')
  assert.equal(resolveWorkerForStage('verify')?.id, 'reviewer')

  for (const humanStage of ['approval', 'publish', 'monitor', 'handoff']) {
    assert.equal(resolveWorkerForStage(humanStage), null)
  }
})

test('resolveWorkerExecutionRoute reuses #3081 matrix and refuses eve_factory on device', () => {
  const mkWorker = (routing: Record<string, unknown>) =>
    factoryWorkerSchema.parse({
      id: 'route-test',
      name: 'Route Test',
      kind: 'custom',
      capabilityRole: 'implementer',
      routing,
    })

  assert.equal(
    resolveWorkerExecutionRoute(mkWorker({ harness: 'inherit', place: 'inherit' }), { place: 'cloud', harness: 'claude_code' }).routeId,
    'cloud.claude_code',
  )
  assert.equal(
    resolveWorkerExecutionRoute(mkWorker({ harness: 'codex', place: 'device' }), { place: 'cloud', harness: 'claude_code' }).routeId,
    'device.codex',
  )
  assert.equal(
    resolveWorkerExecutionRoute(mkWorker({ harness: 'eve_factory', place: 'cloud', provider: 'openrouter' }), { place: 'cloud' }).routeId,
    'cloud.eve_factory',
  )

  // eve_factory with inherited device place refuses fail-closed!
  assert.throws(
    () => resolveWorkerExecutionRoute(mkWorker({ harness: 'eve_factory', place: 'inherit', provider: 'openrouter' }), { place: 'device' }),
    (error: unknown) => error instanceof FactoryError && error.code === 'factoryRouteUnavailable',
  )
})

test('Eve Factory plan/session schemas and addressing enforce isolated reviewer invariants', () => {
  const basePlan = {
    version: EVE_FACTORY_CONTRACT_VERSION,
    role: 'implementer' as const,
    provider: 'openrouter',
    model: 'openrouter/vendor/model-a',
    effort: null,
    sessionOpens: 0,
    sessionId: null,
    deliveryId: null,
    capabilityLimitations: [],
    releasedWhileWaiting: true as const,
  }

  // Omitted conversationMode defaults to isolated for backwards compatibility.
  const parsedDefault = eveFactoryPlanSchema.parse(basePlan)
  assert.equal(parsedDefault.conversationMode, 'isolated')

  // Implementer may declare persistent mode on contract schema with workerId.
  const parsedPersistent = eveFactoryPlanSchema.parse({
    ...basePlan,
    workerId: 'implementer',
    conversationMode: 'persistent',
  })
  assert.equal(parsedPersistent.conversationMode, 'persistent')
  assert.equal(parsedPersistent.workerId, 'implementer')

  // Reviewer + persistent fails closed on BOTH eveFactoryPlanSchema and eveFactorySessionSchema!
  assert.equal(
    eveFactoryPlanSchema.safeParse({
      ...basePlan,
      role: 'reviewer',
      workerId: 'reviewer',
      conversationMode: 'persistent',
    }).success,
    false,
  )
  assert.equal(
    eveFactorySessionAuth({
      authenticator: 'mikka',
      principalType: 'user',
      principalId: 'owner-1',
      attributes: {
        surface: 'factory',
        eveFactory: JSON.stringify({
          version: EVE_FACTORY_CONTRACT_VERSION,
          runId: randomUUID(),
          taskId: randomUUID(),
          attemptId: randomUUID(),
          role: 'reviewer',
          provider: 'openrouter',
          model: 'openrouter/vendor/model-a',
          effort: null,
          readOnly: true,
          workerId: 'reviewer',
          conversationMode: 'persistent',
        }),
      },
    }),
    null,
  )

  // Session address: persistent implementer shares address across attempts on the same task.
  const taskId = randomUUID()
  const attempt1 = randomUUID()
  const attempt2 = randomUUID()
  const addr1 = eveFactoryConversationAddress({
    ownerId: 'owner-1',
    workspaceId: 'ws-1',
    taskId,
    attemptId: attempt1,
    role: 'implementer',
    workerId: 'implementer',
    conversationMode: 'persistent',
  })
  const addr2 = eveFactoryConversationAddress({
    ownerId: 'owner-1',
    workspaceId: 'ws-1',
    taskId,
    attemptId: attempt2,
    role: 'implementer',
    workerId: 'implementer',
    conversationMode: 'persistent',
  })
  assert.equal(addr1, JSON.stringify(['mikka-factory-worker', 'owner-1', 'ws-1', taskId, 'implementer']))
  assert.equal(addr1, addr2)

  // Session address: reviewer ALWAYS stays isolated per attempt even if persistent is passed!
  const revAddr1 = eveFactoryConversationAddress({
    ownerId: 'owner-1',
    workspaceId: 'ws-1',
    taskId,
    attemptId: attempt1,
    role: 'reviewer',
    workerId: 'reviewer',
    conversationMode: 'persistent',
  })
  const revAddr2 = eveFactoryConversationAddress({
    ownerId: 'owner-1',
    workspaceId: 'ws-1',
    taskId,
    attemptId: attempt2,
    role: 'reviewer',
    workerId: 'reviewer',
    conversationMode: 'persistent',
  })
  assert.equal(revAddr1, JSON.stringify(['mikka-factory', 'owner-1', 'ws-1', taskId, attempt1]))
  assert.notEqual(revAddr1, revAddr2)

  // Isolated mode or missing workerId preserves per-attempt address.
  assert.equal(
    eveFactoryConversationAddress({
      ownerId: 'owner-1',
      workspaceId: 'ws-1',
      taskId,
      attemptId: attempt1,
      role: 'implementer',
      workerId: '',
      conversationMode: 'persistent',
    }),
    JSON.stringify(['mikka-factory', 'owner-1', 'ws-1', taskId, attempt1]),
  )

  // Scope auth forces reviewer to isolated and preserves persistent implementer metadata.
  const implAuth = eveFactoryScopeAuth('owner-1', { botId: randomUUID(), workspaceId: randomUUID() }, {
    ...parsedPersistent,
    runId: randomUUID(),
    taskId,
    attemptId: attempt1,
    readOnly: false,
  })
  assert.equal(eveFactorySessionAuth(implAuth)?.workerId, 'implementer')
  assert.equal(eveFactorySessionAuth(implAuth)?.conversationMode, 'persistent')

  const reviewerAuth = eveFactoryScopeAuth('owner-1', { botId: randomUUID(), workspaceId: randomUUID() }, {
    ...parsedDefault,
    role: 'reviewer',
    workerId: 'reviewer',
    conversationMode: 'persistent',
    runId: randomUUID(),
    taskId,
    attemptId: attempt1,
    readOnly: true,
  })
  assert.equal(eveFactorySessionAuth(reviewerAuth)?.conversationMode, 'isolated')
})

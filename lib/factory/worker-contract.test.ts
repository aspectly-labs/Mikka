import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { EVE_FACTORY_CONTRACT_VERSION, eveFactoryPlanSchema } from '../eve/factory/contract'
import { eveFactoryConversationAddress, eveFactoryScopeAuth, eveFactorySessionAuth } from '../eve/factory/session'
import { FactoryError } from './contract'
import {
  BUILTIN_FACTORY_WORKERS,
  WORKER_CONVERSATION_MODES,
  WORKER_HARNESSES,
  factoryWorkerSchema,
  resolveWorkerExecutionRoute,
  resolveWorkerForStage,
  workerCreateInputSchema,
  workerRoutingSchema,
  workerUpdateInputSchema,
} from './worker-contract'

test('built-in Factory workers cover all 5 core stages with implementer persistent and reviewer isolated', () => {
  assert.deepEqual([...WORKER_HARNESSES], ['inherit', 'claude_code', 'codex', 'eve_factory'])
  assert.deepEqual([...WORKER_CONVERSATION_MODES], ['isolated', 'persistent'])
  assert.deepEqual(
    BUILTIN_FACTORY_WORKERS.map(worker => worker.id),
    ['researcher', 'triager', 'planner', 'implementer', 'reviewer'],
  )
  for (const worker of BUILTIN_FACTORY_WORKERS) {
    assert.equal(factoryWorkerSchema.parse(worker).id, worker.id)
  }
  assert.equal(BUILTIN_FACTORY_WORKERS.find(w => w.id === 'implementer')?.conversationMode, 'persistent')
  assert.equal(BUILTIN_FACTORY_WORKERS.find(w => w.id === 'reviewer')?.conversationMode, 'isolated')
})

test('fail-closed worker contract invariants reject persistent reviewer and device eve_factory', () => {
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

  // eve_factory executes on cloud only (reject place === 'device').
  assert.equal(
    workerRoutingSchema.safeParse({ harness: 'eve_factory', place: 'device', provider: 'openrouter' }).success,
    false,
  )
  assert.equal(
    workerRoutingSchema.safeParse({ harness: 'eve_factory', place: 'cloud', provider: 'openrouter' }).success,
    true,
  )

  // Native CLI harnesses cannot combine with an eve_factory provider.
  assert.equal(
    workerRoutingSchema.safeParse({ harness: 'codex', place: 'cloud', provider: 'openrouter' }).success,
    false,
  )

  // Duplicate stageIds/skills and extra fields fail closed.
  assert.equal(
    workerCreateInputSchema.safeParse({ name: 'Dup', stageIds: ['implement', 'implement'] }).success,
    false,
  )
  assert.equal(
    workerCreateInputSchema.safeParse({ name: 'Extra', token: 'secret' }).success,
    false,
  )
})

test('resolveWorkerForStage maps internal and blueprint stages and leaves human gates unassigned', () => {
  assert.equal(resolveWorkerForStage('research')?.id, 'researcher')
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
  const mkRouting = (overrides: Record<string, unknown>) => ({
    routing: workerRoutingSchema.parse(overrides),
  })

  assert.equal(
    resolveWorkerExecutionRoute(mkRouting({ harness: 'inherit', place: 'inherit' }), { place: 'cloud', harness: 'claude_code' }).routeId,
    'cloud.claude_code',
  )
  assert.equal(
    resolveWorkerExecutionRoute(mkRouting({ harness: 'codex', place: 'device' }), { place: 'cloud', harness: 'claude_code' }).routeId,
    'device.codex',
  )
  assert.equal(
    resolveWorkerExecutionRoute(mkRouting({ harness: 'eve_factory', place: 'cloud', provider: 'openrouter' }), { place: 'cloud' }).routeId,
    'cloud.eve_factory',
  )

  // eve_factory with inherited device place refuses fail-closed!
  assert.throws(
    () => resolveWorkerExecutionRoute(mkRouting({ harness: 'eve_factory', place: 'inherit', provider: 'openrouter' }), { place: 'device' }),
    (error: unknown) => error instanceof FactoryError && error.code === 'factoryRouteUnavailable',
  )
})

test('Eve Factory plan schema and session addressing preserve persistent implementer and isolated reviewer invariants', () => {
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

  // Implementer may use persistent mode with workerId.
  const parsedPersistent = eveFactoryPlanSchema.parse({
    ...basePlan,
    workerId: 'implementer',
    conversationMode: 'persistent',
  })
  assert.equal(parsedPersistent.conversationMode, 'persistent')
  assert.equal(parsedPersistent.workerId, 'implementer')

  // Reviewer + persistent fails closed at schema boundary.
  assert.equal(
    eveFactoryPlanSchema.safeParse({
      ...basePlan,
      role: 'reviewer',
      workerId: 'reviewer',
      conversationMode: 'persistent',
    }).success,
    false,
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

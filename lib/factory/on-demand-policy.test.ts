import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  evaluateFactoryActivation,
  FACTORY_ALWAYS_ON_COUPLING_AUDIT,
  shouldInjectFactoryPromptPolicy,
  shouldRunFactoryLifecycleForWork,
} from './on-demand-policy'

const BOTH_ON = { factoryRouting: true, factoryLifecycle: true } as const

test('defaults ordinary chats, threads, and untagged tasks to eve_direct even when switches are on', () => {
  const chat = evaluateFactoryActivation({ switches: BOTH_ON, workKind: 'chat' })
  assert.equal(chat.mode, 'eve_direct')
  assert.equal(chat.activateFactory, false)
  assert.deepEqual(chat.triggers, [])
  assert.equal(chat.bypassReason, 'ordinary_chat_or_thread')
  assert.deepEqual(chat.enabledSubsystems, [])
  assert.equal(chat.injectFactoryPromptPolicy, false)
  assert.equal(chat.requiresFactoryRecovery, false)

  const thread = evaluateFactoryActivation({ switches: BOTH_ON, workKind: 'thread' })
  assert.equal(thread.mode, 'eve_direct')
  assert.equal(thread.bypassReason, 'ordinary_chat_or_thread')

  const triage = evaluateFactoryActivation({ switches: BOTH_ON, workKind: 'issue_triage' })
  assert.equal(triage.mode, 'eve_direct')
  assert.equal(triage.bypassReason, 'no_engineering_pipeline_requested')
  assert.equal(shouldInjectFactoryPromptPolicy({ switches: BOTH_ON, workKind: 'chat' }), false)
  assert.equal(shouldRunFactoryLifecycleForWork({ switches: BOTH_ON, workKind: 'thread' }), false)
})

test('fails closed to eve_direct when either factoryRouting or factoryLifecycle switch is disabled', () => {
  for (const switches of [
    { factoryRouting: false, factoryLifecycle: true },
    { factoryRouting: true, factoryLifecycle: false },
    { factoryRouting: false, factoryLifecycle: false },
  ]) {
    const decision = evaluateFactoryActivation({
      switches,
      hasExistingFactoryTask: true,
      explicitFactoryRequested: true,
      requiresIndependentReview: true,
      requiresReleasePipeline: true,
      workKind: 'engineering_delivery',
    })
    assert.equal(decision.mode, 'eve_direct')
    assert.equal(decision.activateFactory, false)
    assert.equal(decision.bypassReason, 'factory_switches_disabled')
    assert.deepEqual(decision.triggers, [])
    assert.deepEqual(decision.enabledSubsystems, [])
    assert.equal(decision.injectFactoryPromptPolicy, false)
    assert.equal(decision.requiresFactoryRecovery, false)
  }
})

test('activates factory_on_demand with minimal required subsystems for engineering delivery triggers', () => {
  const continuation = evaluateFactoryActivation({
    switches: BOTH_ON,
    hasExistingFactoryTask: true,
  })
  assert.equal(continuation.mode, 'factory_on_demand')
  assert.equal(continuation.activateFactory, true)
  assert.equal(continuation.bypassReason, null)
  assert.deepEqual(continuation.triggers, ['existing_factory_continuation'])
  assert.deepEqual(continuation.enabledSubsystems, ['routing', 'lifecycle', 'question_recovery'])
  assert.equal(continuation.injectFactoryPromptPolicy, true)
  assert.equal(continuation.requiresFactoryRecovery, true)

  const reviewOnly = evaluateFactoryActivation({
    switches: BOTH_ON,
    requiresIndependentReview: true,
  })
  assert.equal(reviewOnly.mode, 'factory_on_demand')
  assert.deepEqual(reviewOnly.triggers, ['independent_review_gate'])
  assert.deepEqual(reviewOnly.enabledSubsystems, ['routing', 'lifecycle', 'review_checks'])

  const fullDelivery = evaluateFactoryActivation({
    switches: BOTH_ON,
    explicitFactoryRequested: true,
    requiresSpecGate: true,
    requiresVerificationChecks: true,
    requiresReleasePipeline: true,
    workKind: 'engineering_delivery',
  })
  assert.equal(fullDelivery.mode, 'factory_on_demand')
  assert.deepEqual(fullDelivery.triggers, [
    'explicit_factory_task',
    'multi_stage_delivery',
    'independent_review_gate',
    'release_or_publish_pipeline',
  ])
  assert.deepEqual(fullDelivery.enabledSubsystems, [
    'routing',
    'lifecycle',
    'question_recovery',
    'review_checks',
    'release_publish',
  ])
  assert.equal(shouldInjectFactoryPromptPolicy({ switches: BOTH_ON, requiresSpecGate: true }), true)
  assert.equal(shouldRunFactoryLifecycleForWork({ switches: BOTH_ON, requiresReleasePipeline: true }), true)
})

test('audits all known Factory always-on coupling points with unique ids and target decoupling plans', () => {
  assert.ok(FACTORY_ALWAYS_ON_COUPLING_AUDIT.length >= 5)
  const ids = new Set(FACTORY_ALWAYS_ON_COUPLING_AUDIT.map((point) => point.id))
  assert.equal(ids.size, FACTORY_ALWAYS_ON_COUPLING_AUDIT.length)
  for (const point of FACTORY_ALWAYS_ON_COUPLING_AUDIT) {
    assert.ok(point.modulePath.startsWith('lib/'))
    assert.ok(point.currentBehavior.length > 0)
    assert.ok(point.targetOnDemandBehavior.length > 0)
    assert.equal(point.decoupledByPolicy, true)
  }
})

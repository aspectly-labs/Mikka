import assert from 'node:assert/strict'
import { test } from 'node:test'

test('primary task thread predicate excludes fork and side sibling threads while taskThreadRunPredicate keeps forks for budget labels (#4073)', async () => {
  const { currentTaskThreadRunSql, primaryTaskThreadRunPredicate, taskThreadRunPredicate } = await import('./task-thread-run')
  assert.doesNotMatch(taskThreadRunPredicate('r'), /threadRelation" IS DISTINCT FROM 'fork'/)
  assert.match(primaryTaskThreadRunPredicate('r'), /threadRelation" IS DISTINCT FROM 'fork'/)
  assert.match(currentTaskThreadRunSql, /threadRelation" IS DISTINCT FROM 'side'/)
  assert.match(currentTaskThreadRunSql, /threadRelation" IS DISTINCT FROM 'fork'/)
})

test('a follow-up refresh keeps the checkout pinned without an Environment, including a null branch', async () => {
  const { continuationCheckout } = await import('./project-resources/continuation-environment')
  const target = { baseBranch: 'main', sourceBranch: 'candidate-sha', sourceExecution: { baseBranch: 'release', environment: null } }
  assert.deepEqual(continuationCheckout(target, true), {
    environmentId: null, preserveChosen: false, frozenCheckout: true, baseBranch: 'release',
  })
  assert.equal(continuationCheckout({ ...target, sourceExecution: { baseBranch: null, environment: null } }, true).baseBranch, null)
  assert.equal(continuationCheckout({ ...target, sourceExecution: null }, false).baseBranch, 'candidate-sha')
  assert.equal(continuationCheckout({ ...target, sourceExecution: null }, true).baseBranch, 'main')
})

test('continuations refresh only the revision of the original Environment (#4073)', async () => {
  const { resolveContinuationEnvironment, continuationCheckout } = await import('./project-resources/continuation-environment')
  const environment = { id: 'env-a' }
  const source = { environment, baseBranch: 'feature' }
  const target = { baseBranch: 'main', sourceBranch: null }
  assert.deepEqual(continuationCheckout({ ...target, sourceExecution: source }, true),
    { environmentId: 'env-a', preserveChosen: false, frozenCheckout: false, baseBranch: 'main' })
  assert.deepEqual(continuationCheckout({ ...target, sourceExecution: { ...source, environment: { ...environment, chosen: true } } }, true),
    { environmentId: 'env-a', preserveChosen: true, frozenCheckout: false, baseBranch: 'feature' })
  assert.deepEqual(resolveContinuationEnvironment(source), { pinnedEnvironmentId: 'env-a', retainSourceSnapshot: true })
  assert.deepEqual(resolveContinuationEnvironment({ environment: null }, true), { pinnedEnvironmentId: null, retainSourceSnapshot: true })
  assert.deepEqual(resolveContinuationEnvironment(null), { pinnedEnvironmentId: undefined, retainSourceSnapshot: true })
  assert.deepEqual(resolveContinuationEnvironment(null, true), { pinnedEnvironmentId: undefined, retainSourceSnapshot: false })
})

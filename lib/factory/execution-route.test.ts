import assert from 'node:assert/strict'
import test from 'node:test'
import { cloudTaskIdentity } from '../computer/cloud-task-target'
import { FactoryError } from './contract'
import { executionRouteForRun, executionRouteSchema } from './execution-route'

test('only the admitted device and native harness determine the recorded route', () => {
  for (const [kind, place, executor, harnesses] of [
    ['cloud', 'cloud', 'cf_task_machine', ['codex', 'claude_code']],
    ['local', 'device', 'local_daemon', ['codex', 'claude_code', 'cursor']],
  ] as const) {
    for (const harness of harnesses) {
      const actual = executionRouteForRun(kind, { harness })
      const expected = { version: 1, routeId: `${place}.${harness}`, place, executor, harness, provider: null }
      assert.deepEqual(actual, expected)
      assert.deepEqual(executionRouteSchema.parse(actual), expected)
    }
  }
})

test('unsupported devices, harnesses and provider overrides cannot fall back to a native run', () => {
  const unavailable = (error: unknown) => error instanceof FactoryError && error.code === 'factoryRouteUnavailable'
  for (const deviceKind of ['device', 'serverless', null, undefined])
    assert.throws(() => executionRouteForRun(deviceKind, { harness: 'codex' }), unavailable)
  assert.throws(() => executionRouteForRun('cloud', { harness: 'cursor' }), unavailable)
  for (const kind of ['cloud', 'local']) {
    for (const definition of [null, {}, { harness: null }, { harness: 'mock' },
      { harness: 'eve_factory' }, { provider: 'custom' }, { harness: 'codex', provider: 'custom' },
      { harness: 'claude_code', executor: 'eve_factory' }])
      assert.throws(() => executionRouteForRun(kind, definition), unavailable)
  }
})

test('the receipt must match the actual execution route in every field', () => {
  const receipt = executionRouteForRun('local', { harness: 'codex' })
  for (const change of [
    { version: 2 }, { executor: 'cf_task_machine' }, { place: 'cloud' }, { provider: 'custom' },
    { routeId: 'device.claude_code' }, { harness: 'claude_code' }, { harness: 'mock', routeId: 'device.mock' },
  ]) assert.equal(executionRouteSchema.safeParse({ ...receipt, ...change }).success, false)
})

test('Factory keeps the cloud queue run ID and full advisory lock digest', () => {
  assert.deepEqual(cloudTaskIdentity('synthetic-owner', 'factory:10000000-0000-4000-8000-000000000003'), {
    runId: 'bea545c0-7fdd-4cf8-8df7-3b986baf9f6d',
    digest: 'bea545c07fdd7cf8cdf73b986baf9f6dee014c4db9150d2eb1cda9cd436ec5b3',
  })
})

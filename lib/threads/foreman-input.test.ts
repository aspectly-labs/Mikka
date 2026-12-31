import assert from 'node:assert/strict'
import test from 'node:test'
import { buildFactoryExecutionEnvelope } from '../factory/execution-envelope'
import { foremanAutomation } from './foreman-input'

const factoryExecution = buildFactoryExecutionEnvelope({
  entrypoint: 'automation',
  taskKind: 'dispatch_task',
  codeReview: false,
  readOnly: false,
  hasRepository: false,
})

test('foremanAutomation accepts github, linear, slack, composio, and webhook sources and rejects unknown sources', () => {
  const base = {
    scheduleId: '12340000-0000-4000-8000-000000000001',
    occurrenceId: '12340000-0000-4000-8000-000000000002',
    factoryExecution,
  }
  for (const source of ['github', 'linear', 'slack', 'composio', 'webhook'] as const) {
    assert.equal(foremanAutomation.parse({ ...base, source }).source, source)
  }
  assert.equal(foremanAutomation.safeParse({ ...base, source: 'unknown' }).success, false)
})

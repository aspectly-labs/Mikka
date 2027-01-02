import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { test } from 'node:test'
import { auditExternalClientMocks, externalClientMocks, runExternalClientMockPolicy } from './external-client-mock-policy.mjs'

test('provider mocks fail across package, alias, relative and URL module names', () => {
  for (const code of [
    `mock.module('e2b', {})`,
    `t.mock.module('@/lib/computer/e2b-provider', {})`,
    `mock.module('../lib/slack/automation-notice.ts', {})`,
    `mock.module(new URL('../lib/github/user-access.ts', import.meta.url).href, {})`,
    `renamedMock.module('@slack/web-api', {})`,
  ]) {
    const found = externalClientMocks('tests/provider.test.ts', code)
    assert.equal(found.length, 1)
    assert.equal(auditExternalClientMocks(found).length, 1)
    assert.match(auditExternalClientMocks(found)[0], /provider-module-mock:.*use tests\/fakes HTTP service/)
  }
  assert.deepEqual(externalClientMocks('tests/provider.test.ts', `import { Sandbox } from 'e2b'; mock.module('../lib/db/index.ts', {})`), [])
})

test('the repository enforces strict zero external-client mocks with no baseline file', () => {
  assert.equal(existsSync(new URL('./external-client-mock-baseline.json', import.meta.url)), false)
  assert.deepEqual(runExternalClientMockPolicy(), [])
})

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { configuredDeploymentId } from './deployment-id.mjs'

const SHA = 'b8382fabe0123456789abcdef0123456789abcde'

test('build config sets no id outside the production workflow', () => {
  assert.equal(configuredDeploymentId({}), undefined)
  assert.equal(configuredDeploymentId({ MIKKA_DEPLOYMENT_ID: '' }), undefined)
  assert.equal(configuredDeploymentId({ MIKKA_DEPLOYMENT_ID: 'b8382fabe012-1-1' }), 'b8382fabe012-1-1')
  assert.equal(configuredDeploymentId({ MIKKA_DEPLOYMENT_ID: 'dpl_x' }), 'dpl_x')
  assert.throws(() => configuredDeploymentId({ MIKKA_DEPLOYMENT_ID: 'abc.def' }), /not a valid release id/)
})

test('the workflow command prints the id for the current run', () => {
  const out = execFileSync(process.execPath, [fileURLToPath(new URL('./deployment-id.mjs', import.meta.url))], {
    env: { PATH: process.env.PATH, GITHUB_SHA: SHA, GITHUB_RUN_ID: '42', GITHUB_RUN_ATTEMPT: '3' }, encoding: 'utf8',
  })
  assert.equal(out, 'b8382fabe012-42-3\n')
})

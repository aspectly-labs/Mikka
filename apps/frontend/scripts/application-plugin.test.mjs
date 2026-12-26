import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { compileApplication as compile, needsOfficialUi, officialUi, uiFixture } from './application-test-build.mjs'

let sequence = 0

test('the paired Web and desktop builds use one real transport with separate credentials', { skip: needsOfficialUi }, async t => {
  const requests = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, options })
    return Response.json({ ok: true })
  })
  const before = Object.getOwnPropertyDescriptors(globalThis)
  t.after(() => {
    for (const name of ['location', 'window']) {
      if (before[name]) Object.defineProperty(globalThis, name, before[name])
      else delete globalThis[name]
    }
  })
  const body = { version: 1, action: 'preferences.getTimeZoneSetting', args: [] }
  for (const target of ['web', 'desktop']) {
    const source = 'export { request } from ' + JSON.stringify(officialUi.application.transport)
    const { code, inventory } = await compile(source, target, [], officialUi)
    assert.deepEqual(inventory.serverModules, [])
    globalThis.location = new URL(target === 'web' ? 'https://example.test/mikka' : 'mikka://app/mikka')
    globalThis.window = { mikka: { bundled: {} } }
    const client = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64') + '#' + target)
    await client.request('rpc', { body })
    const { url, options } = requests.at(-1)
    assert.equal(url, target === 'web' ? '/mikka/api/rpc' : '/mikka/api/desktop/rpc')
    assert.equal(options.credentials, target === 'web' ? 'same-origin' : 'omit')
    assert.equal(options.method, 'POST')
    assert.deepEqual(JSON.parse(options.body), body)
    assert.equal(new Headers(options.headers).has('authorization'), false)
    if (target === 'desktop') {
      globalThis.window = {}
      await assert.rejects(() => client.request('rpc', { body }), /desktop_preload_unavailable/)
      assert.equal(requests.length, 2)
    }
  }
})

test('both graphs inventory only the registered actions referenced by the shared client', async t => {
  const path = 'packages/client/src/operations.ts'
  const fixture = await uiFixture({
    [path]: `import { rpc, mutateRpc } from './transport'
      export const read = first => rpc(null, first ? 'desktop.session' : 'desktop.bootstrap', [])
      export const send = () => mutateRpc(null, 'preferences.reportTimeZone', ['UTC'])`,
    'packages/client/src/transport.ts': 'export const rpc = (...args) => args; export const mutateRpc = rpc',
  })
  t.after(fixture.cleanup)
  for (const target of ['web', 'desktop']) {
    const { inventory } = await compile('export * from ' + JSON.stringify(join(fixture.dir, path)), target, [], fixture.overlay())
    assert.deepEqual(inventory.usedActions, ['desktop.bootstrap', 'desktop.session', 'preferences.reportTimeZone'])
    assert.deepEqual(inventory.modules, { desktop: ['bootstrap', 'session'], preferences: ['reportTimeZone'] })
    assert.equal(inventory.exports, 3)
    assert.equal(inventory.target, target)
  }
})

test('Vite rejects server modules and unknown or computed RPC names before output', async t => {
  for (const source of ['node:fs', 'electron', 'electron/renderer', 'next/headers', 'server-only',
    '@/lib/auth', '@/lib/intl/i18n-server', '@/app/actions/issues']) {
    await assert.rejects(compile('import ' + JSON.stringify(source)), /FRONTEND_SERVER_(?:IMPORT|MODULE)/)
  }
  for (const [action, expected] of [["'issues.notRegistered'", /FRONTEND_ACTION_NOT_ALLOWED/], ['name', /FRONTEND_RPC_LITERAL_REQUIRED/]]) {
    const path = 'packages/client/src/operation.ts'
    const fixture = await uiFixture({ [path]: 'export const call = name => rpc(null, ' + action + ', [])' })
    t.after(fixture.cleanup)
    await assert.rejects(compile('export * from ' + JSON.stringify(join(fixture.dir, path)), 'web', [], fixture.overlay()), expected)
  }
})

test('review sending compiles in the actual browser graph and preserves workspace refusal validation', async t => {
  for (const target of ['web', 'desktop']) await t.test(target, async () => {
    const source = 'export { sendToAgent, ReviewRequestError } from "@/lib/code-review/client"'
    const { code, inventory } = await compile(source, target)
    assert.deepEqual(inventory.serverModules, [])
    assert.ok(inventory.inputs.includes('lib/code-review/send-contract.ts'))
    const client = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#review-send-${++sequence}`)
    const taskId = 'ba04e4d1-73a5-4b1e-b748-e849daab854f'
    const input = {
      reviewRef: { snapshotId: '25d9452b-2bd1-4ea8-92c6-acb4ce926cb4', sourceVersion: 'a'.repeat(64) },
      comments: [], note: 'Preserve the source boundary.', attachedChecks: [],
      idempotencyKey: '3294df79-5e5a-43d9-ab31-cfc85b946e1b',
    }
    const receipt = {
      submissionId: '3caa20bf-c3a4-4167-8fd8-af8cc30fa02c', reviewRef: input.reviewRef, state: 'blocked',
      agent: { batchId: 'db47abc7-6c83-45ae-9f1e-24ab0ec5f791', destination: 'agent', state: 'prepared',
        sourceVersion: input.reviewRef.sourceVersion, revision: 1, delivery: null },
      github: null, error: 'workspace_request_expired',
    }
    const fetchBefore = globalThis.fetch
    const requests = []
    let reply = receipt
    try {
      globalThis.fetch = async (url, options) => {
        requests.push({ url, options })
        return Response.json(reply, { status: 409 })
      }
      assert.deepEqual(await client.sendToAgent(taskId, input), { kind: 'blocked', receipt })
      assert.equal(requests[0].url, `/mikka/api/tasks/${taskId}/review/send`)
      assert.equal(requests[0].options.method, 'POST')
      assert.deepEqual(JSON.parse(requests[0].options.body), input)
      reply = { ...receipt, error: 'unknown_workspace_failure' }
      await assert.rejects(client.sendToAgent(taskId, input), client.ReviewRequestError)
      assert.equal(requests.length, 2)
    } finally { globalThis.fetch = fetchBefore }
  })
})

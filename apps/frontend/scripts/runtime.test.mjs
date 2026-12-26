import assert from 'node:assert/strict'
import { test } from 'node:test'
import { browserModule } from './test-module.mjs'

test('deployment fetch pins actual API Requests while preserving method, body, headers and abort signal', async () => {
  const { installDeploymentFetch } = await browserModule('export { installDeploymentFetch } from "./apps/frontend/src/web/deployment-fetch.ts"')
  const calls = []
  const target = { location: new URL('https://app.example/mikka'), fetch: async (input, init) => { calls.push({ input, init }); return new Response('ok') } }
  installDeploymentFetch(target, 'release-1')
  const fetch = target.fetch
  installDeploymentFetch(target, 'release-1')
  assert.equal(target.fetch, fetch)
  const signal = new AbortController().signal
  const request = new Request('https://app.example/mikka/api/rpc', { method: 'POST', body: 'payload', headers: { 'x-mikka-rpc': '1' }, signal })
  await target.fetch(request)
  assert.equal(calls[0].input, request)
  assert.equal(calls[0].init.headers.get('x-deployment-id'), 'release-1')
  assert.equal(calls[0].init.headers.get('x-mikka-rpc'), '1')
  assert.equal(await calls[0].input.text(), 'payload')
  assert.equal(calls[0].input.signal.aborted, false)
  await target.fetch('/mikka/api/auth/get-session', { headers: { accept: 'application/json' } })
  assert.equal(calls[1].init.headers.get('x-deployment-id'), 'release-1')
  await target.fetch('/mikka/api/version', { cache: 'no-store' })
  await target.fetch('https://foreign.example/api', { method: 'GET' })
  assert.deepEqual(calls[2].init, { cache: 'no-store' })
  assert.deepEqual(calls[3].init, { method: 'GET' })
})

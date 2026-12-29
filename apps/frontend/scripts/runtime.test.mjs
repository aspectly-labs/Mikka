import assert from 'node:assert/strict'
import { test } from 'node:test'
import { browserModule } from './test-module.mjs'

const { installDeploymentFetch } = await browserModule('export { installDeploymentFetch } from "./apps/frontend/src/web/deployment-fetch.ts"')
const missingAction = () => new Response(null, { status: 404, headers: { 'x-mikka-action-not-found': '1' } })

function page(respond) {
  const calls = [], events = []
  const target = {
    location: new URL('https://app.example/mikka/'),
    get sessionStorage() { throw new Error('storage blocked') },
    dispatchEvent(event) { events.push(event.type); return true },
    async fetch(input, init) { calls.push({ input, init }); return respond(input) },
  }
  target.location.reload = () => assert.fail('a missing action must leave the page open')
  return { target, calls, events }
}

test('deployment fetch pins API Requests and honors init overrides without changing the caller’s headers', async () => {
  const { target, calls } = page(input => input === '/retire' ? missingAction() : new Response('ok'))
  installDeploymentFetch(target, 'release-1')

  const caller = new AbortController()
  const request = new Request('https://app.example/mikka/api/rpc', {
    method: 'POST', body: 'payload', headers: { 'x-mikka-rpc': '1' }, signal: caller.signal,
  })
  await target.fetch(request)
  assert.equal(calls[0].input, request)
  assert.equal(request.headers.has('x-deployment-id'), false)
  const sent = new Request(request, calls[0].init)
  assert.equal(sent.method, 'POST')
  assert.equal(await sent.text(), 'payload')
  assert.equal(sent.headers.get('x-deployment-id'), 'release-1')
  assert.equal(sent.headers.get('x-mikka-rpc'), '1')
  assert.equal(sent.signal.aborted, false)

  const override = new AbortController()
  const session = new Request('https://app.example/mikka/api/auth/get-session', {
    headers: { accept: 'text/plain', 'x-original': '1' }, signal: caller.signal,
  })
  await target.fetch(session, { headers: { accept: 'application/json' }, signal: override.signal })
  assert.equal(calls[1].init.headers.get('x-deployment-id'), 'release-1')
  assert.equal(calls[1].init.headers.get('accept'), 'application/json')
  assert.equal(calls[1].init.headers.has('x-original'), false)
  await target.fetch(session, { signal: null })
  caller.abort()
  assert.equal(sent.signal.aborted, true)
  assert.equal(calls[1].init.signal.aborted, false)
  override.abort()
  assert.equal(calls[1].init.signal.aborted, true)
  // Explicit null detaches the Request's signal while retaining page retirement.
  assert.equal(calls[2].init.signal.aborted, false)
  await target.fetch('/retire')
  assert.equal(calls[2].init.signal.aborted, true)
})

test('foreign requests and the exact version probe bypass pinning and retirement, even after a missing action', async () => {
  const { target, calls, events } = page(input => input === '/missing' ? new Response(null, { status: 404 }) : missingAction())
  installDeploymentFetch(target, 'release-1')
  const version = '/mikka/api/version?fresh=1'
  const foreign = new URL('https://foreign.example/mikka/api/rpc')
  await target.fetch(version, { cache: 'no-store' })
  await target.fetch(foreign, { method: 'GET' })
  await target.fetch('/missing')
  assert.deepEqual(calls[0].init, { cache: 'no-store' })
  assert.deepEqual(calls[1].init, { method: 'GET' })
  assert.equal(calls[2].init?.headers, undefined)
  assert.deepEqual(events, [])

  await target.fetch('/mikka/api/version/history')
  assert.equal(calls[3].init.headers.get('x-deployment-id'), 'release-1')
  await assert.rejects(target.fetch('/write', { method: 'POST' }), /App refresh required/)
  await target.fetch(version)
  await target.fetch(foreign)
  assert.equal(calls.length, 6)
  assert.deepEqual(events, ['mikka:stale-build'])
})

test('without a deployment ID concurrent missing actions retire only their own page once', async () => {
  const first = page(missingAction), second = page(missingAction)
  const signal = installDeploymentFetch(first.target)
  const fetch = first.target.fetch
  const other = installDeploymentFetch(second.target)
  assert.equal(signal.aborted, false)
  const replies = await Promise.all([first.target.fetch('/actions/first'), first.target.fetch('/actions/second')])
  assert.deepEqual(replies.map(response => response.status), [404, 404])
  assert.deepEqual(first.events, ['mikka:stale-build'])
  const late = installDeploymentFetch(first.target)
  assert.equal(late, signal)
  assert.equal(late.aborted, true)
  assert.equal(first.target.fetch, fetch)
  assert.equal(other.aborted, false)
  for (const { init } of first.calls) assert.equal(init.signal.aborted, true)
  await assert.rejects(first.target.fetch('/mikka/api/workspace'), /App refresh required/)
  await assert.rejects(first.target.fetch('/mikka/api/rpc', { method: 'POST', headers: { 'x-mikka-rpc': '1' } }), /App refresh required/)
  assert.equal(first.calls.length, 2)
  assert.deepEqual(second.events, [])
  assert.equal((await second.target.fetch('/mikka/api/rpc')).status, 404)
  assert.equal(second.calls[0].init.headers, undefined)
  assert.deepEqual(second.events, ['mikka:stale-build'])
})

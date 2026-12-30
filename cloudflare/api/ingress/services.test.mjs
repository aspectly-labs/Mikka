import assert from 'node:assert/strict'
import test from 'node:test'
import { liteLlmRequest } from '@mikka/protocol/model-gateway-routes'
import { businessWorkflowDelivery, businessWorldRequest, eveServiceRequest, githubRedeliveryRequest, publicWorkflowDispatch } from './services.mjs'

const origin = 'https://litellm.internal'
const id = 'gen_01ARZ3NDEKTSV4RRFFQ69G5FAV'
const generation = '/v1/mikka/gateway-generation'
const release = 'aaaaaaaaaaaa-1949-1'

test('the private Gateway receipt route forwards only one canonical generation ID', async () => {
  const binding = { fetch(request) {
    assert.equal(request.headers.get('authorization'), 'Bearer proxy-key')
    assert.equal(request.headers.get('cookie'), null)
    return new Response(request.url)
  } }
  const url = `${generation}?id=${id}`
  const request = new Request(origin + url, { headers: { authorization: 'Bearer proxy-key', cookie: 'private' } })
  assert.equal(await liteLlmRequest(request, binding).text(), origin + url)
  for (const path of [generation, `${generation}?ID=${id}`, `${generation}?id=${id}&id=${id}`,
    `${generation}?id=${id}&target=https://example.test`, `${generation}?id=${id}%0A`, `${generation}?id=${id.toLowerCase()}`,
    `${generation}?id=gen_81ARZ3NDEKTSV4RRFFQ69G5FAV`, `${generation}?id=${id}&`, `${generation}?id=%67${id.slice(1)}`,
    `/v1/mikka/catalog?id=${id}`, `/v1/generation?id=${id}`]) {
    assert.equal(liteLlmRequest(new Request(origin + path), binding).status, 404, path)
  }
  const wrongMethod = new Request(origin + url, { method: 'POST' })
  assert.equal(liteLlmRequest(wrongMethod, binding).status, 404)
})

test('private World calls require the instance capability and forward only WDK payload and media headers', async () => {
  const token = 'instance-token'
  const calls = []
  const binding = { fetch: async req => { calls.push(req); return new Response('receipt') } }
  const options = { method: 'POST', body: 'cbor', headers: {
    'content-type': 'application/cbor', 'x-mikka-world-capability': token,
    authorization: 'internal', cookie: 'session=x', 'x-forwarded-host': 'external.example',
  } }
  const url = 'https://world.internal/world/rpc'
  for (const [target, init, expected] of [
    ['https://other.example/world/rpc', options, 404],
    ['http://world.internal/world/rpc', options, 404],
    ['https://world.internal/unknown', options, 404],
    [url, {}, 404], [url, { ...options, headers: {} }, 403],
  ]) assert.equal((await businessWorldRequest(new Request(target, init), binding, token)).status, expected)
  assert.equal(calls.length, 0)
  const result = await businessWorldRequest(new Request(url, options), binding, token)
  assert.equal(await result.text(), 'receipt')
  assert.deepEqual([...calls[0].headers.keys()], ['content-type'])
  assert.equal(await calls[0].text(), 'cbor')
  assert.equal(calls[0].redirect, 'manual')
})

test('the private Eve API preserves session, signed body, stream cancellation and query while removing hop authority', async () => {
  const controller = new AbortController()
  const origin = 'https://eve.internal'
  const product = { 'x-mikka-submission-id': 'submit', 'x-mikka-evaluation-id': 'evaluation',
    'x-mikka-workspace-id': 'workspace', 'x-mikka-locale': 'en', 'x-mikka-bot-id': 'bot' }
  const options = { method: 'POST', body: ' signed bytes ', signal: controller.signal, headers: {
    ...product, authorization: 'Bearer sample', cookie: 'session=fixture', origin: 'https://app.example',
    'x-slack-signature': 'fixture', 'x-forwarded-host': 'other.example', 'x-forwarded-for': '192.0.2.11',
    'x-vercel-id': 'fixture-a', 'x-vercel-region': 'fixture-b', 'x-mikka-world-capability': 'other',
    connection: 'x-hop', 'x-hop': 'drop',
  } }
  let sent
  const stream = new TransformStream()
  const binding = { fetch: async req => { sent = req; return new Response(stream.readable) } }
  for (const url of [origin + '/.well-known/workflow/v1/flow', origin + '/eve/v1/a%2fb',
    'https://other.example/eve/v1/session']) assert.equal((await eveServiceRequest(new Request(url, options), binding)).status, 404)
  const res = await eveServiceRequest(new Request(origin + '/eve/v1/session?botId=sample', options), binding)
  assert.equal(new URL(sent.url).search, '?botId=sample')
  assert.equal(sent.headers.get('authorization'), 'Bearer sample')
  assert.equal(sent.headers.get('x-slack-signature'), 'fixture')
  assert.equal(sent.headers.get('cookie'), 'session=fixture')
  for (const [name, value] of Object.entries(product)) assert.equal(sent.headers.get(name), value)
  for (const name of ['connection', 'x-hop', 'x-forwarded-for', 'x-forwarded-host', 'x-vercel-id', 'x-vercel-region', 'x-mikka-world-capability']) assert.equal(sent.headers.has(name), false)
  assert.equal(await sent.text(), ' signed bytes ')
  const write = stream.writable.getWriter().write(new Uint8Array([42]))
  assert.deepEqual((await res.body.getReader().read()).value, new Uint8Array([42]))
  await write
  controller.abort()
  assert.equal(sent.signal.aborted, true)
})

test('Eve forwarding removes adjacent untrusted headers without skipping live iterator entries', async () => {
  const forbidden = ['cf-connecting-ip', 'cf-container-target-port', 'forwarded', 'host', 'keep-alive',
    'x-forwarded-a', 'x-forwarded-b', 'x-mikka-unrelated-a', 'x-mikka-unrelated-b', 'x-vercel-a', 'x-vercel-b']
  const allowed = { authorization: 'Bearer fixture', cookie: 'owned=fixture',
    'x-mikka-submission-id': 'owned-operation', 'x-slack-signature': 'signed-fixture' }
  let forwarded
  await eveServiceRequest(new Request('https://eve.internal/eve/v1/session', {
    headers: { ...Object.fromEntries(forbidden.map(name => [name, 'untrusted'])), ...allowed },
  }), { fetch: async request => { forwarded = request; return new Response('receipt') } })
  for (const name of forbidden) assert.equal(forwarded.headers.has(name), false, name)
  assert.deepEqual(Object.fromEntries(forwarded.headers), allowed)
})

test('only the named business workflow callback forwards signed bytes to the matching private release', async () => {
  const env = { PUBLIC_ORIGIN: 'https://app.example', MIKKA_DEPLOYMENT_ID: release, BUSINESS_WORLD: {} }
  const url = 'https://business-workflow.internal/.well-known/workflow/v1/flow'
  const headers = { 'x-mikka-eve-release': release, 'x-mikka-queue-time': '123',
    'x-mikka-queue-signature': 'signature', 'cf-queue-retry-count': '0', 'content-type': 'application/json',
    cookie: 'unwanted', authorization: 'unwanted', 'x-forwarded-host': 'untrusted.example' }
  const options = { method: 'POST', body: ' {"event":1}\n', headers }
  let calls = 0
  const send = async req => {
    calls++
    assert.equal(req.url, 'https://app.example/.well-known/workflow/v1/flow')
    assert.equal(req.headers.get('x-forwarded-host'), 'app.example')
    assert.equal(req.headers.get('cookie'), null)
    assert.equal(req.headers.get('authorization'), null)
    assert.equal(req.headers.get('x-mikka-queue-signature'), 'signature')
    assert.equal(await req.text(), options.body)
    return new Response('receipt', { headers: { 'x-mikka-eve-release': release } })
  }
  const run = (target, init) => businessWorkflowDelivery(new Request(target, init), env, send)
  assert.equal((await run(url.replace('flow/v1/flow', 'flow/v1/step'), options)).status, 404)
  assert.equal((await run(url, {})).status, 404)
  assert.equal((await run(url, { ...options, headers: { ...headers, 'x-mikka-eve-release': 'old' } })).status, 409)
  assert.equal((await run(url, { ...options, headers: { ...headers, 'x-mikka-queue-signature': '' } })).status, 403)
  assert.equal(calls, 0)
  assert.equal((await run(url, options)).headers.get('x-mikka-eve-release'), release)
  assert.equal(calls, 1)
  assert.equal(publicWorkflowDispatch('https://app.example/mikka/%2ewell-known/workflow/v1/flow'), true)
  assert.equal(publicWorkflowDispatch('https://app.example/.well-known/workflow/v1/step'), true)
  assert.equal(publicWorkflowDispatch('https://app.example/.well-known/openid-configuration'), false)
})

test('only managed search carries the selected model through the private bridge', async () => {
  const id = 'x-pass-ai-language-model-id'
  const headers = { [id]: 'anthropic/fixture', 'x-pass-authorization': 'ignored' }
  for (const mode of ['generate', 'stream', null]) {
    const path = mode ? `/v1/mikka/managed-search/haiku/${mode}/language-model` : '/v1/messages'
    const request = new Request('https://litellm.internal' + path, { method: 'POST', headers })
    const result = await liteLlmRequest(request, { fetch: req => new Response(null, { headers: req.headers }) })
    assert.equal(result.headers.get(id), mode ? headers[id] : null)
    assert.equal(result.headers.get('x-pass-authorization'), null)
  }
})

test('the private LiteLLM bridge forwards only the model routes with their auth and content headers', async () => {
  const seen = []
  const binding = { fetch: async request => { seen.push(request); return new Response('ok') } }
  const body = JSON.stringify({ model: 'm', api_key: 'person-key', api_base: 'https://provider.example/v1' })
  const headers = { authorization: 'Bearer master', 'x-litellm-api-key': 'Bearer master', 'content-type': 'application/json', cookie: 'session=1',
    'x-forwarded-for': '1.2.3.4', 'cf-connecting-ip': '1.2.3.4', 'anthropic-version': '2023-06-01' }
  for (const path of ['/v1/messages', '/v1/messages/count_tokens', '/v1/responses', '/v1/chat/completions', '/v1/decisions', '/v1/audio/transcriptions']) {
    const res = await liteLlmRequest(new Request('https://litellm.internal' + path, { method: 'POST', headers, body }), binding)
    assert.equal(res.status, 200)
  }
  assert.equal(seen.length, 6)
  for (const request of seen) {
    assert.equal(request.headers.get('authorization'), 'Bearer master')
    assert.equal(request.headers.get('x-litellm-api-key'), 'Bearer master')
    assert.equal(request.headers.get('anthropic-version'), '2023-06-01')
    for (const name of ['cookie', 'x-forwarded-for', 'cf-connecting-ip']) assert.equal(request.headers.get(name), null)
  }
  assert.equal(await seen[2].text(), body)
  assert.equal((await liteLlmRequest(new Request('https://litellm.internal/v1/mikka/catalog', { headers }), binding)).status, 200)
  for (const [url, method] of [['https://litellm.internal/v1/model/info', 'GET'], ['https://litellm.internal/v1/mikka/catalog', 'POST'], ['https://litellm.internal/v1/messages', 'GET'],
    ['https://litellm.internal/v1/messages?x=1', 'POST'], ['https://other.internal/v1/messages', 'POST'], ['https://litellm.internal/key/generate', 'POST']]) {
    assert.equal((await liteLlmRequest(new Request(url, { method, body: method === 'POST' ? '{}' : undefined }), binding)).status, 404)
  }
  assert.equal((await liteLlmRequest(new Request('https://litellm.internal/v1/messages', { method: 'POST', body: '{}' }), undefined)).status, 503)
  assert.equal(seen.length, 7)
})

test('only a validated hosted correlation tag crosses the private LiteLLM transport and the original ACK is untouched', async () => {
  const callId = 'mikka-hosted:00000000-0000-4000-8000-000000000001:wrun_native:step_model:1'
  let received
  const response = new Response('paid stream', { headers: { 'x-litellm-call-id': callId, 'x-litellm-response-cost': '0' } })
  const binding = { fetch: async request => { received = request; return response } }
  const request = value => new Request('https://litellm.internal/v1/chat/completions', {
    method: 'POST', body: '{}', headers: { authorization: 'Bearer internal', 'x-litellm-call-id': value },
  })
  assert.equal(await liteLlmRequest(request(callId), binding), response)
  assert.equal(received.headers.get('x-litellm-call-id'), callId)
  received = undefined
  assert.equal((await liteLlmRequest(request('untrusted arbitrary value'), binding)).status, 400)
  assert.equal(received, undefined)
})

test('GitHub redelivery outbound permits one bodyless private operation and forwards cancellation without caller authority', async () => {
  const origin = 'https://github-redelivery.internal'
  const forwarded = []
  const response = Response.json({ configured: true, scanned: 2, failed: 1, redelivered: 0, errors: 1 }, { status: 502 })
  const binding = { fetch: async request => { forwarded.push(request); return response } }
  for (const [url, options] of [
    [origin + '/ready', { method: 'GET' }], [origin + '/redeliver', { method: 'GET' }],
    [origin + '/redeliver', { method: 'PUT' }], [origin + '/redeliver', { method: 'POST', body: '{}' }],
    [origin + '/redeliver?app=other', { method: 'POST' }], [origin + '/redeliver#other', { method: 'POST' }],
    [origin + '/redeliver/', { method: 'POST' }], ['https://other.example/redeliver', { method: 'POST' }],
  ]) assert.equal((await githubRedeliveryRequest(new Request(url, options), binding)).status, 404)
  assert.equal(forwarded.length, 0)
  assert.equal((await githubRedeliveryRequest(new Request(origin + '/redeliver', { method: 'POST' }), undefined)).status, 503)
  const abort = new AbortController()
  const request = new Request(origin + '/redeliver', { method: 'POST', signal: abort.signal,
    headers: { authorization: 'Bearer synthetic-credential', cookie: 'session=synthetic',
      'x-mikka-internal': 'caller-marker', 'x-github-event': 'push', 'x-hub-signature-256': 'caller-signature' } })
  assert.equal(await githubRedeliveryRequest(request, binding), response)
  assert.equal(forwarded.length, 1)
  assert.equal(forwarded[0].url, origin + '/redeliver')
  assert.equal(forwarded[0].method, 'POST')
  assert.equal(forwarded[0].body, null)
  assert.deepEqual([...forwarded[0].headers], [])
  abort.abort()
  assert.equal(forwarded[0].signal.aborted, true)
})

test('GitHub redelivery accepts actual empty streams and rejects payloads, failed streams and cancellation before dispatch', async () => {
  const endpoint = 'https://github-redelivery.internal/redeliver'
  for (const body of ['', new ReadableStream({ start(controller) {
    controller.enqueue(new Uint8Array()); controller.close()
  } })]) {
    let calls = 0
    const request = new Request(endpoint, { method: 'POST', body, duplex: 'half' })
    assert.notEqual(request.body, null)
    const result = await githubRedeliveryRequest(request, { async fetch(sent) {
      calls++; assert.equal(sent.url, endpoint); assert.equal(sent.body, null)
      assert.deepEqual([...sent.headers], [])
      return new Response(null, { status: 204 })
    } })
    assert.equal(result.status, 204); assert.equal(calls, 1); assert.equal(request.body.locked, false)
  }
  const never = { fetch() { assert.fail('Invalid maintenance request reached the private binding') } }
  const failed = new ReadableStream({ start(controller) { controller.error(new Error('synthetic stream failure')) } })
  for (const body of ['x', failed]) {
    const request = new Request(endpoint, { method: 'POST', body, duplex: 'half', headers: { 'content-length': '0' } })
    assert.equal((await githubRedeliveryRequest(request, never)).status, 404)
    assert.equal(request.body.locked, false)
  }
  let cancelled = false
  const abort = new AbortController()
  const stalled = new Request(endpoint, { method: 'POST', duplex: 'half', signal: abort.signal,
    body: new ReadableStream({ cancel() { cancelled = true } }) })
  const pending = githubRedeliveryRequest(stalled, never)
  abort.abort()
  assert.equal((await pending).status, 404)
  assert.equal(cancelled, true); assert.equal(stalled.body.locked, false)
  const alreadyCancelled = new Request(endpoint, { method: 'POST', signal: abort.signal })
  assert.equal((await githubRedeliveryRequest(alreadyCancelled, never)).status, 404)
})

test('GitHub redelivery bounds unfinished bodies without waiting for cancellation and shares the deadline with the binding', async t => {
  const endpoint = 'https://github-redelivery.internal/redeliver'
  const deadline = new AbortController(), timeoutCalls = []
  let currentDeadline = deadline
  t.mock.method(AbortSignal, 'timeout', ms => { timeoutCalls.push(ms); return currentDeadline.signal })
  let cancelled = 0
  const request = new Request(endpoint, { method: 'POST', duplex: 'half',
    body: new ReadableStream({ cancel() { cancelled++; return new Promise(() => {}) } }) })
  const pending = githubRedeliveryRequest(request, { fetch() { assert.fail('Incomplete body reached the binding') } })
  deadline.abort()
  assert.equal((await pending).status, 404)
  assert.equal(cancelled, 1); assert.equal(request.body.locked, false)
  assert.deepEqual(timeoutCalls, [40_000])

  const forwardedDeadline = new AbortController()
  currentDeadline = forwardedDeadline
  let forwarded
  assert.equal((await githubRedeliveryRequest(new Request(endpoint, { method: 'POST', body: '' }), {
    async fetch(sent) { forwarded = sent; return new Response(null, { status: 204 }) },
  })).status, 204)
  assert.equal(forwarded.signal.aborted, false)
  forwardedDeadline.abort()
  assert.equal(forwarded.signal.aborted, true)
  assert.deepEqual(timeoutCalls, [40_000, 40_000])
})

test('GitHub redelivery rejects the first body byte and malformed or unbounded empty chunks before dispatch', async () => {
  const endpoint = 'https://github-redelivery.internal/redeliver'
  for (const value of [new Uint8Array([1]), 'malformed']) {
    let cancelled = 0
    const request = new Request(endpoint, { method: 'POST', duplex: 'half', body: new ReadableStream({
      start(controller) { controller.enqueue(value) },
      cancel() { cancelled++; return new Promise(() => {}) },
    }) })
    assert.equal((await githubRedeliveryRequest(request, { fetch() { assert.fail('Payload reached the binding') } })).status, 404)
    assert.equal(cancelled, 1); assert.equal(request.body.locked, false)
  }
  for (const count of [15, 16, Infinity]) {
    let cancelled = 0, chunks = 0, calls = 0
    const request = new Request(endpoint, { method: 'POST', duplex: 'half', body: new ReadableStream({
      pull(controller) { if (chunks++ === count) controller.close(); else controller.enqueue(new Uint8Array()) },
      cancel() { cancelled++; return new Promise(() => {}) },
    }) })
    const response = await githubRedeliveryRequest(request, { async fetch() { calls++; return new Response(null, { status: 204 }) } })
    assert.equal(response.status, count === 15 ? 204 : 404)
    assert.equal(calls, count === 15 ? 1 : 0)
    if (count === Infinity) assert.equal(cancelled, 1)
    assert.equal(request.body.locked, false)
  }
  const locked = new Request(endpoint, { method: 'POST', body: '' })
  const reader = locked.body.getReader()
  try { assert.equal((await githubRedeliveryRequest(locked, { fetch() { assert.fail('Locked body reached the binding') } })).status, 404) }
  finally { reader.releaseLock() }
})

test('GitHub redelivery refuses binding redirects without disclosing their location or body', async () => {
  for (const status of [300, 301, 302, 303, 304, 307, 308]) {
    let calls = 0
    const response = await githubRedeliveryRequest(new Request('https://github-redelivery.internal/redeliver', { method: 'POST' }), {
      async fetch(request) {
        calls++; assert.equal(request.redirect, 'manual')
        return new Response(status === 304 ? null : 'synthetic-private-canary', { status, headers: { location: 'https://untrusted.example/other' } })
      },
    })
    assert.equal(calls, 1); assert.equal(response.status, 502)
    assert.equal(response.headers.get('location'), null); assert.equal(await response.text(), '')
    assert.equal(response.headers.get('cache-control'), 'no-store')
  }
})

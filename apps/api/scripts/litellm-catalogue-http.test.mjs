import assert from 'node:assert/strict'
import test from 'node:test'
import { realpathSync } from 'node:fs'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createServer, request as httpRequest } from 'node:http'
import { execFile } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const master = 'synthetic-master-for-catalogue-fixture-only'
const providerKey = 'synthetic-provider-key-must-not-leave-worker'
const catalogue = JSON.parse(await readFile(new URL('../../../deploy/litellm/catalogue.json', import.meta.url)))
const target = new URL(catalogue.target)
const responseBody = { data: [{ id: 'fixture/tool-model', pricing: { input: '0.0000003', output: '0.0000012' },
  context_window: 64000, supports_tool_calling: true }] }

async function server(t, handler) {
  const instance = createServer(handler)
  await new Promise(resolve => instance.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    instance.closeAllConnections()
    await new Promise((resolve, reject) => instance.close(error => error ? reject(error) : resolve()))
  })
  return `127.0.0.1:${instance.address().port}`
}

async function fixture(t) {
  const state = { container: [], metadata: [], containerMode: 'held', upstreamMode: 'json',
    bodyStarted: Promise.withResolvers(), bodyClosed: Promise.withResolvers(), bodyCompleted: false, bodyTiming: {} }
  const containerStarted = Promise.withResolvers()
  const containerAddress = await server(t, (request, response) => {
    state.container.push({ path: request.url, method: request.method, headers: request.headers })
    containerStarted.resolve()
    if (state.containerMode === 'held') return
    const accepted = request.headers.authorization === 'Bearer synthetic-virtual-key'
      || request.url === '/v1/chat/completions'
    response.writeHead(accepted ? 200 : 401, { 'content-type': 'application/json' })
    response.end('{"fixture":"delegated-to-original-converter"}')
  })
  const metadataAddress = await server(t, async (request, response) => {
    state.metadata.push({ path: request.url, method: request.method, headers: request.headers })
    if (request.url !== target.pathname || request.method !== 'GET' || request.headers.host !== target.host) {
      response.writeHead(500); response.end('unexpected fixture destination'); return
    }
    if (typeof state.upstreamMode === 'number') {
      response.writeHead(state.upstreamMode, { 'content-type': 'application/json', 'x-provider-secret': providerKey,
        location: 'https://untrusted.example/must-not-follow' })
      response.end(JSON.stringify({ secret: providerKey })); return
    }
    if (state.upstreamMode === 'html') {
      response.writeHead(200, { 'content-type': 'text/html', 'x-provider-secret': providerKey })
      response.end(providerKey); return
    }
    state.bodyTiming.request = performance.now()
    if (state.upstreamMode === 'headers') {
      response.once('close', () => {
        state.bodyTiming.closed = performance.now()
        state.bodyClosed.resolve({ finished: response.writableEnded })
      })
      state.bodyStarted.resolve()
      return
    }
    if (state.upstreamMode === 'delayed-body') await delay(3000)
    response.writeHead(200, { 'content-type': state.upstreamMode === 'vendor-json'
      ? 'application/vnd.fixture+json; charset=utf-8' : 'application/json; charset=utf-8', 'x-provider-secret': providerKey })
    if (state.upstreamMode === 'body' || state.upstreamMode === 'delayed-body') {
      const finish = new AbortController()
      state.bodyTiming.headers = performance.now()
      response.write('{"data":[')
      response.once('close', () => {
        state.bodyTiming.closed = performance.now()
        finish.abort()
        state.bodyClosed.resolve({ finished: response.writableEnded })
      })
      state.bodyStarted.resolve()
      if (state.upstreamMode === 'delayed-body') {
        state.bodyTiming.expectedFinish = performance.now() + 4000
        await delay(4000, undefined, { signal: finish.signal }).catch(error => {
          if (error.name !== 'AbortError') throw error
        })
        if (!finish.signal.aborted) { state.bodyCompleted = true; response.end(']}') }
      }
      return
    }
    response.end(JSON.stringify(responseBody))
  })
  const require = createRequire(import.meta.url)
  const dependency = createRequire(realpathSync(require.resolve('wrangler/package.json')))
  const { Miniflare, convertV4MiniflareOptions } = dependency('miniflare')
  const { build } = dependency('esbuild')
  const directory = await mkdtemp(join(tmpdir(), 'litellm-catalogue-http-'))
  const production = JSON.parse(await readFile(new URL('../../../cloudflare/litellm/wrangler.jsonc', import.meta.url)))
  // Only the container SDK boundary is replaced. Workerd executes the actual
  // Worker, request validator and catalogue handler, with real HTTP on both
  // upstream boundaries. Its entire outbound service is loopback-only.
  const bundle = await build({ stdin: { contents: "export {default} from './cloudflare/litellm/worker.mjs'",
    resolveDir: root, sourcefile: 'litellm-catalogue-http-fixture.mjs', loader: 'js' },
    bundle: true, format: 'esm', platform: 'browser', external: ['node:*', 'cloudflare:workers'],
    write: false, treeShaking: true, logLevel: 'silent', plugins: [{ name: 'container-boundary', setup(builder) {
      builder.onResolve({ filter: /^@cloudflare\/containers$/ }, () => ({ path: 'container-fixture', namespace: 'fixture' }))
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: `
        export class Container {};
        export class ContainerProxy {};
        export function getContainer(binding,name) {if(name!=='shared')throw Error('unexpected fixture instance');return binding;}` }))
    } }],
  })
  const runtime = new Miniflare(convertV4MiniflareOptions({ cf: false, host: '127.0.0.1', port: 0,
    resourcePersistencePath: directory,
    workers: [{ name: 'litellm-catalogue', modules: true, compatibilityDate: production.compatibility_date,
      compatibilityFlags: production.compatibility_flags, script: bundle.outputFiles[0].text,
      unsafeDirectSockets: [{ host: '127.0.0.1', port: 0 }],
      bindings: { LITELLM_MASTER_KEY: master, AI_GATEWAY_API_KEY: providerKey },
      serviceBindings: { LITELLM_CONTAINER: { external: { address: containerAddress, http: {} } } },
      outboundService: 'catalogue-network-fixture',
    }, { name: 'catalogue-network-fixture', modules: true, compatibilityDate: production.compatibility_date,
      // This network fixture must preserve cancellation before headers too.
      // Keep its transport contract independent of the actual Worker's flags.
      compatibilityFlags: ['nodejs_compat', 'enable_request_signal'],
      script: 'export default {fetch(request,env) {return env.UPSTREAM.fetch(request,{signal:AbortSignal.any([request.signal])})}}',
      serviceBindings: { UPSTREAM: { external: { address: metadataAddress, http: {} } } },
    }],
  }))
  t.after(async () => { await runtime.dispose(); await rm(directory, { recursive: true, force: true }) })
  // Miniflare's development ingress has its own older compatibility flags.
  // Connect to the actual Worker listener so its production cancellation
  // contract is exercised without an unrelated proxy losing the signal.
  const origin = await runtime.unsafeGetDirectURL('litellm-catalogue')
  assert.equal(origin.hostname, '127.0.0.1')
  return { state, origin, containerStarted }
}

test('the authenticated catalogue is readable while the inference container has not started', async t => {
  const { state, origin, containerStarted } = await fixture(t)
  const cancel = new AbortController()
  const pending = fetch(new URL('/v1/mikka/catalog', origin), {
    headers: { authorization: `Bearer ${master}`, cookie: 'synthetic-cookie', 'x-mikka-internal': 'forged' },
    signal: AbortSignal.any([cancel.signal, AbortSignal.timeout(8000)]),
  })
  t.after(() => cancel.abort())
  // The original handler reaches the held container; no elapsed-time guess
  // or mocked fast response can make that dependency pass this regression.
  const result = await Promise.race([pending.then(response => ({ response })), containerStarted.promise.then(() => ({ blocked: true }))])
  if (result.blocked) { cancel.abort(); await pending.catch(() => {}); }
  assert.equal(result.blocked, undefined, 'catalogue read waited for the inference container')
  assert.equal(result.response.status, 200)
  assert.deepEqual(await result.response.json(), responseBody)
  assert.equal(state.container.length, 0)
  assert.equal(state.metadata.length, 1)
  const sent = state.metadata[0]
  assert.equal(sent.path, target.pathname)
  assert.equal(sent.method, 'GET')
  assert.equal(sent.headers.host, target.host)
  assert.equal(sent.headers.accept, 'application/json')
  for (const name of ['authorization', 'x-litellm-api-key', 'cookie', 'x-mikka-internal']) assert.equal(sent.headers[name], undefined)
  assert.equal(JSON.stringify(sent).includes(master), false)
  assert.equal(JSON.stringify(sent).includes(providerKey), false)
  assert.equal(result.response.headers.get('x-provider-secret'), null)
  assert.equal(result.response.headers.get('cache-control'), 'no-store')
})

test('the catalogue shortcut preserves other credentials and fixed-route boundaries over HTTP', async t => {
  const { state, origin } = await fixture(t)
  state.containerMode = 'authorization'
  for (const [name, headers, status] of [
    ['missing key', {}, 401],
    ['wrong key', { authorization: 'Bearer synthetic-wrong-key' }, 401],
    ['virtual key', { authorization: 'Bearer synthetic-virtual-key' }, 200],
    ['dedicated key header', { 'x-litellm-api-key': `Bearer ${master}` }, 401],
    ['dedicated header takes its original precedence', { authorization: `Bearer ${master}`, 'x-litellm-api-key': 'wrong' }, 401],
  ]) await t.test(name, async () => {
    const before = state.container.length
    const response = await fetch(new URL('/v1/mikka/catalog', origin), { headers, signal: AbortSignal.timeout(5000) })
    assert.equal(response.status, status)
    assert.deepEqual(await response.json(), { fixture: 'delegated-to-original-converter' })
    assert.equal(state.container.length, before + 1)
    assert.equal(state.metadata.length, 0)
    for (const [key, value] of Object.entries(headers)) assert.equal(state.container.at(-1).headers[key], value)
  })
  for (const [path, method] of [['/v1/mikka/catalog?target=other', 'GET'], ['/v1/mikka/catalog/', 'GET'],
    ['/v1/mikka/catalog', 'POST'], ['/v1/mikka/catalog', 'HEAD']]) await t.test(`${method} ${path}`, async () => {
    const before = state.container.length
    const response = await fetch(new URL(path, origin), { method, headers: { authorization: `Bearer ${master}` },
      signal: AbortSignal.timeout(5000) })
    assert.equal(response.status, 404)
    assert.equal(await response.text(), '')
    assert.equal(state.metadata.length, 0)
    assert.equal(state.container.length, before)
  })
  await t.test('inference still uses the original container', async () => {
    const before = state.container.length
    const response = await fetch(new URL('/v1/chat/completions', origin), { method: 'POST',
      headers: { authorization: `Bearer ${master}`, 'content-type': 'application/json' }, body: '{}',
      signal: AbortSignal.timeout(5000) })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { fixture: 'delegated-to-original-converter' })
    assert.equal(state.container.length, before + 1)
    assert.equal(state.metadata.length, 0)
  })
})

test('catalogue failures never forward an upstream redirect, body or credential-bearing header', async t => {
  const { state, origin } = await fixture(t)
  for (const mode of [301, 302, 307, 401, 403, 404, 500, 'html']) await t.test(String(mode), async () => {
    state.upstreamMode = mode
    const before = state.metadata.length
    const response = await fetch(new URL('/v1/mikka/catalog', origin), {
      headers: { authorization: `Bearer ${master}` }, signal: AbortSignal.timeout(5000), redirect: 'manual' })
    assert.equal(response.status, 502)
    assert.equal(await response.text(), '')
    assert.equal(response.headers.get('location'), null)
    assert.equal(response.headers.get('x-provider-secret'), null)
    assert.equal(state.metadata.length, before + 1)
    assert.equal(state.container.length, 0)
  })
  await t.test('JSON media types with parameters preserve the authority data', async () => {
    state.upstreamMode = 'vendor-json'
    const response = await fetch(new URL('/v1/mikka/catalog', origin), {
      headers: { authorization: `Bearer ${master}` }, signal: AbortSignal.timeout(5000) })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), responseBody)
  })
})

test('the existing five-second catalogue budget aborts an unfinished upstream body after delayed headers', async t => {
  const { state, origin } = await fixture(t)
  state.upstreamMode = 'delayed-body'
  const start = performance.now()
  const watchdog = AbortSignal.timeout(12000)
  const response = await fetch(new URL('/v1/mikka/catalog', origin), {
    headers: { authorization: `Bearer ${master}` }, signal: watchdog })
  assert.equal(response.status, 200)
  // This body becomes valid JSON at seven seconds. A five-second budget
  // starting only after its three-second headers would wrongly succeed.
  await assert.rejects(response.json(), { name: 'TypeError' })
  const elapsed = performance.now() - start
  assert.equal(watchdog.aborted, false, 'the fixture watchdog must not cancel the application response')
  const closed = await Promise.race([state.bodyClosed.promise, delay(1000).then(() => null)])
  assert.deepEqual(closed, { finished: false }, 'the real upstream socket must be cancelled')
  t.diagnostic(JSON.stringify({ elapsed, upstreamElapsed: state.bodyTiming.closed - state.bodyTiming.request,
    headersAfter: state.bodyTiming.headers - state.bodyTiming.request }))
  assert.equal(state.bodyCompleted, false)
  assert.ok(state.bodyTiming.closed < state.bodyTiming.expectedFinish, 'the socket must close before the valid late body')
  assert.ok(state.bodyTiming.closed - state.bodyTiming.request < 6000, 'the upstream read must retain its original five-second budget')
  assert.ok(elapsed < 8000, 'the client must terminate within the total budget plus HTTP scheduling tolerance')
  assert.equal(state.container.length, 0)
})

test('a disconnected catalogue caller cancels the real upstream body', async t => {
  const { state, origin } = await fixture(t)
  state.upstreamMode = 'body'
  const cancel = new AbortController()
  t.after(() => cancel.abort())
  const response = await fetch(new URL('/v1/mikka/catalog', origin), {
    headers: { authorization: `Bearer ${master}` }, signal: AbortSignal.any([cancel.signal, AbortSignal.timeout(8000)]) })
  await state.bodyStarted.promise
  const read = response.json()
  cancel.abort()
  await assert.rejects(read)
  const closed = await Promise.race([state.bodyClosed.promise, delay(1500).then(() => null)])
  assert.deepEqual(closed, { finished: false }, 'caller cancellation must reach the upstream before its deadline')
  assert.equal(state.container.length, 0)
})

test('a client reset before catalogue headers cancels the real upstream request', async t => {
  const { state, origin } = await fixture(t)
  state.upstreamMode = 'headers'
  const cancel = new AbortController()
  t.after(() => cancel.abort())
  let socket
  const pending = new Promise((resolve, reject) => {
    const client = httpRequest(new URL('/v1/mikka/catalog', origin), {
      headers: { authorization: `Bearer ${master}` }, signal: AbortSignal.any([cancel.signal, AbortSignal.timeout(8000)]) })
    client.once('socket', value => { socket = value })
    client.once('response', resolve)
    client.once('error', reject)
    client.end()
  })
  // The provider has received the real request but has sent no headers/body.
  await Promise.race([state.bodyStarted.promise, pending.then(() => assert.fail('the provider response must remain pending'))])
  const rejected = assert.rejects(pending, { code: 'ECONNRESET' })
  const cancelledAt = performance.now()
  // HTTP/1 permits a sender to finish its half of the connection while it
  // still awaits a response. Reset the connected socket to unambiguously
  // cancel this request before headers, rather than treating FIN as abort.
  assert.ok(socket)
  socket.resetAndDestroy()
  await rejected
  const closed = await Promise.race([state.bodyClosed.promise, delay(1500).then(() => null)])
  assert.deepEqual(closed, { finished: false }, 'caller cancellation must close the upstream before headers')
  t.diagnostic(JSON.stringify({ cancelToUpstreamCloseMs: state.bodyTiming.closed - cancelledAt }))
  assert.equal(state.bodyCompleted, false)
  assert.equal(state.container.length, 0)
})

test('the real container startup reads the same catalogue target as the Worker', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'litellm-catalogue-startup-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const executable = join(directory, 'litellm')
  await writeFile(executable, `#!/bin/sh
exec python3 -c 'import os, json, sys; print(json.dumps({"catalogue": os.environ["MIKKA_LITELLM_CATALOG_URL"], "inference": os.environ["VERCEL_AI_GATEWAY_API_BASE"], "args": sys.argv[1:]}))' "$@"
`)
  await chmod(executable, 0o755)
  const { stdout } = await promisify(execFile)('/bin/sh', [join(root, 'deploy/litellm/start.sh')], {
    env: { PATH: `${directory}:/usr/local/bin:/usr/bin:/bin`,
      VERCEL_AI_GATEWAY_API_BASE: 'https://configured-inference.example/v1',
      MIKKA_LITELLM_CATALOG_URL: 'https://caller-override.example/must-not-be-used' },
  })
  assert.deepEqual(JSON.parse(stdout), { catalogue: catalogue.target, inference: 'https://configured-inference.example/v1',
    args: ['--config', '/app/config.yaml', '--port', '4000', '--host', '0.0.0.0'] })
})

import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { browserModule } from '@mikka/frontend/scripts/test-module'

// Real HTTP body consumption must stop after headers, not only new fetches.
test('a missing action aborts an open business stream and preserves the version probe', { timeout: 5000 }, async t => {
  const { installDeploymentFetch } = await browserModule(
    'export { installDeploymentFetch } from "./apps/frontend/src/web/deployment-fetch.ts"',
    { 'process.env.MIKKA_BASE_PATH': '""' },
  )
  const server = createServer((request, response) => {
    if (request.url === '/api/version') { response.end(JSON.stringify({ build: 'new' })); return }
    if (request.url === '/api/rpc') {
      response.writeHead(404, { 'x-mikka-action-not-found': '1' })
      response.end()
      return
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.write('data: first\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const origin = `http://127.0.0.1:${address.port}`
  const target = Object.assign(new EventTarget(), { fetch: globalThis.fetch, location: new URL(origin) })
  installDeploymentFetch(target)
  const stream = new Request(origin + '/stream')
  const response = await target.fetch(stream)
  const reader = response.body!.getReader()
  assert.match(new TextDecoder().decode((await reader.read()).value), /first/)
  const caller = new AbortController()
  const otherResponse = await target.fetch(new Request(origin + '/stream', { signal: caller.signal }))
  const otherReader = otherResponse.body!.getReader()
  await otherReader.read()
  caller.abort()
  await assert.rejects(otherReader.read(), { name: 'AbortError' })

  const rejected = assert.rejects(reader.read(), { name: 'AbortError' })
  assert.equal((await target.fetch(origin + '/api/rpc', { method: 'POST' })).status, 404)
  await rejected
  assert.equal(stream.signal.aborted, false)
  const version = await target.fetch(origin + '/api/version')
  assert.deepEqual(await version.json(), { build: 'new' })
})

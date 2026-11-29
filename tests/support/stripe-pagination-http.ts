import assert from 'node:assert/strict'
import { createServer } from 'node:http'

/** Script only the provider response; the caller still uses Stripe REST over real loopback HTTP. */
export async function stripePaginationHttp(secretKey: string, reply: (url: URL) => Response | Promise<Response>) {
  const requests: Array<{ path: string; cursor: string | null }> = []
  let handlerError: unknown
  const server = createServer(async (request, response) => {
    response.setHeader('content-type', 'application/json')
    try {
      assert.equal(request.method, 'GET')
      assert.equal(request.headers.authorization, `Bearer ${secretKey}`)
      const url = new URL(request.url!, 'http://fixture.invalid')
      requests.push({ path: url.pathname, cursor: url.searchParams.get('starting_after') })
      const result = await reply(url)
      response.writeHead(result.status)
      response.end(await result.text())
    } catch (error) {
      handlerError ??= error
      response.writeHead(500)
      response.end(JSON.stringify({ error: 'fixture_handler_failure' }))
    }
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const origin = `http://127.0.0.1:${address.port}`
  const originalFetch = globalThis.fetch
  const fetchImpl: typeof fetch = (input, init) => {
    const target = new URL(input instanceof Request ? input.url : String(input))
    assert.equal(target.origin, 'https://api.stripe.com')
    assert.ok(init?.signal instanceof AbortSignal, 'preserve the production Stripe request deadline')
    return originalFetch(origin + target.pathname + target.search, init)
  }
  return {
    fetchImpl,
    requests,
    assertHealthy() { assert.equal(handlerError, undefined) },
    async close() {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    },
  }
}

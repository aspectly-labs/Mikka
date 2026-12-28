import type { TestContext } from 'node:test'

/** Supply priced model IDs or raw Gateway rows that can change on each request. */
export function gatewayCatalog(t: TestContext, offers: string[] | (() => Promise<unknown[]>) = []) {
  t.mock.property(process, 'env', {
    ...process.env, MIKKA_LITELLM_URL: 'https://models.example.test/v1', MIKKA_LITELLM_MASTER_KEY: 'synthetic-claim-only',
    ...(Array.isArray(offers) && offers.length ? { MIKKA_EDITION: 'cloud' } : {}),
  })
  const fetch = globalThis.fetch
  return t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    if (url !== 'https://models.example.test/v1/mikka/catalog') return fetch(url, init)
    const data = typeof offers === 'function' ? await offers()
      : offers.map(id => ({ id, owned_by: id.split('/')[0], type: 'language', tags: ['tool-use'], pricing: { input: 0.000001, output: 0.000002 } }))
    return Response.json({ data })
  })
}

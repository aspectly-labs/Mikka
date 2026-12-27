import type { TestContext } from 'node:test'

/** Exercise the real catalogue reader against a synthetic Gateway response. */
export function gatewayCatalog(t: TestContext, ids: string[] = []) {
  t.mock.property(process, 'env', {
    ...process.env, MIKKA_LITELLM_URL: 'https://models.example.test/v1', MIKKA_LITELLM_MASTER_KEY: 'synthetic-claim-only',
    ...(ids.length ? { MIKKA_EDITION: 'cloud' } : {}),
  })
  const fetch = globalThis.fetch
  return t.mock.method(globalThis, 'fetch', (url: RequestInfo | URL, init?: RequestInit) =>
    url === 'https://models.example.test/v1/mikka/catalog' ? Promise.resolve(Response.json({
      data: ids.map(id => ({ id, owned_by: id.split('/')[0], type: 'language', tags: ['tool-use'], pricing: { input: 0.000001, output: 0.000002 } })),
    })) : fetch(url, init))
}

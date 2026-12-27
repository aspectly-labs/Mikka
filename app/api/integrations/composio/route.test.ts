import assert from 'node:assert/strict'
import { before, mock, test } from 'node:test'
import { RouteRequest, RouteResponse } from '@/lib/server-runtime/server'
import { PluginError } from '../../../../lib/plugins/contracts'

// The generic connect flow starts links for managed OAuth and provider-supported DCR;
// anything outside the store is refused before Composio is asked.
const authorized: { user: string; toolkit: string }[] = []
const store = new Set(['gmail', 'hubspot', 'googlesheets', 'dcr_provider'])
const stub = (path: string, exports: Record<string, unknown>) => mock.module(new URL(path, import.meta.url).href, { namedExports: exports })
mock.module('@/lib/server-runtime/server', { namedExports: { RouteRequest, RouteResponse, after: () => {} } })
stub('../../../../lib/request-log.ts', { noteLogRpcAction: () => {}, noteLogUser: () => {}, withRequestLog: (_path: string, handler: unknown) => handler })
stub('../../../../lib/api-auth.ts', { auth: { api: { getSession: async () => ({ user: { id: 'synthetic-user' } }) } } })
stub('../../../../lib/auth.ts', { authBaseURL: 'https://example.test' })
stub('../../../../lib/composio.ts', {
  getComposio: () => ({ create: async (user: string) => ({ authorize: async (toolkit: string) => { authorized.push({ user, toolkit }); return { id: 'link_1', redirectUrl: 'https://connect.composio.dev/link_1' } } }) }),
  readComposioAccountEmail: () => {}, renameComposioAccount: () => {}, retireComposioAccount: () => {},
})
stub('../../../../lib/composio-account-store.ts', { chooseComposioDefault: () => {}, listComposioAccountRecords: async () => [], noteComposioEmailAttempt: () => {}, saveComposioAccountEmail: () => {} })
stub('../../../../lib/composio-pagination.ts', { listComposioPages: async () => [] })
stub('../../../../lib/composio-config.ts', { isComposioCallbackVerifierConfigured: () => true })
const catalogCalls: { id: string; kind: string; verified: boolean }[] = []
stub('../../../../lib/plugins/catalog.ts', {
  composioToolkitLister: () => async () => ({ items: [] }),
  composioToolkitRetriever: () => async () => ({}),
  assertCatalogToolkit: async (_list: unknown, id: string, kind = 'managed', verify?: unknown) => { catalogCalls.push({ id, kind, verified: typeof verify === 'function' }); if (!store.has(id)) throw new PluginError('integrationToolkitNotSupported', 400) },
})
let POST: typeof import('./route').POST
before(async () => { POST = (await import('./route')).POST })
const connect = (body: unknown, origin: string | null = 'https://example.test', extra: Record<string, string> = {}) =>
  new Request('https://example.test/api/integrations/composio', {
    method: 'POST',
    headers: { cookie: 'session=synthetic', ...(origin === null ? {} : { origin }), 'Content-Type': 'application/json', ...extra },
    body: JSON.stringify(body),
  })

test('any store toolkit starts a per-person Composio connect link', async () => {
  authorized.length = 0; catalogCalls.length = 0
  for (const toolkit of ['hubspot', 'googlesheets', 'dcr_provider']) {
    const response = await POST(connect({ toolkit, returnTo: '/plugins' }) as never)
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { redirectUrl: 'https://connect.composio.dev/link_1' })
    assert.match(response.headers.get('set-cookie') ?? '', /mikka_composio_flow=/)
  }
  assert.deepEqual(authorized, [{ user: 'synthetic-user', toolkit: 'hubspot' }, { user: 'synthetic-user', toolkit: 'googlesheets' }, { user: 'synthetic-user', toolkit: 'dcr_provider' }])
  // The admission check gets the detail retriever so a reduced bulk list is verified on demand.
  assert.deepEqual(catalogCalls, ['hubspot', 'googlesheets', 'dcr_provider'].map(id => ({ id, kind: 'managed', verified: true })))
})

test('a toolkit outside the store, a malformed slug or a cross-origin request never reaches Composio', async () => {
  authorized.length = 0
  const outside = await POST(connect({ toolkit: 'needs_own_keys' }) as never)
  assert.equal(outside.status, 400)
  assert.deepEqual(await outside.json(), { error: 'integrationToolkitNotSupported' })
  assert.equal((await POST(connect({ toolkit: 'Not A Slug' }) as never)).status, 400)
  assert.equal((await POST(connect({ toolkit: 'hubspot', userId: 'someone-else' }) as never)).status, 400)
  assert.equal((await POST(connect({ toolkit: 'hubspot' }, 'https://evil.test') as never)).status, 403)
  assert.equal((await POST(connect({}, null) as never)).status, 403)
  assert.equal((await POST(connect({}, 'https://example.test', { authorization: `Bearer mkp_${'a'.repeat(43)}` }) as never)).status, 403)
  assert.deepEqual(authorized, [])
})

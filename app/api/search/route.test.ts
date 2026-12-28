import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import type { SearchInput } from '@/lib/federated-search/input'

const workspace = '11111111-1111-4111-8111-111111111111'
const session = { user: { id: 'reader' }, session: { id: 'initial' } }
const getSession = mock.fn(async () => session)
mock.module('@/lib/api-auth', {
  namedExports: {
    getApiSession: getSession,
  },
})

class SearchAccessError extends Error {}
const readSearchPage = mock.fn(async (user: string, input: SearchInput) => {
  assert.equal(user, session.user.id)
  if (input.q === 'rescope') getSession.mock.mockImplementationOnce(async () => ({ ...session, tokenWorkspaceId: workspace }))
  if (input.q === 'changed') getSession.mock.mockImplementationOnce(async () => ({ ...session, session: { id: 'replacement' } }))
  return { revalidate() {
    if (input.q === 'revoked') throw new SearchAccessError()
    return { source: input.source, items: [], nextCursor: null }
  } }
})
mock.module('@/lib/federated-search/store', { namedExports: { readSearchPage, SearchAccessError } })

const { GET } = await import('./route')
const search = (query: string) => GET(new Request('https://app.example.test/mikka/api/search?' + query))

test('invalid selectors and foreign workspaces are rejected before reading any page', async () => {
  const before = readSearchPage.mock.callCount()
  for (const query of ['source=history&q=x', 'source=tasks', 'source=history&workspaceId=' + workspace]) {
    assert.equal((await search(query)).status, 400)
  }
  assert.equal((await search('source=agents')).status, 422)
  getSession.mock.mockImplementationOnce(async () => ({ ...session, tokenWorkspaceId: workspace }))
  assert.equal((await search('source=groups&workspaceId=22222222-2222-4222-8222-222222222222')).status, 403)
  assert.equal(readSearchPage.mock.callCount(), before)
})

test('each source returns only a private, revalidated page', async () => {
  for (const source of ['history', 'groups', 'tasks']) {
    const response = await search('source=' + source + (source === 'history' ? '' : '&workspaceId=' + workspace))
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'private, no-store')
    assert.match(response.headers.get('vary') ?? '', /Cookie, Authorization/i)
    assert.deepEqual(await response.json(), { source, items: [], nextCursor: null })
  }
})

test('lost access and session replacement withhold results without retry', async () => {
  const before = readSearchPage.mock.callCount()
  assert.equal((await search('source=groups&workspaceId=' + workspace + '&q=revoked')).status, 403)
  assert.equal((await search('source=history&q=changed')).status, 401)
  assert.equal((await search('source=history&q=rescope')).status, 401)
  assert.equal(readSearchPage.mock.callCount(), before + 3)
})

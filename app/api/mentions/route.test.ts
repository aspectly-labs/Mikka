import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { getTableColumns } from 'drizzle-orm'
import { bots } from '@/lib/db/schema'

import { WorkspaceError } from '@/lib/workspace-error'

const OWNED_WS = '11111111-1111-4111-8111-111111111111'
const FOREIGN_WS = '22222222-2222-4222-8222-222222222222'

let signedIn = true
let tokenWorkspaceId: string | undefined
const UNAVAILABLE_WS = '33333333-3333-4333-8333-333333333333'
const allowedWorkspaces = new Set([OWNED_WS])
const queries: { sql: string; params: unknown[] }[] = []

mock.module('@/lib/api-auth', {
  namedExports: {
    getApiSession: async () => (signedIn ? { user: { id: 'user-1', email: 'u@example.test', name: 'User' }, tokenWorkspaceId } : null),
  },
})

mock.module('@/lib/workspace-access', {
  namedExports: {
    WorkspaceError,
    loadWorkspaceContext: async (requestedId?: string) => {
      if (requestedId === UNAVAILABLE_WS) throw new Error('private database details')
      if (!requestedId || !allowedWorkspaces.has(requestedId)) {
        throw new WorkspaceError('workspaceAccessDenied')
      }
      return { workspace: { id: requestedId } }
    },
  },
})

mock.module('@/lib/db', {
  namedExports: {
    pool: {
      query: async (sql: string, params: unknown[]) => {
        queries.push({ sql, params })
        return { rows: [{ id: 'bot-1', name: 'Coordinator', publicRole: 'coordinator' }] }
      },
    },
  },
})

mock.module('@/lib/acting-user', { namedExports: { actAs: async (_user: unknown, fn: () => Promise<unknown>) => fn() } })
mock.module('@/lib/issue-search', { namedExports: { SearchInputError: class extends Error { readonly code = 'searchInvalidParam' } } })
mock.module('@/lib/federated-search/input', { namedExports: { parseInput: (params: URLSearchParams) => params, UnsupportedSourceError: class extends Error {} } })
mock.module('@/lib/federated-search/store', { namedExports: { readSearchPage: async () => ({ revalidate: async () => ({ items: [] }) }), SearchAccessError: class extends Error {} } })

const { GET } = await import('./route')

const send = (workspaceId: string, type = 'bot', q = '') =>
  GET(new Request(`https://app.aspectlylabs.com/mikka/api/mentions?workspaceId=${encodeURIComponent(workspaceId)}&type=${encodeURIComponent(type)}&q=${encodeURIComponent(q)}`))

test('mentions rejects unauthenticated requests with 401 before querying workspaces or DB', async () => {
  signedIn = false
  queries.length = 0
  const response = await send(OWNED_WS, 'bot')
  assert.equal(response.status, 401)
  assert.deepEqual(await response.json(), { error: 'authRequired' })
  assert.equal(queries.length, 0)
  signedIn = true
})

test('mentions denies non-member workspace bot and thread lookups with 403 and zero DB queries', async () => {
  queries.length = 0
  for (const query of ['', 'workspaceId=', 'workspaceId=no', 'workspaceId=' + OWNED_WS + '&workspaceId=' + FOREIGN_WS]) {
    const response = await GET(new Request('https://app.example.test/api/mentions?type=bot&' + query, { headers: { 'x-mikka-workspace-id': OWNED_WS } }))
    assert.equal(response.status, 403)
  }
  for (const type of ['bot', 'thread', 'pr', 'file']) {
    const response = await send(FOREIGN_WS, type)
    assert.equal(response.status, 403, `type=${type} must reject foreign workspace`)
    assert.deepEqual(await response.json(), { error: 'searchAccessDenied' })
  }
  assert.equal(queries.length, 0, 'pool.query must never run for a workspace the user does not belong to')
})

test('mentions keeps membership storage failures private and does not query results', async () => {
  queries.length = 0
  const response = await send(UNAVAILABLE_WS)
  assert.equal(response.status, 500)
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  assert.equal(response.headers.get('vary'), 'Cookie, Authorization')
  assert.deepEqual(await response.json(), { error: 'searchFailed' })
  assert.equal(queries.length, 0)
})

test('mentions allows active workspace member bot search and returns scoped rows', async () => {
  queries.length = 0
  const response = await send(OWNED_WS, 'bot', 'Coord')
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  assert.deepEqual(await response.json(), {
    type: 'bot',
    items: [{ type: 'bot', id: 'bot-1', title: 'Coordinator', detail: 'coordinator' }],
  })
  assert.equal(queries.length, 1)
  assert.equal(queries[0]!.params[0], OWNED_WS)
  const botColumns = new Set(Object.values(getTableColumns(bots)).map(column => column.name))
  for (const col of ['id', 'name', 'publicRole', 'workspaceId', 'archivedAt', 'alias']) {
    assert.ok(botColumns.has(col), `expected bots.${col} column in schema`)
  }
  assert.equal(botColumns.has('slackAlias'), false, 'bots schema does not define slackAlias')
  assert.doesNotMatch(queries[0]!.sql, /slackAlias/i, 'bots table has no slackAlias column; must query alias')
  assert.match(queries[0]!.sql, /\balias ILIKE \$3\b/, 'bot mention search must filter against bots.alias')
  assert.match(queries[0]!.sql, /"archivedAt" IS NULL/, 'bot mention search must exclude archived bots')

  queries.length = 0
  tokenWorkspaceId = FOREIGN_WS
  const patDenied = await send(OWNED_WS, 'bot')
  assert.equal(patDenied.status, 403)
  assert.deepEqual(await patDenied.json(), { error: 'searchAccessDenied' })
  assert.equal(queries.length, 0)
  tokenWorkspaceId = undefined
})

test('mentions type=repo_file enforces auth, workspace scoping, and Stripe VALIDATION_ERROR on malformed params', async () => {
  signedIn = false
  const unauth = await send(OWNED_WS, 'repo_file')
  assert.equal(unauth.status, 401)
  assert.deepEqual(await unauth.json(), { error: 'authRequired' })
  signedIn = true

  const foreign = await send(FOREIGN_WS, 'repo_file')
  assert.equal(foreign.status, 403)
  assert.deepEqual(await foreign.json(), { error: 'searchAccessDenied' })

  const invalidCases: Array<[string, string]> = [
    ['repositoryKeys=not-a-repo', 'repositoryKeys'],
    ['repositoryKeys=,,,', 'repositoryKeys'],
    ['repositoryKey=bad/key', 'repositoryKey'],
    ['threadId=not-a-uuid', 'threadId'],
    ['environmentId=not-a-uuid', 'environmentId'],
    ['limit=0', 'limit'],
    ['limit=abc', 'limit'],
    ['repositoryKeys=v2/github.com/acme/a&repositoryKey=v2/github.com/acme/b', 'repositoryKey'],
  ]
  for (const [query, expectedParam] of invalidCases) {
    const response = await GET(new Request(`https://app.aspectlylabs.com/mikka/api/mentions?workspaceId=${OWNED_WS}&type=repo_file&${query}`))
    assert.equal(response.status, 400, `expected 400 for ${query}`)
    assert.ok(response.headers.get('x-request-id')?.startsWith('req_'))
    assert.ok(response.headers.get('x-mikka-api-version'))
    const body = await response.json() as { error: { code: string; param?: string } }
    assert.equal(body.error.code, 'VALIDATION_ERROR')
    assert.equal(body.error.param, expectedParam)
  }

  const emptyScope = await send(OWNED_WS, 'repo_file', 'readme')
  assert.equal(emptyScope.status, 200)
  assert.deepEqual(await emptyScope.json(), { type: 'repo_file', items: [] })
})

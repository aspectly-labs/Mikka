import assert from 'node:assert/strict'
import { before, beforeEach, mock, test } from 'node:test'
import { ActionFailureError } from '@/lib/action-error'
import { enterprisePrincipal } from '@/lib/enterprise/principal'
import { tokenWorkspace } from '@/lib/tokens/principal'

const WORKSPACE_ID = '11111111-1111-4111-8111-111111111111'
const ARTIFACT_ID = '33333333-3333-4333-8333-333333333333'
const OWNER_ID = 'user-owner'

const state = {
  user: {
    id: OWNER_ID,
    name: 'Alex',
    email: 'alex@example.test',
    image: null,
    [enterprisePrincipal]: { kind: 'session' as const, sessionId: 'sess-1' },
  } as Record<PropertyKey, unknown> | null,
  outsideToken: false,
  saveOutcome: {
    artifactId: ARTIFACT_ID,
    version: 2,
    title: 'Updated Title',
    kind: 'markdown' as const,
    authorName: 'Alex',
    authorHarness: null as const,
    createdAt: '2026-12-02T12:00:00.000Z',
  } as unknown,
  saveThrows: null as Error | null,
  saveCalls: [] as Array<{ editor: unknown; artifactId: string; input: unknown }>,
}

mock.module('@/lib/api-auth', {
  namedExports: {
    getApiSession: async () => (state.user ? { user: state.user, session: { id: 'sess-1' } } : null),
    auth: { api: { getSession: async () => (state.user ? { user: state.user, session: { id: 'sess-1' } } : null) } },
  },
})

mock.module('@/lib/mobile-api', {
  namedExports: {
    mobileUser: async () => state.user,
    writeAllowed: () => true,
    unauthorized: () => Response.json({ error: 'authRequired' }, { status: 401 }),
    forbiddenOrigin: () => Response.json({ error: 'originNotAllowed' }, { status: 403 }),
  },
})

mock.module('@/lib/tokens/scope', {
  namedExports: {
    artifactOutsideToken: async () => state.outsideToken,
  },
})

mock.module('@/lib/workspace-access', {
  namedExports: {
    loadWorkspaceContext: async () => ({
      workspace: { id: WORKSPACE_ID, name: 'Personal', kind: 'personal' as const },
      choices: [{ id: WORKSPACE_ID, name: 'Personal', kind: 'personal' as const }],
      currentUserId: OWNER_ID,
      role: 'admin' as const,
      currentUser: { name: 'Alex', email: 'alex@example.test', image: null },
    }),
  },
})

mock.module('@/lib/artifacts/store', {
  namedExports: {
    saveArtifactVersion: async (editor: unknown, artifactId: string, input: unknown) => {
      state.saveCalls.push({ editor, artifactId, input })
      if (state.saveThrows) throw state.saveThrows
      return state.saveOutcome
    },
  },
})

let POST: typeof import('./route')['POST']

before(async () => {
  ;({ POST } = await import('./route'))
})

beforeEach(() => {
  state.user = {
    id: OWNER_ID,
    name: 'Alex',
    email: 'alex@example.test',
    image: null,
    [enterprisePrincipal]: { kind: 'session' as const, sessionId: 'sess-1' },
  }
  state.outsideToken = false
  state.saveThrows = null
  state.saveCalls = []
  state.saveOutcome = {
    artifactId: ARTIFACT_ID,
    version: 2,
    title: 'Updated Title',
    kind: 'markdown',
    authorName: 'Alex',
    authorHarness: null,
    createdAt: '2026-12-02T12:00:00.000Z',
  }
})

const send = (artifactId: string, body: unknown, headers: Record<string, string> = {}) =>
  POST(
    new Request(`http://localhost/api/artifacts/${artifactId}/versions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
    { params: Promise.resolve({ artifactId }) },
  )

test('POST /api/artifacts/[artifactId]/versions saves a version and passes verified editor scope', async () => {
  const response = await send(ARTIFACT_ID, { title: 'Updated Title', content: '# Updated', expectedVersion: 1 })
  assert.equal(response.status, 201)
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  assert.deepEqual(await response.json(), state.saveOutcome)
  assert.equal(state.saveCalls.length, 1)
  const call = state.saveCalls[0]
  assert.equal(call.artifactId, ARTIFACT_ID)
  assert.deepEqual(call.input, { title: 'Updated Title', content: '# Updated', expectedVersion: 1 })
  const editor = call.editor as Record<PropertyKey, unknown>
  assert.equal(editor.id, OWNER_ID)
  assert.equal(editor.authorName, 'Alex')
  assert.equal(editor[tokenWorkspace], WORKSPACE_ID)
})

test('POST /api/artifacts/[artifactId]/versions fails closed on auth, token scope, bad id, and bad payloads', async () => {
  state.user = null
  assert.equal((await send(ARTIFACT_ID, { content: '# Hi' })).status, 401)
  assert.equal(state.saveCalls.length, 0)

  state.user = { id: OWNER_ID, name: 'Alex', email: 'alex@example.test', image: null }
  assert.equal((await send('not-a-uuid', { content: '# Hi' })).status, 404)

  state.outsideToken = true
  assert.equal((await send(ARTIFACT_ID, { content: '# Hi' })).status, 404)
  state.outsideToken = false

  assert.equal((await send(ARTIFACT_ID, { content: '# Hi' }, { 'content-type': 'text/plain' })).status, 415)
  assert.equal((await send(ARTIFACT_ID, '{broken')).status, 400)
  assert.equal((await send(ARTIFACT_ID, { content: '# Hi', userId: 'attacker' })).status, 400)
  assert.equal((await send(ARTIFACT_ID, { content: 'a'.repeat(1_200_000) })).status, 413)
  assert.equal(state.saveCalls.length, 0)
})

test('POST /api/artifacts/[artifactId]/versions maps store errors to exact HTTP status codes', async () => {
  state.saveOutcome = { error: 'version_conflict', message: 'Conflict', currentVersion: 3 }
  const conflict = await send(ARTIFACT_ID, { content: '# Stale', expectedVersion: 1 })
  assert.equal(conflict.status, 409)
  assert.deepEqual(await conflict.json(), {
    error: 'artifactVersionConflict',
    code: 'version_conflict',
    currentVersion: 3,
    params: { currentVersion: 3 },
  })

  state.saveOutcome = { error: 'not_editable', message: 'Not editable' }
  assert.equal((await send(ARTIFACT_ID, { content: '# Nope' })).status, 422)

  state.saveOutcome = { error: 'not_found', message: 'Missing' }
  assert.equal((await send(ARTIFACT_ID, { content: '# Nope' })).status, 404)

  state.saveOutcome = { error: 'too_large', message: 'Large' }
  assert.equal((await send(ARTIFACT_ID, { content: '# Nope' })).status, 413)

  state.saveOutcome = { error: 'empty', message: 'Empty' }
  assert.equal((await send(ARTIFACT_ID, { content: '# Nope' })).status, 400)

  state.saveThrows = new ActionFailureError('workspaceAccessDenied')
  assert.equal((await send(ARTIFACT_ID, { content: '# Denied' })).status, 403)
})

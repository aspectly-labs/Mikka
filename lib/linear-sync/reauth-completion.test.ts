import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mock, test } from 'node:test'
import { linearConnections, linearOAuthStates } from '@/lib/db/schema'

type StoredState = { stateHash: string; userId: string; verifier: string; expiresAt: Date }
type StoredConnection = {
  userId: string
  linearUserId: string
  organizationId: string
  organizationName: string
  accessToken: string
  refreshToken: string
  expiresAt: Date
  revokedAt: Date | null
  createdAt: Date
  updatedAt: Date
}

const oauthStates = new Map<string, StoredState>()
const connections = new Map<string, StoredConnection>()
const liveBroadcasts: { kind: string; userId: string; attemptId?: string }[] = []
let currentSessionUser: string | null = 'alice'
let dbReads = 0

function makeDb() {
  const api = {
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({
          for: () => ({
            limit: async () => {
              dbReads++
              if (table === linearOAuthStates) return [...oauthStates.values()].slice(0, 1)
              return []
            },
          }),
          limit: async () => {
            dbReads++
            if (table === linearConnections) {
              const row = currentSessionUser ? connections.get(currentSessionUser) : undefined
              return row ? [row] : []
            }
            if (table === linearOAuthStates) {
              const now = Date.now()
              const active = [...oauthStates.values()].filter(row => row.userId === currentSessionUser && row.expiresAt.getTime() > now)
              return active.slice(0, 1)
            }
            return []
          },
        }),
      }),
    }),
    delete: (table: unknown) => ({
      where: async () => {
        if (table === linearOAuthStates) {
          for (const [key, row] of oauthStates) {
            if (row.userId === currentSessionUser && row.expiresAt.getTime() <= Date.now()) oauthStates.delete(key)
          }
        }
        if (table === linearConnections && currentSessionUser) connections.delete(currentSessionUser)
      },
    }),
    insert: (table: unknown) => ({
      values: (row: Record<string, unknown>) => {
        if (table === linearOAuthStates) {
          const stateRow = row as StoredState
          oauthStates.set(stateRow.stateHash, stateRow)
          return Promise.resolve()
        }
        return {
          onConflictDoUpdate: async ({ set }: { set: Partial<StoredConnection> }) => {
            const input = row as StoredConnection
            const existing = connections.get(input.userId)
            connections.set(input.userId, {
              ...input,
              createdAt: existing?.createdAt ?? new Date('2026-12-01T00:00:00.000Z'),
              revokedAt: set.revokedAt ?? null,
              updatedAt: set.updatedAt ?? new Date(),
            })
          },
        }
      },
    }),
    update: () => ({ set: () => ({ where: async () => {} }) }),
    transaction: async <T>(fn: (tx: typeof api) => Promise<T>) => {
      const tx = {
        ...api,
        delete: (table: unknown) => ({
          where: async () => {
            if (table === linearOAuthStates) oauthStates.clear()
            if (table === linearConnections && currentSessionUser) connections.delete(currentSessionUser)
          },
        }),
      }
      return fn(tx)
    },
  }
  return api
}

mock.module('@/lib/auth', { namedExports: { authBaseURL: 'https://mikka.test' } })
mock.module('@/lib/api-auth', {
  namedExports: {
    getApiSession: async () => (currentSessionUser ? { user: { id: currentSessionUser }, session: { id: 'sess-1' } } : null),
  },
})
mock.module('@/lib/db', { namedExports: { db: makeDb(), pool: {} } })
mock.module('@/lib/live/lists', {
  namedExports: {
    ownerWorkspaceSettingsChanged: async (_tx: unknown, userId: string) => { liveBroadcasts.push({ kind: 'workspace_settings', userId }) },
    ownerIntegrationSettingsChanged: async (_tx: unknown, userId: string) => { liveBroadcasts.push({ kind: 'integration_settings', userId }) },
    ownerLinearAuthChanged: async (_tx: unknown, userId: string, attemptId: string) => {
      liveBroadcasts.push({ kind: 'linear_auth', userId, attemptId })
    },
  },
})
mock.module('./tokens', {
  namedExports: {
    oauthCredentials: () => ({ clientId: 'linear-client-id', clientSecret: 'linear-client-secret' }),
    postToken: async () => ({ access_token: 'lin-access', refresh_token: 'lin-refresh', expires_in: 3600 }),
  },
})
mock.module('./client', {
  namedExports: {
    linearIdentity: async () => ({
      user: { id: 'lin-user-1' },
      organization: { id: 'lin-org-1', name: 'Aspectly' },
    }),
  },
})

test('Linear status returns disabled with zero DB reads when Linear OAuth env vars are unset', async () => {
  const prevId = process.env.LINEAR_CLIENT_ID
  const prevSecret = process.env.LINEAR_CLIENT_SECRET
  const prevKey = process.env.LINEAR_TOKEN_ENCRYPTION_KEY
  delete process.env.LINEAR_CLIENT_ID
  delete process.env.LINEAR_CLIENT_SECRET
  delete process.env.LINEAR_TOKEN_ENCRYPTION_KEY
  dbReads = 0
  try {
    const { GET } = await import('../../app/api/integrations/linear/status/route')
    const response = await GET(new Request('https://mikka.test/api/integrations/linear/status'))
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { enabled: false, state: 'disabled' })
    assert.equal(dbReads, 0)
  } finally {
    if (prevId !== undefined) process.env.LINEAR_CLIENT_ID = prevId
    if (prevSecret !== undefined) process.env.LINEAR_CLIENT_SECRET = prevSecret
    if (prevKey !== undefined) process.env.LINEAR_TOKEN_ENCRYPTION_KEY = prevKey
  }
})

test('re-authorizing an already-connected Linear integration correlates completion by authAttemptId and reauthorizedAt without premature clearing on unrelated updates', async () => {
  process.env.LINEAR_CLIENT_ID = 'linear-client-id'
  process.env.LINEAR_CLIENT_SECRET = 'linear-client-secret'
  process.env.LINEAR_TOKEN_ENCRYPTION_KEY = randomBytes(32).toString('hex')
  process.env.LINEAR_REDIRECT_URL = 'https://mikka.test/api/integrations/linear/callback'
  currentSessionUser = 'alice'
  oauthStates.clear()
  connections.clear()
  liveBroadcasts.length = 0

  // Seed an already-connected Linear account before reconnect begins.
  connections.set('alice', {
    userId: 'alice',
    linearUserId: 'lin-user-1',
    organizationId: 'lin-org-1',
    organizationName: 'Aspectly',
    accessToken: 'old-sealed',
    refreshToken: 'old-refresh',
    expiresAt: new Date(Date.now() + 3600_000),
    revokedAt: null,
    createdAt: new Date('2026-12-01T00:00:00.000Z'),
    updatedAt: new Date('2026-12-01T00:00:00.000Z'),
  })

  const { createLinearAuthorizationUrl, exchangeLinearCode, disconnectLinear } = await import('./oauth')
  const { GET } = await import('../../app/api/integrations/linear/status/route')

  // Step 1: Start re-auth while already connected.
  const attempt = await createLinearAuthorizationUrl('alice')
  assert.match(attempt.authAttemptId, /^[A-Za-z0-9_-]{32}$/)
  assert.notEqual(attempt.authAttemptId, attempt.state)

  // Step 2: Unrelated settings refresh triggers GET /status before OAuth callback finishes.
  const duringPending = await GET(
    new Request(`https://mikka.test/api/integrations/linear/status?attempt=${attempt.authAttemptId}`),
  )
  assert.equal(duringPending.status, 200)
  const pendingBody = await duringPending.json()
  assert.equal(pendingBody.enabled, true)
  assert.equal(pendingBody.state, 'connected')
  assert.equal(pendingBody.pendingReauth, true)
  assert.equal(pendingBody.authAttemptId, null)
  assert.equal(pendingBody.reauthorizedAt, null)
  assert.equal(pendingBody.attemptCompleted, false)

  // Malformed attempt parameter is rejected with 400 Stripe VALIDATION_ERROR.
  const badAttempt = await GET(new Request('https://mikka.test/api/integrations/linear/status?attempt=bad!'))
  assert.equal(badAttempt.status, 400)
  assert.ok(badAttempt.headers.get('X-Request-Id'))

  // Step 3: OAuth callback exchanges the code -> broadcasts live event & records completion receipt.
  const completed = await exchangeLinearCode(attempt.state, 'oauth-code-1', 'alice')
  assert.equal(completed.userId, 'alice')
  assert.equal(completed.authAttemptId, attempt.authAttemptId)
  assert.ok(Date.parse(completed.reauthorizedAt) > 0)
  assert.deepEqual(
    liveBroadcasts.filter(e => e.kind === 'linear_auth'),
    [{ kind: 'linear_auth', userId: 'alice', attemptId: attempt.authAttemptId }],
  )

  // Step 4: Status read with matching attempt nonce confirms THIS re-auth completed.
  const afterComplete = await GET(
    new Request(`https://mikka.test/api/integrations/linear/status?attempt=${attempt.authAttemptId}`),
  )
  assert.equal(afterComplete.status, 200)
  const completedBody = await afterComplete.json()
  assert.equal(completedBody.state, 'connected')
  assert.equal(completedBody.pendingReauth, false)
  assert.equal(completedBody.authAttemptId, attempt.authAttemptId)
  assert.equal(completedBody.reauthorizedAt, completed.reauthorizedAt)
  assert.equal(completedBody.attemptCompleted, true)

  // A different/new attempt nonce still reports attemptCompleted: false.
  const otherAttempt = await createLinearAuthorizationUrl('alice')
  const secondPending = await GET(
    new Request(`https://mikka.test/api/integrations/linear/status?attempt=${otherAttempt.authAttemptId}`),
  )
  const secondBody = await secondPending.json()
  assert.equal(secondBody.pendingReauth, true)
  assert.equal(secondBody.authAttemptId, attempt.authAttemptId)
  assert.equal(secondBody.attemptCompleted, false)

  // Step 5: Disconnecting clears the completion receipt so stale nonces never match.
  await disconnectLinear('alice')
  const afterDisconnect = await GET(
    new Request(`https://mikka.test/api/integrations/linear/status?attempt=${attempt.authAttemptId}`),
  )
  const disconnectedBody = await afterDisconnect.json()
  assert.equal(disconnectedBody.state, 'disconnected')
  assert.equal(disconnectedBody.authAttemptId, null)
  assert.equal(disconnectedBody.reauthorizedAt, null)
  assert.equal(disconnectedBody.attemptCompleted, false)
})

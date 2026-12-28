import assert from 'node:assert/strict'
import { before, mock, test } from 'node:test'
import type { Pool, PoolClient } from 'pg'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = 'user-bounded-export'

let onBoundedQuery: (text: string, onUnconfirmed?: () => void) => void

let streamAccountExport: typeof import('./export').streamAccountExport

before(async () => {
  mock.module('@/lib/db', { namedExports: { db: {}, pool: {} } })
  mock.module('@/lib/db/schema', { namedExports: { accountDataExports: {} } })
  mock.module('@/lib/tenant-scope', {
    namedExports: {
      tenantScopeWorkspaceIds: async () => [TENANT_ID],
    },
  })
  mock.module('@/lib/artifacts/storage', {
    namedExports: {
      getArtifactObjectStream: async () => { throw new Error('Unexpected object storage read') },
    },
  })
  const read = async <T>(
    budget: { signal: AbortSignal },
    work: (client: PoolClient) => Promise<T>,
    onUnconfirmedCleanup?: () => void,
  ): Promise<T> => work({
    async query(text: string) {
      onBoundedQuery(text, onUnconfirmedCleanup)
      budget.signal.throwIfAborted()
      return { rows: [], rowCount: 0 }
    },
  } as unknown as PoolClient)
  mock.module('@/lib/workspace-read-budget', {
    namedExports: {
      readBoundedPostgres: (_pool: Pool, ...args: Parameters<typeof read>) => read(...args),
      readBoundedWorkspace: read,
    },
  })
  streamAccountExport = (await import('./export')).streamAccountExport
})

const scope = { userId: USER_ID, source: 'account-export', policy: 'live-workspace-enterprise' } as const

test('aborting during a bounded APP metadata read releases the download slot when cleanup is confirmed', async () => {
  const controller = new AbortController()
  let released = 0
  onBoundedQuery = text => {
    if (text.toLowerCase().includes('from agents')) controller.abort()
  }

  const stream = streamAccountExport(scope, new Date('2026-12-01T12:00:00.000Z'), {
    signal: controller.signal,
    assertCurrent: async () => {},
    transfer: {
      assertFresh() {},
      async renewIfDue() {},
      release() { released++ },
    },
  })

  await assert.rejects(new Response(stream).text(), { name: 'AbortError' })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(released, 1)
})

test('unconfirmed cleanup during an aborted tenant read keeps the download slot fenced until expiry', async () => {
  const controller = new AbortController()
  let released = 0
  onBoundedQuery = (text, onUnconfirmed) => {
    if (text.toLowerCase().includes('from issues i')) {
      onUnconfirmed?.()
      controller.abort()
    }
  }

  const stream = streamAccountExport(scope, new Date('2026-12-01T12:00:00.000Z'), {
    signal: controller.signal,
    assertCurrent: async () => {},
    transfer: {
      assertFresh() {},
      async renewIfDue() {},
      release() { released++ },
    },
  })

  await assert.rejects(new Response(stream).text(), { name: 'AbortError' })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(released, 0)
})

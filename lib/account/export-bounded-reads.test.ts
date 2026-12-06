import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { before, beforeEach, mock, test } from 'node:test'
import type { Pool, PoolClient } from 'pg'

type Row = Record<string, unknown>

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = 'user-bounded-export'
const THREAD_ID = '22222222-2222-4222-8222-222222222222'
const ARTIFACT_ID = '33333333-3333-4333-8333-333333333333'
const ARTIFACT_VERSION_ID = '44444444-4444-4444-8444-444444444444'
const FILE_BODY = Buffer.from('# bounded export artifact\n', 'utf8')
const FILE_SHA256 = createHash('sha256').update(FILE_BODY).digest('hex')

const boundedSql: string[] = []
const boundedIsolations: Array<string | undefined> = []
const workspaceSql: string[] = []
let epochReadCount = 0
let onBoundedQuery: ((text: string, signal: AbortSignal, onUnconfirmed?: () => void) => Promise<void> | void) | undefined

function fixtureRows(text: string): Row[] {
  const normalized = text.replace(/\s+/g, ' ').trim().toLowerCase()
  if (normalized.includes('transaction_timestamp')) return [{ startedAt: new Date('2026-12-01T00:00:00.000Z') }]
  if (normalized.includes('from resource_access_grants')) return [{ expiresAt: null }]
  if (normalized.includes('from resource_access_workspace_epochs')) {
    epochReadCount++
    return [{ workspaceId: TENANT_ID, epoch: epochReadCount >= 2 ? '2' : '1' }]
  }
  if (normalized.includes('from resource_access_events')) {
    return [{ action: 'update', detail: { previousVisibility: 'private', visibility: 'shared' } }]
  }
  if (normalized.includes('from "user"')) {
    return [{ id: USER_ID, name: 'Ada', email: 'ada@example.invalid', emailVerified: true, image: null, createdAt: '2026-12-01T00:00:00.000Z' }]
  }
  if (normalized.includes('from user_preferences')) return [{ pushDecide: true, updatedAt: '2026-12-01T00:00:00.000Z' }]
  if (normalized.includes('from user_time_zones')) return [{ timeZone: 'UTC', updatedAt: '2026-12-01T00:00:00.000Z' }]
  if (normalized.includes('from mikka_workspace_members')) {
    return [{ name: 'Personal', role: 'owner', status: 'active', joinedAt: '2026-12-01T00:00:00.000Z', workspaceId: TENANT_ID }]
  }
  if (normalized.includes('from agent_runs r')) {
    if (normalized.includes('run_captures') || normalized.includes('run_checkpoints')) return []
    return [{ id: THREAD_ID, workspaceId: TENANT_ID, botId: null, issueId: null, kind: 'chat', status: 'completed', prompt: 'hi', lastReply: 'hello', createdAt: '2026-12-01T00:00:00.000Z', finishedAt: '2026-12-01T00:01:00.000Z' }]
  }
  if (normalized.includes('select mikka_resource_acl_allowed')) return [{ allowed: true }]
  if (normalized.includes('from run_messages m')) {
    return [{ text: 'hello world', createdAt: '2026-12-01T00:00:01.000Z', id: '55555555-5555-4555-8555-555555555555' }]
  }
  if (normalized.includes('from artifact_versions v join artifacts a')) {
    if (normalized.includes('where v.id=$1')) {
      return [{ id: ARTIFACT_VERSION_ID, storageKey: null, inlineContent: FILE_BODY.toString('utf8') }]
    }
    return [{
      id: ARTIFACT_VERSION_ID, artifactId: ARTIFACT_ID, kind: 'markdown', title: 'Notes',
      version: 1, size: FILE_BODY.length, sha256: FILE_SHA256, tenant: TENANT_ID,
    }]
  }
  return []
}

function createFakeDatabase(): Pool {
  return {
    async connect() {
      throw new Error('Unbounded database.connect() must not be called during streamAccountExport')
    },
    async query(text: string) {
      throw new Error(`Unbounded database.query() must not be called during streamAccountExport: ${text}`)
    },
  } as unknown as Pool
}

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
  mock.module('@/lib/workspace-read-budget', {
    namedExports: {
      readBoundedPostgres: async <T>(
        _pool: Pick<Pool, 'connect'>,
        budget: { deadline: number; signal: AbortSignal },
        read: (client: PoolClient) => Promise<T>,
        onUnconfirmedCleanup?: () => void,
        options?: { isolation?: 'repeatable read' },
      ): Promise<T> => {
        boundedIsolations.push(options?.isolation)
        const client = {
          async query(text: string) {
            boundedSql.push(text)
            await onBoundedQuery?.(text, budget.signal, onUnconfirmedCleanup)
            budget.signal.throwIfAborted()
            const rows = fixtureRows(text)
            return { rows, rowCount: rows.length }
          },
        } as unknown as PoolClient
        return read(client)
      },
      readBoundedWorkspace: async <T>(
        budget: { deadline: number; signal: AbortSignal },
        read: (client: PoolClient) => Promise<T>,
        onUnconfirmedCleanup?: () => void,
      ): Promise<T> => {
        const client = {
          async query(text: string) {
            workspaceSql.push(text)
            await onBoundedQuery?.(text, budget.signal, onUnconfirmedCleanup)
            budget.signal.throwIfAborted()
            const rows = fixtureRows(text)
            return { rows, rowCount: rows.length }
          },
        } as unknown as PoolClient
        return read(client)
      },
    },
  })
  streamAccountExport = (await import('./export')).streamAccountExport
})

beforeEach(() => {
  boundedSql.length = 0
  boundedIsolations.length = 0
  workspaceSql.length = 0
  epochReadCount = 0
  onBoundedQuery = undefined
})

const scope = { userId: USER_ID, purpose: 'account-export' } as unknown as Parameters<typeof streamAccountExport>[0]

test('streamAccountExport routes startup snapshot, APP metadata, tenant, checkpoint, and file-state reads through readBoundedPostgres', async () => {
  let released = 0
  const stream = streamAccountExport(scope, new Date('2026-12-01T12:00:00.000Z'), {
    database: createFakeDatabase(),
    signal: new AbortController().signal,
    assertCurrent: async () => {},
    transfer: {
      assertFresh() {},
      async renewIfDue() {},
      release() { released++ },
    },
  })

  const payload = JSON.parse(await new Response(stream).text()) as {
    format: string
    version: number
    profile: { id: string }
    threads: Array<{ id: string; messages: Array<{ text: string }> }>
    files: Array<{ id: string; content: string }>
    fileManifest: { complete: boolean; exported: number }
  }

  assert.equal(payload.format, 'mikka-account-export')
  assert.equal(payload.version, 1)
  assert.equal(payload.profile.id, USER_ID)
  assert.equal(payload.threads.length, 1)
  assert.deepEqual(payload.threads[0]!.messages.map(m => m.text), ['hello world'])
  assert.equal(payload.files.length, 1)
  assert.equal(payload.files[0]!.content, FILE_BODY.toString('base64'))
  assert.equal(payload.fileManifest.complete, true)
  assert.equal(payload.fileManifest.exported, 1)
  assert.equal(released, 1)
  assert.equal(workspaceSql.length, 1)
  assert.equal(boundedIsolations[0], 'repeatable read')

  const allBounded = boundedSql.join('\n').toLowerCase()
  for (const table of [
    'transaction_timestamp',
    'from resource_access_grants',
    'from resource_access_workspace_epochs',
    'from resource_access_events',
    'from "user"',
    'from account',
    'from user_preferences',
    'from user_time_zones',
    'from bots b',
    'from agents',
    'from agent_runs r',
    'from run_messages m',
    'from coordinator_messages',
    'from issues i',
    'from user_facts',
    'from artifacts a',
    'from credentials',
    'from composio_accounts',
    'from linear_connections',
    'from telegram_links',
    'from github_repository_installations',
    'from devices',
    'from byos_connections',
    'from artifact_versions v',
    'from run_captures c',
    'from run_checkpoints c',
    'from chat_attachments f',
  ]) {
    assert.ok(allBounded.includes(table), `expected ${table} query to run through readBoundedPostgres`)
  }
})

test('aborting during a bounded APP metadata read releases the download slot when cleanup is confirmed', async () => {
  const controller = new AbortController()
  let released = 0
  onBoundedQuery = text => {
    if (text.toLowerCase().includes('from agents')) controller.abort()
  }

  const stream = streamAccountExport(scope, new Date('2026-12-01T12:00:00.000Z'), {
    database: createFakeDatabase(),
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
  onBoundedQuery = (text, _signal, onUnconfirmed) => {
    if (text.toLowerCase().includes('from issues i')) {
      onUnconfirmed?.()
      controller.abort()
    }
  }

  const stream = streamAccountExport(scope, new Date('2026-12-01T12:00:00.000Z'), {
    database: createFakeDatabase(),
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

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { before, beforeEach, mock, test } from 'node:test'
import { drizzle } from 'drizzle-orm/node-postgres'
import { planMigration } from '../scripts/migration-steps.mjs'
import type { DecisionAnswer } from './coordinator/decision'

const OWNER = 'perf-owner'
const WORKSPACE = '11111111-1111-4111-8111-111111111111'
const ROOT_RUN = '22222222-2222-4222-8222-222222222222'
const UNREADABLE_RUN = '22222222-2222-4222-8222-222222222299'
const TASK_1 = '66666666-6666-4666-8666-666666666666'
const TASK_2 = '77777777-7777-4777-8777-777777777777'
const CHAT_1 = '88888888-8888-4888-8888-888888888888'
const MATTER_1 = '99999999-9999-4999-8999-999999999999'
const MATTER_2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const MATTER_3 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

interface LoggedSql {
  via: 'pool' | 'tx'
  sql: string
  params: unknown[]
}

let sqlLog: LoggedSql[] = []
let citationCalls: Array<{ userId: string; citations: string[] }> = []
let conversationQueryCalls: Array<{ chatIds: string[]; userId: string; workspaceId: string }> = []

function compact(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

const mockClientPool = {
  async query(sqlText: string, params: unknown[] = []) {
    const q = compact(sqlText)
    sqlLog.push({ via: 'pool', sql: q, params })
    if (q.includes('SELECT c.id, c.title FROM conversations c')) {
      conversationQueryCalls.push({
        chatIds: params[0] as string[],
        userId: String(params[1]),
        workspaceId: String(params[2]),
      })
      return { rows: [{ id: CHAT_1, title: 'Release Group' }] }
    }
    if (q.includes('SELECT m.id, r."userId", r."workspaceId" FROM run_messages m')) {
      const ids = params[0] as string[]
      return { rows: ids.map(id => ({ id, userId: OWNER, workspaceId: WORKSPACE })) }
    }
    return { rows: [] }
  },
}

let dbQueryHandler: ((sqlText: string, params: unknown[], rowMode?: string) => unknown[]) | null = null

const capturedDb = drizzle({
  client: {
    async query(queryConfig: string | { text: string; values?: unknown[]; rowMode?: string }, values?: unknown[]) {
      const text = typeof queryConfig === 'string' ? queryConfig : queryConfig.text
      const params = (typeof queryConfig === 'string' ? values : (queryConfig.values ?? values)) ?? []
      const rowMode = typeof queryConfig === 'string' ? undefined : queryConfig.rowMode
      const q = compact(text)
      sqlLog.push({ via: 'tx', sql: q, params })
      const rows = dbQueryHandler ? dbQueryHandler(q, params, rowMode) : []
      return { rows, rowCount: rows.length, command: 'SELECT', fields: [] }
    },
    async connect() {
      return {
        async query(queryConfig: string | { text: string; values?: unknown[]; rowMode?: string }, values?: unknown[]) {
          const text = typeof queryConfig === 'string' ? queryConfig : queryConfig.text
          const params = (typeof queryConfig === 'string' ? values : (queryConfig.values ?? values)) ?? []
          const rowMode = typeof queryConfig === 'string' ? undefined : queryConfig.rowMode
          const q = compact(text)
          sqlLog.push({ via: 'tx', sql: q, params })
          const rows = dbQueryHandler ? dbQueryHandler(q, params, rowMode) : []
          return { rows, rowCount: rows.length, command: 'SELECT', fields: [] }
        },
        release() {},
      }
    },
  } as never,
})

let messageRefs: typeof import('./message-references')
let queryVersionMod: typeof import('./db/query-version')
let agentRunsMod: typeof import('./agent-runs-messages')
let attentionStore: typeof import('./attention/store')

before(async () => {
  mock.module('./db/index.ts', {
    namedExports: {
      pool: mockClientPool,
      db: capturedDb,
      withDatabaseClient: async (_c: unknown, fn: () => unknown) => fn(),
      withDatabaseTransaction: async (_t: unknown, fn: () => unknown) => fn(),
    },
  })
  mock.module('./coordinator/store.ts', {
    namedExports: {
      citationSources: async (reader: { id: string }, citations: string[]) => {
        citationCalls.push({ userId: reader.id, citations })
        const out: Record<string, { kind: 'issue'; title: string; identifier: string; status: string } | { kind: 'run'; title: string; status: string }> = {
          [TASK_1]: { kind: 'issue', title: 'Fix perf', identifier: 'MIK-1', status: 'in_progress' },
          [TASK_2]: { kind: 'issue', title: 'Add index', identifier: 'MIK-2', status: 'todo' },
        }
        // Faithfully enforce visibleRuns' 100-row ceiling per citationSources call.
        let runCount = 0
        for (const token of citations) {
          const match = /^\[\[run:([0-9a-f-]+)\]\]$/i.exec(token)
          if (!match) continue
          const id = match[1]!
          if (id === UNREADABLE_RUN) continue
          if (runCount >= 100) break
          runCount++
          out[id] = { kind: 'run', title: `Thread ${id.slice(-4)}`, status: 'succeeded' }
        }
        return out
      },
    },
  })

  messageRefs = await import('./message-references')
  queryVersionMod = await import('./db/query-version')
  agentRunsMod = await import('./agent-runs-messages')
  attentionStore = await import('./attention/store')
})

beforeEach(() => {
  sqlLog = []
  citationCalls = []
  conversationQueryCalls = []
  dbQueryHandler = null
})

test('P1 N+1: resolveMessageReferencesBatch batches multiple messages into O(1) DB/citation queries', async () => {
  const texts = [
    `Check [[issue:${TASK_1}]] and [[chat:${CHAT_1}]]`,
    `Also [[issue:${TASK_2}]] and duplicate [[issue:${TASK_1}]]`,
    `And [[chat:${CHAT_1}]] plus https://github.com/aspectly-labs/Mikka/pull/3260`,
    'Plain text without references',
  ]
  const batch = await messageRefs.resolveMessageReferencesBatch({ userId: OWNER, workspaceId: WORKSPACE }, texts)
  assert.equal(batch.length, 4)
  assert.equal(conversationQueryCalls.length, 1, 'all chat refs must resolve in 1 SQL query')
  assert.deepEqual(conversationQueryCalls[0]!.chatIds, [CHAT_1])
  assert.equal(citationCalls.length, 1, 'all task/thread refs must resolve in 1 citationSources call')
  assert.deepEqual(citationCalls[0]!.citations.sort(), [`[[issue:${TASK_1}]]`, `[[issue:${TASK_2}]]`].sort())
  assert.equal(batch[0]![0]!.title, 'Fix perf')
  assert.equal(batch[0]![1]!.title, 'Release Group')
  assert.equal(batch[1]![0]!.identifier, 'MIK-2')
  assert.equal(batch[2]![1]!.type, 'pr')
  assert.deepEqual(batch[3], [])

  // Large batch (>100 distinct threads) chunks within visibleRuns' 100-row ceiling
  // so every readable thread resolves and genuinely unreadable threads stay unavailable.
  citationCalls = []
  const runIdAt = (index: number) => `33333333-3333-4333-8333-${String(index + 1).padStart(12, '0')}`
  const readableIds = Array.from({ length: 105 }, (_, i) => runIdAt(i))
  const chunkedTexts = [
    ...Array.from({ length: 35 }, (_, i) => `[[run:${readableIds[i * 3]}]] [[run:${readableIds[i * 3 + 1]}]] [[run:${readableIds[i * 3 + 2]}]]`),
    `[[run:${UNREADABLE_RUN}]]`,
  ]
  const largeBatch = await messageRefs.resolveMessageReferencesBatch({ userId: OWNER, workspaceId: WORKSPACE }, chunkedTexts)
  assert.equal(citationCalls.length, 2, '106 distinct refs must chunk into 2 citationSources calls (<=100 each)')
  assert.ok(citationCalls.every(call => call.citations.length <= messageRefs.CITATION_BATCH_CHUNK))
  const resolvedReadable = largeBatch.slice(0, 35).flat()
  assert.equal(resolvedReadable.length, 105)
  assert.ok(resolvedReadable.every(ref => !ref.unavailable && ref.title?.startsWith('Thread ')))
  assert.equal(largeBatch[35]![0]!.unavailable, true)
})

test('P1 CTE dedup: queryVersionFromRowSignatures matches Postgres empty and sorted MD5 aggregation', () => {
  // Postgres md5('') for 0 rows
  assert.equal(queryVersionMod.queryVersionFromRowSignatures([]), 'd41d8cd98f00b204e9800998ecf8427e')
  const a = createHash('md5').update('row-a').digest('hex')
  const b = createHash('md5').update('row-b').digest('hex')
  const c = createHash('md5').update('row-c').digest('hex')
  const expected = createHash('md5').update([a, b, c].sort().join(',')).digest('hex')
  assert.equal(queryVersionMod.queryVersionFromRowSignatures([c, a, b]), expected)
  assert.equal(queryVersionMod.queryVersionFromRowSignatures([b, c, a]), expected)
})

test('P1 N+1: releaseAttention batches stale handoff decisions and their logs', async () => {
  const now = new Date('2026-11-24T12:00:00.000Z')
  const ids = [MATTER_1, MATTER_2, MATTER_3]
  dbQueryHandler = (q, params, rowMode) => {
    const asRows = (objs: Record<string, unknown>[], cols: string[]) =>
      rowMode === 'array' ? objs.map(obj => cols.map(c => obj[c])) : objs
    if (q.includes('from "attention_settings"')) return asRows([{ enabled: true }], ['enabled'])
    if (q.includes('from "attention_matters"') && q.includes('"handedAt"')) {
      assert.ok(params.includes(OWNER))
      assert.match(q, /"deliveredAt" is not null/)
      const stale = ids.map(id => ({
        id, userId: OWNER, title: id, level: 'high', state: 'handed', reason: null,
        personAsked: id === MATTER_2, recheck: false, updatedAt: new Date('2026-11-24T11:00:00.000Z'),
      }))
      return asRows(stale, ['id', 'title', 'level', 'state', 'reason', 'personAsked', 'recheck', 'updatedAt', 'userId'])
    }
    if (q.startsWith('update "attention_matters"') && q.includes('returning "id"')) {
      return asRows(ids.filter(id => params.includes(id)).map(id => ({ id })), ['id'])
    }
    return []
  }

  let callIndex = 0
  type Answer = Exclude<DecisionAnswer, { type: 'refusal' }>
  const handed = await attentionStore.releaseAttention(OWNER, now, async (owner, purpose) => {
    assert.equal(owner, OWNER)
    assert.equal(purpose, 'attention-settle')
    callIndex++
    if (callIndex === 1) return new Map<string, Answer>([['settle', { type: 'choice', name: 'settle', choice: 'quiet' }]])
    if (callIndex === 2) {
      return new Map<string, Answer>([
        ['settle', { type: 'choice', name: 'settle', choice: 'snooze' }],
        ['retryIn', { type: 'choice', name: 'retryIn', choice: '2h' }],
      ])
    }
    return null
  })
  assert.equal(handed, false)
  assert.equal(callIndex, ids.length)
  const settleUpdates = sqlLog.filter(entry => entry.sql.startsWith('update "attention_matters"'))
  const settleLogs = sqlLog.filter(entry => entry.sql.startsWith('insert into "attention_log"'))
  assert.equal(settleUpdates.length, 3, 'one quiet batch, one snooze batch and one due-snooze sweep')
  assert.ok(settleUpdates[0]!.params.includes(MATTER_1))
  assert.match(settleUpdates[1]!.sql, /case when/, 'multi-matter snooze settlement uses single CASE UPDATE')
  assert.ok(settleUpdates[1]!.params.includes('2026-11-24T14:00:00.000Z'), 'two-hour snooze')
  assert.ok(settleUpdates[1]!.params.includes('2026-11-24T12:30:00.000Z'), 'retry after no answer')
  assert.equal(settleLogs.length, 1, 'all settlement logs must insert in 1 batched INSERT')
  for (const id of ids) assert.equal(settleLogs[0]!.params.filter(value => value === id).length, 1)
})

test('P0 #5: readRunMessages defaults to bounded newest tail and supports explicit unbounded cursor mode', async () => {
  const older = new Date('2026-11-24T10:00:00.000Z')
  const newer = new Date('2026-11-24T10:01:00.000Z')
  dbQueryHandler = (q, _params, rowMode) => {
    const isDesc = q.includes('order by "run_messages"."createdAt" desc')
    const rows = isDesc
      ? [
          { id: 'm-2', text: 'second', createdAt: newer, sourceRunId: ROOT_RUN, editable: false, submissionId: null },
          { id: 'm-1', text: 'first', createdAt: older, sourceRunId: ROOT_RUN, editable: false, submissionId: null },
        ]
      : [
          { id: 'm-1', text: 'first', createdAt: older, sourceRunId: ROOT_RUN, editable: false, submissionId: null },
          { id: 'm-2', text: 'second', createdAt: newer, sourceRunId: ROOT_RUN, editable: false, submissionId: null },
        ]
    return rowMode === 'array'
      ? rows.map(r => [r.id, r.text, r.createdAt, r.sourceRunId, r.editable, r.submissionId])
      : rows
  }

  const bounded = await agentRunsMod.readRunMessages(OWNER, [ROOT_RUN])
  assert.deepEqual(bounded.map(row => row.id), ['m-1', 'm-2'], 'tail query reverses back into chronological order')
  const boundedQuery = sqlLog.find(entry => entry.sql.includes('from "run_messages"'))!
  assert.match(boundedQuery.sql, /order by "run_messages"\."createdAt" desc.*"run_messages"\."id" desc limit \$/i)
  assert.ok(boundedQuery.params.includes(1_000))

  sqlLog = []
  const full = await agentRunsMod.readRunMessages(OWNER, [ROOT_RUN], { limit: null })
  assert.deepEqual(full.map(row => row.id), ['m-1', 'm-2'])
  const fullQuery = sqlLog.find(entry => entry.sql.includes('from "run_messages"'))!
  assert.match(fullQuery.sql, /order by "run_messages"\."createdAt" asc.*"run_messages"\."id" asc$/i)
})

test('P1 migration: factory_events_task_kind_idx plans as valid no-transaction CONCURRENTLY index', () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')
  const migrationFiles = fs.readdirSync(path.join(root, 'drizzle')).filter(f => f.endsWith('_factory_events_task_kind_idx.sql'))
  assert.equal(migrationFiles.length, 1)
  const migrationSql = fs.readFileSync(path.join(root, 'drizzle', migrationFiles[0]!), 'utf8')
  const planned = planMigration(migrationFiles[0]!, migrationSql)
  assert.equal(planned.target, 'MIKKA_DATABASE_URL')
  assert.equal(planned.noTransaction, true)
  assert.equal(planned.concurrentIndex, 'factory_events_task_kind_idx')
  assert.equal(planned.concurrentIndexTable?.table, 'factory_events')
})

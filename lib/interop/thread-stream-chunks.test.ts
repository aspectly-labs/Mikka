import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mock, test } from 'node:test'
import { agentRuns, runChunks, runMessages } from '@/lib/db/schema'
import { createSecretMasker } from '@/lib/secrets/mask'

const rootRunId = randomUUID()
const workspaceId = randomUUID()
const secretValue = 'STEP2_SECRET_VALUE_999'
const mask = createSecretMasker([{ name: 'STEP2_TOKEN', value: secretValue }])

let chunkBatches: { runId: string; seq: number; chunk: Record<string, unknown> }[][] = []
let runStatus = 'running'

const fakeDb = {
  selectDistinct: () => ({
    from: () => ({
      where: () => ({
        limit: async () => [{ userId: 'alice' }],
      }),
    }),
  }),
  select: () => ({
    from: (table: unknown) => ({
      where: () => {
        if (table === agentRuns) return Promise.resolve([{ id: rootRunId, report: null }])
        if (table === runMessages) return { orderBy: () => Promise.resolve([]) }
        if (table === runChunks) {
          return {
            orderBy: () => ({
              limit: () => Promise.resolve(chunkBatches.shift() ?? []),
            }),
          }
        }
        return Promise.resolve([])
      },
    }),
  }),
}

mock.module('@/lib/db', { namedExports: { db: fakeDb, pool: { query: async () => ({ rows: [], rowCount: 0 }) } } })
mock.module('@/lib/secrets/runtime', { namedExports: { secretMaskerFor: async () => mask } })
mock.module('@/lib/thread-lifecycle-owner', {
  namedExports: {
    readOwnedThread: async () => ({
      rootRunId,
      latestRunId: rootRunId,
      threadId: rootRunId,
      attempts: [{ runId: rootRunId, attempt: 1, status: runStatus }],
    }),
  },
})
mock.module('./principal', {
  namedExports: {
    aclParams: () => [],
    aclPredicate: () => 'true',
    admitPrincipal: async () => ({}),
    principalOwner: () => 'alice',
    principalReader: () => 'alice',
    principalSender: () => ({ kind: 'account', id: 'alice' }),
    principalSubject: () => ({ kind: 'account', id: 'alice' }),
    requireInterop: () => {},
  },
})

const { readThreadStreamDelta } = await import('./threads')

test('readThreadStreamDelta resets ended=false on subsequent text-delta after text-end so step-2 split secrets stay held back and masked', async () => {
  runStatus = 'running'
  chunkBatches = [
    [
      { runId: rootRunId, seq: 1, chunk: { type: 'text-delta', delta: 'step1-' } },
      { runId: rootRunId, seq: 2, chunk: { type: 'text-end' } },
      { runId: rootRunId, seq: 3, chunk: { type: 'text-delta', delta: secretValue.slice(0, 10) } },
    ],
    [
      { runId: rootRunId, seq: 4, chunk: { type: 'text-delta', delta: `${secretValue.slice(10)}-tail` } },
    ],
  ]

  const principal = { kind: 'account' as const, userId: 'alice', workspaceId }
  const first = await readThreadStreamDelta(principal, rootRunId, new Map([[rootRunId, 0]]), new Map([[rootRunId, '']]), new Map())
  assert.equal(first.hasMore, false)
  assert.equal(first.attempts[0]!.textDelta, 'step1-')
  assert.equal(first.attempts[0]!.nextPending, secretValue.slice(0, 10), 'subsequent text-delta after text-end must keep partial secret held back')

  const second = await readThreadStreamDelta(
    principal,
    rootRunId,
    new Map([[rootRunId, first.attempts[0]!.nextSeq]]),
    new Map([[rootRunId, first.attempts[0]!.nextPending]]),
    new Map(),
  )
  assert.equal(second.attempts[0]!.textDelta, '[secret:STEP2_TOKEN]-tail')
  assert.equal(second.attempts[0]!.textDelta.includes(secretValue), false)
})

test('readThreadStreamDelta sets hasMore=true and defers isFinal when a burst hits STREAM_CHUNK_LIMIT (400)', async () => {
  runStatus = 'succeeded'
  const page1 = Array.from({ length: 400 }, (_, index) => ({
    runId: rootRunId,
    seq: index + 1,
    chunk: { type: 'text-delta', delta: index === 399 ? secretValue.slice(0, 10) : 'a' },
  }))
  const page2 = [
    { runId: rootRunId, seq: 401, chunk: { type: 'text-delta', delta: `${secretValue.slice(10)}-end` } },
  ]
  chunkBatches = [page1, page2]

  const principal = { kind: 'account' as const, userId: 'alice', workspaceId }
  const first = await readThreadStreamDelta(principal, rootRunId, new Map([[rootRunId, 0]]), new Map([[rootRunId, '']]), new Map())
  assert.equal(first.hasMore, true, '400-chunk page must signal hasMore=true')
  assert.equal(first.attempts[0]!.nextPending, secretValue.slice(0, 10), 'must hold back partial secret across 400-chunk boundary even when run is terminal')
  assert.equal(first.attempts[0]!.textDelta.includes(secretValue.slice(0, 10)), false)

  const second = await readThreadStreamDelta(
    principal,
    rootRunId,
    new Map([[rootRunId, first.attempts[0]!.nextSeq]]),
    new Map([[rootRunId, first.attempts[0]!.nextPending]]),
    new Map(),
  )
  assert.equal(second.hasMore, false)
  assert.equal(second.attempts[0]!.textDelta, '[secret:STEP2_TOKEN]-end')
})

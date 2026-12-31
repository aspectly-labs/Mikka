import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, mock, test } from 'node:test'
import { createSecretMasker, maskStreamStep } from '@/lib/secrets/mask'
import { publishThreadStream } from './thread-stream'

const savedMikkaDatabaseUrl = process.env.MIKKA_DATABASE_URL
delete process.env.MIKKA_DATABASE_URL
after(() => {
  if (savedMikkaDatabaseUrl === undefined) delete process.env.MIKKA_DATABASE_URL
  else process.env.MIKKA_DATABASE_URL = savedMikkaDatabaseUrl
})

const rootRunId = randomUUID()
const durableThreadId = randomUUID()
const continuationRunId = randomUUID()
const workspaceId = randomUUID()

let authState:
  | { kind: 'anon' }
  | { kind: 'account'; scopes: readonly string[] }
  | { kind: 'forbidden' } = { kind: 'account', scopes: ['threads:read'] }

const largePrefix = 'x'.repeat(9_000)
const secretValue = 'TOP_SECRET_VALUE_987654'
const secretMask = createSecretMasker([{ name: 'API_KEY', value: secretValue }])

let snapshotReads = 0
let deltaReads = 0
const observedAfterSeqs: number[] = []
const observedMessageCursors: ({ createdAt: string; id: string } | undefined)[] = []

let nextRawDelta = ''
let nextStatus = 'running'
let nextSummary: string | null = null
let nextSeq = 10
let nextHasMore = false
let nextNewMessages: { id: string; text: string; createdAt: string }[] = []
let includeContinuation = false
let onDeltaRead: (() => void) | undefined

mock.module('@/lib/interop/http', {
  namedExports: {
    INTEROP_EXPOSE_HEADERS: 'X-Request-Id, X-Mikka-Api-Version, X-Mikka-Api-Floor, Idempotency-Key',
    interopJson: (body: unknown, status = 200) => Response.json(body, { status }),
    authenticateInterop: async () => {
      if (authState.kind === 'anon') return Response.json({ error: 'authRequired' }, { status: 401 })
      return { principalKind: 'account', workspaceId, userId: 'alice', scopes: authState.kind === 'account' ? authState.scopes : ['threads:read'] }
    },
  },
})

const { InteropError } = await import('./errors')

mock.module('@/lib/interop/threads', {
  namedExports: {
    listThreads: async () => [],
    readRunDiff: async () => ({ rootRunId, patch: '', truncated: false }),
    readThreadMessages: async () => ({ rootRunId, latestRunId: rootRunId, attempts: [] }),
    sendToThread: async () => ({ runId: rootRunId, continued: false }),
    authorizedThread: async () => {
      if (authState.kind === 'forbidden') throw new InteropError('interop_not_found')
      return {
        ownerId: 'alice',
        workspaceId,
        chain: {
          rootRunId,
          latestRunId: rootRunId,
          threadId: durableThreadId,
          attempts: [{ runId: rootRunId, attempt: 1, status: 'running' }],
        },
      }
    },
    readThreadStreamSnapshot: async () => {
      snapshotReads += 1
      return {
        threadId: durableThreadId,
        rootRunId,
        latestRunId: rootRunId,
        attempts: [{
          runId: rootRunId,
          attempt: 1,
          status: 'running',
          summary: null,
          agentText: largePrefix.slice(-8_000),
          messages: [{ text: 'Initial prompt', createdAt: '2026-12-31T00:00:00.000Z' }],
        }],
        seqByRun: { [rootRunId]: 10 },
        pendingByRun: { [rootRunId]: '' },
        messageCursorByRun: { [rootRunId]: { createdAt: '2026-12-31T00:00:00.000Z', id: 'msg-50' } },
      }
    },
    readThreadStreamDelta: async (
      _principal: unknown,
      _runId: string,
      afterSeqByRun: ReadonlyMap<string, number>,
      pendingByRun: ReadonlyMap<string, string>,
      afterMessageByRun: ReadonlyMap<string, { createdAt: string; id: string }>,
    ) => {
      deltaReads += 1
      observedAfterSeqs.push(afterSeqByRun.get(rootRunId) ?? 0)
      observedMessageCursors.push(afterMessageByRun.get(rootRunId))
      const pageHasMore = nextHasMore
      const isFinal = !pageHasMore && nextStatus === 'succeeded'
      const stepped = maskStreamStep(secretMask, pendingByRun.get(rootRunId) ?? '', nextRawDelta, isFinal)
      const attempts = [{
        runId: rootRunId,
        attempt: 1,
        status: nextStatus,
        summary: nextSummary,
        nextSeq,
        nextPending: stepped.pending,
        textDelta: stepped.release,
        hasMore: pageHasMore,
        messages: nextNewMessages,
      }]
      if (includeContinuation) {
        attempts.push({
          runId: continuationRunId,
          attempt: 2,
          status: 'running',
          summary: null,
          nextSeq: 1,
          nextPending: '',
          textDelta: 'Continuation turn started',
          hasMore: false,
          messages: [],
        })
      }
      onDeltaRead?.()
      return {
        threadId: durableThreadId,
        rootRunId,
        latestRunId: includeContinuation ? continuationRunId : rootRunId,
        hasMore: pageHasMore,
        attempts,
      }
    },
  },
})

const { GET } = await import('../../app/api/v1/threads/[runId]/stream/route')

test('thread SSE stream rejects unauthenticated, missing scope, and unauthorized thread requests', async () => {
  authState = { kind: 'anon' }
  assert.equal((await GET(new Request(`https://mikka.test/api/v1/threads/${rootRunId}/stream`), { params: Promise.resolve({ runId: rootRunId }) })).status, 401)

  authState = { kind: 'account', scopes: ['threads:write'] }
  assert.equal((await GET(new Request(`https://mikka.test/api/v1/threads/${rootRunId}/stream`), { params: Promise.resolve({ runId: rootRunId }) })).status, 403)

  authState = { kind: 'forbidden' }
  assert.equal((await GET(new Request(`https://mikka.test/api/v1/threads/${rootRunId}/stream`), { params: Promise.resolve({ runId: rootRunId }) })).status, 404)
})

test('thread SSE stream masks split secrets, drains >400-chunk bursts before done, wakes on durable threadId, and handles pre-aborted signals', async () => {
  authState = { kind: 'account', scopes: ['threads:read'] }
  snapshotReads = 0
  deltaReads = 0
  observedAfterSeqs.length = 0
  observedMessageCursors.length = 0
  includeContinuation = false
  nextStatus = 'running'
  nextSummary = null
  nextHasMore = false
  nextNewMessages = []
  onDeltaRead = undefined

  // Pre-aborted request unsubscribes immediately without reading snapshot
  const aborted = new AbortController()
  aborted.abort()
  const abortedRes = await GET(
    new Request(`https://mikka.test/api/v1/threads/${rootRunId}/stream`, { signal: aborted.signal }),
    { params: Promise.resolve({ runId: rootRunId }) },
  )
  assert.equal(abortedRes.status, 204)
  assert.equal(snapshotReads, 0)

  const controller = new AbortController()
  const response = await GET(
    new Request(`https://mikka.test/api/v1/threads/${rootRunId}/stream?closeOnTerminal=1`, {
      headers: { accept: 'text/event-stream' },
      signal: controller.signal,
    }),
    { params: Promise.resolve({ runId: rootRunId }) },
  )
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/)
  assert.equal(snapshotReads, 1)
  assert.equal(deltaReads, 0)

  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  const first = decoder.decode((await reader.read()).value)
  assert.match(first, /^event: snapshot\n/)
  assert.equal(first.includes('seqByRun'), false)
  assert.equal(first.includes('pendingByRun'), false)
  assert.equal(first.includes('messageCursorByRun'), false)

  // Chunk 1: prefix + FIRST HALF of secretValue split across chunk boundary
  nextSeq = 11
  nextRawDelta = `safe-prefix-${secretValue.slice(0, 10)}`
  publishThreadStream(rootRunId, { kind: 'delta', runId: rootRunId })
  const chunk1 = decoder.decode((await reader.read()).value)
  assert.match(chunk1, /"delta":"safe-prefix-"/)
  assert.equal(chunk1.includes(secretValue.slice(0, 10)), false, 'partial secret tail must be held back across chunk boundary')

  // Chunk 2: SECOND HALF of secretValue + new message cursor (id msg-51) -> emits [secret:API_KEY]
  nextSeq = 12
  nextRawDelta = `${secretValue.slice(10)}-after`
  nextNewMessages = [{ id: 'msg-51', text: 'Message 51 past limit', createdAt: '2026-12-31T00:01:00.000Z' }]
  publishThreadStream(durableThreadId, { kind: 'message', runId: continuationRunId })
  let chunk2 = ''
  while (!chunk2.includes('[secret:API_KEY]-after')) {
    chunk2 += decoder.decode((await reader.read()).value)
  }
  assert.match(chunk2, /event: message\ndata: .*"text":"Message 51 past limit"/)
  assert.match(chunk2, /event: delta\ndata: .*"delta":"\[secret:API_KEY\]-after"/)
  assert.equal(chunk2.includes(secretValue), false, 'plaintext secret must never appear in SSE output')

  // Chunk 3 (burst >400): page 1 arrives with status=succeeded AND hasMore=true -> must drain page 2 before emitting done!
  nextSeq = 412
  nextHasMore = true
  nextRawDelta = ' page1'
  nextNewMessages = []
  nextStatus = 'succeeded'
  nextSummary = 'All done'
  onDeltaRead = () => {
    // Queue page 2 for immediate drain
    nextHasMore = false
    nextSeq = 450
    nextRawDelta = ' page2-final'
    onDeltaRead = undefined
  }
  publishThreadStream(durableThreadId, { kind: 'status', runId: continuationRunId })

  let rest = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (value) rest += decoder.decode(value, { stream: true })
    if (done) break
  }
  assert.match(rest, /event: delta\ndata: .*"delta":" page1"/)
  assert.match(rest, /event: delta\ndata: .*"delta":" page2-final"/)
  assert.match(rest, /event: done\ndata: .*"status":"succeeded"/)
  assert.ok(rest.indexOf('page2-final') < rest.indexOf('event: done'), 'burst page 2 must drain before done closes stream')
  assert.deepEqual(observedAfterSeqs, [10, 11, 12, 412])
  assert.deepEqual(observedMessageCursors, [
    { createdAt: '2026-12-31T00:00:00.000Z', id: 'msg-50' },
    { createdAt: '2026-12-31T00:00:00.000Z', id: 'msg-50' },
    { createdAt: '2026-12-31T00:01:00.000Z', id: 'msg-51' },
    { createdAt: '2026-12-31T00:01:00.000Z', id: 'msg-51' },
  ])

  // Verify cancel() removes abort listener and stops reactions cleanly
  const cancelController = new AbortController()
  const openRes = await GET(
    new Request(`https://mikka.test/api/v1/threads/${rootRunId}/stream`, {
      headers: { accept: 'text/event-stream' },
      signal: cancelController.signal,
    }),
    { params: Promise.resolve({ runId: rootRunId }) },
  )
  const openReader = openRes.body!.getReader()
  await openReader.read()
  await openReader.cancel()
  const readsBefore = deltaReads
  publishThreadStream(durableThreadId, { kind: 'delta', runId: rootRunId })
  cancelController.abort()
  assert.equal(deltaReads, readsBefore)
})

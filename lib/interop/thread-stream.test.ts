import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mock, test } from 'node:test'
import { publishThreadStream } from './thread-stream'

const rootRunId = randomUUID()
const workspaceId = randomUUID()

let authState:
  | { kind: 'anon' }
  | { kind: 'account'; scopes: readonly string[] }
  | { kind: 'forbidden' } = { kind: 'account', scopes: ['threads:read'] }

const largePrefix = 'x'.repeat(9_000)
let deltaSeq = 10
let currentDelta = {
  threadId: rootRunId,
  rootRunId,
  latestRunId: rootRunId,
  attempts: [{
    runId: rootRunId,
    attempt: 1,
    status: 'running',
    summary: null as string | null,
    nextSeq: 10,
    textDelta: '',
    messages: [{ text: 'Initial prompt', createdAt: '2026-12-31T00:00:00.000Z' }],
  }],
}
let snapshotReads = 0
let deltaReads = 0
const observedAfterSeqs: number[] = []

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
      return { ownerId: 'alice', workspaceId, chain: { rootRunId, latestRunId: rootRunId, threadId: rootRunId, attempts: [] } }
    },
    readThreadStreamSnapshot: async () => {
      snapshotReads += 1
      return {
        threadId: rootRunId,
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
        seqByRun: { [rootRunId]: deltaSeq },
      }
    },
    readThreadStreamDelta: async (_principal: unknown, _runId: string, afterSeqByRun: ReadonlyMap<string, number>) => {
      deltaReads += 1
      observedAfterSeqs.push(afterSeqByRun.get(rootRunId) ?? 0)
      return structuredClone(currentDelta)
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

test('thread SSE stream tracks monotonic run_chunks.seq past 8KB with zero polling and cleans up on cancel/abort', async () => {
  authState = { kind: 'account', scopes: ['threads:read'] }
  snapshotReads = 0
  deltaReads = 0
  observedAfterSeqs.length = 0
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
  assert.equal(first.includes('seqByRun'), false, 'internal seq cursors stay server-side')

  // First push past 8KB boundary (seq 10 -> 11)
  currentDelta = {
    ...currentDelta,
    attempts: [{
      ...currentDelta.attempts[0]!,
      nextSeq: 11,
      textDelta: ' delta-past-8kb-part1',
    }],
  }
  publishThreadStream(rootRunId, { kind: 'delta', runId: rootRunId })
  const second = decoder.decode((await reader.read()).value)
  assert.match(second, /event: delta\ndata: .*"delta":" delta-past-8kb-part1"/)

  // Second push (seq 11 -> 12) + message + terminal status
  currentDelta = {
    ...currentDelta,
    attempts: [{
      ...currentDelta.attempts[0]!,
      status: 'succeeded',
      summary: 'All done',
      nextSeq: 12,
      textDelta: ' delta-past-8kb-part2',
      messages: [
        ...currentDelta.attempts[0]!.messages,
        { text: 'Ship it', createdAt: '2026-12-31T00:01:00.000Z' },
      ],
    }],
  }
  publishThreadStream(rootRunId, { kind: 'status', runId: rootRunId })

  let rest = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (value) rest += decoder.decode(value, { stream: true })
    if (done) break
  }
  assert.match(rest, /event: status\ndata: .*"status":"succeeded"/)
  assert.match(rest, /event: message\ndata: .*"text":"Ship it"/)
  assert.match(rest, /event: delta\ndata: .*"delta":" delta-past-8kb-part2"/)
  assert.match(rest, /event: done\ndata: .*"status":"succeeded"/)
  assert.deepEqual(observedAfterSeqs, [10, 11], 'monotonic run_chunks.seq advances cleanly past 8KB')

  // Verify cancel() on an open stream removes abort listener and does not trigger reads after close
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
  publishThreadStream(rootRunId, { kind: 'delta', runId: rootRunId })
  cancelController.abort()
  assert.equal(deltaReads, readsBefore, 'cancelled stream does not react to later publishes')
})

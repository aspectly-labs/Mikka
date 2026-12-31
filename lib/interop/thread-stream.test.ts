import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mock, test } from 'node:test'
import { publishThreadStream, threadStreamSubscriberCount } from './thread-stream'

const rootRunId = randomUUID()
const workspaceId = randomUUID()

let authState:
  | { kind: 'anon' }
  | { kind: 'account'; scopes: readonly string[] }
  | { kind: 'forbidden' } = { kind: 'account', scopes: ['threads:read'] }

let currentSnapshot = {
  threadId: rootRunId,
  rootRunId,
  latestRunId: rootRunId,
  attempts: [{
    runId: rootRunId,
    attempt: 1,
    status: 'running',
    summary: null as string | null,
    agentText: 'Starting',
    messages: [{ text: 'Initial prompt', createdAt: '2026-12-31T00:00:00.000Z' }],
  }],
}
let readCount = 0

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
    sendToThread: async () => ({ runId: rootRunId, continued: false }),
    authorizedThread: async () => {
      if (authState.kind === 'forbidden') throw new InteropError('interop_not_found')
      return { ownerId: 'alice', workspaceId, chain: { rootRunId, latestRunId: rootRunId, threadId: rootRunId, attempts: [] } }
    },
    readThreadMessages: async () => {
      readCount += 1
      return structuredClone(currentSnapshot)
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

test('thread SSE stream pushes snapshot then incremental delta/message/status on publishThreadStream with zero polling and cleans up on abort', async () => {
  authState = { kind: 'account', scopes: ['threads:read'] }
  readCount = 0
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
  assert.equal(threadStreamSubscriberCount(rootRunId), 1)
  assert.equal(readCount, 1, 'initial snapshot performs a single read with zero polling')

  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  const readChunk = async () => decoder.decode((await reader.read()).value)

  const first = await readChunk()
  assert.match(first, /^event: snapshot\n/)
  assert.match(first, /"agentText":"Starting"/)

  // Push incremental delta + new user message + terminal status
  currentSnapshot = {
    ...currentSnapshot,
    attempts: [{
      ...currentSnapshot.attempts[0]!,
      status: 'succeeded',
      summary: 'All done',
      agentText: 'Starting... finished!',
      messages: [
        ...currentSnapshot.attempts[0]!.messages,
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
  assert.match(rest, /event: delta\ndata: .*"delta":"\.\.\. finished!"/)
  assert.match(rest, /event: done\ndata: .*"status":"succeeded"/)
  assert.equal(readCount, 2, 'exactly one push-driven refresh occurred (no polling)')
  assert.equal(threadStreamSubscriberCount(rootRunId), 0, 'subscriber cleaned up cleanly on stream end')
})

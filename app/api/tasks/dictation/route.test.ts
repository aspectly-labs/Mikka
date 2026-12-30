import '../../../../tests/support/server-only.mjs'
import assert from 'node:assert/strict'
import { beforeEach, mock, test } from 'node:test'
import { ChatFileError } from '@/lib/chat-attachments/extract'
import { WorkspaceError } from '@/lib/workspace-error'

const session = (tokenWorkspaceId?: string) => ({ user: { id: 'user-1' }, session: { id: 'session-1' }, tokenWorkspaceId })
const getSession = mock.fn<() => Promise<ReturnType<typeof session> | null>>(async () => session())
const transcribeChatAudio = mock.fn(async (_userId: string, _workspaceId: string, _audio: Uint8Array) => 'Fix the login page')
mock.module('@/lib/auth', { namedExports: { auth: { api: { getSession } } } })
mock.module('@/lib/workspace-access', { namedExports: {
  WorkspaceError,
  loadWorkspaceContext: async () => ({ workspace: { id: 'ws-1' } }),
} })
mock.module('@/lib/chat-attachments/transcribe', { namedExports: { transcribeChatAudio } })

beforeEach(() => transcribeChatAudio.mock.resetCalls())

for (const [name, { POST }] of Object.entries({
  tasks: await import('./route'),
  chat: await import('../../chat/dictation/route'),
})) {
  const send = (body: BodyInit, headers: Record<string, string> = {}) =>
    POST(new Request(`http://localhost/mikka/api/${name}/dictation`, {
      method: 'POST', body, headers: { 'content-type': 'audio/webm', ...headers },
    }))

  test(`${name} dictation transcribes audio in the caller workspace and returns only text`, async () => {
    const response = await send(new Uint8Array([1, 2, 3]), { origin: 'mikka://app' })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { text: 'Fix the login page' })
    assert.deepEqual(transcribeChatAudio.mock.calls.map(call => call.arguments), [
      ['user-1', 'ws-1', new Uint8Array([1, 2, 3])],
    ])
    if (name === 'chat') assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
  })

  test(`${name} dictation rejects foreign origins before transcription`, async () => {
    const response = await send(new Uint8Array([1]), { origin: 'https://other.example' })
    assert.equal(response.status, 403)
    assert.deepEqual(await response.json(), { error: 'originNotAllowed' })
    assert.equal(transcribeChatAudio.mock.callCount(), 0)
  })

  test(`${name} dictation refuses a signed-out caller, non-audio body and oversized recording`, async () => {
    getSession.mock.mockImplementationOnce(async () => null)
    assert.equal((await send(new Uint8Array([1]))).status, 401)
    assert.equal((await send('text', { 'content-type': 'text/plain' })).status, 400)
    assert.equal((await send(new Uint8Array(10 * 1024 * 1024 + 1))).status, 413)
    assert.equal(transcribeChatAudio.mock.callCount(), 0)
  })

  test(`${name} dictation names the missing OpenAI transcription key`, async () => {
    transcribeChatAudio.mock.mockImplementationOnce(async () => { throw new ChatFileError('audioKeyRequired') })
    const response = await send(new Uint8Array([1]))
    assert.equal(response.status, 409)
    assert.deepEqual(await response.json(), { error: 'audioKeyRequired' })
  })

  test(`${name} dictation transcribes only in the token's workspace`, async () => {
    getSession.mock.mockImplementationOnce(async () => session('ws-other'))
    assert.equal((await send(new Uint8Array([1]))).status, 404)
    assert.equal(transcribeChatAudio.mock.callCount(), 0)
    getSession.mock.mockImplementationOnce(async () => session('ws-1'))
    assert.equal((await send(new Uint8Array([1]))).status, 200)
    assert.equal(transcribeChatAudio.mock.callCount(), 1)
  })
}

// The compiled v1 route over a real streaming body: byte-bounded rejection
// happens before any business or database work, and a legitimate payload at
// the limit still reaches the Bot (G03-002).
import assert from 'node:assert/strict'
import { before, mock, test } from 'node:test'

const WORKSPACE = '0f8fad5b-d9cb-469f-a165-70867728950e'
const BOT = '1f8fad5b-d9cb-469f-a165-70867728950e'
const business: Array<{ kind: string; text?: string }> = []
let authorized: { user: { id: string }; tokenWorkspaceId: string; tokenScopes: string[] } | null =
  { user: { id: 'pat-owner' }, tokenWorkspaceId: WORKSPACE, tokenScopes: ['bots:write'] }

const stub = (path: string, namedExports: Record<string, unknown>) => mock.module(new URL(path, import.meta.url).href, { namedExports })
stub('../lib/api-auth.ts', { getApiSession: async () => authorized })

let POST: typeof import('../app/api/v1/bots/[botId]/messages/route').POST
before(async () => {
  // Module mocks replace a module wholesale: keep every other export of the
  // business module intact and count only the write path the route invokes.
  const realBots = await import('../lib/interop/bots.ts')
  stub('../lib/interop/bots.ts', {
    ...realBots,
    readBotChat: async () => { business.push({ kind: 'read' }); return { messages: [] } },
    sendToBot: async (_principal: unknown, input: { text: string }) => { business.push({ kind: 'send', text: input.text.slice(0, 12) }); return { delivered: true } },
  })
  POST = (await import('../app/api/v1/bots/[botId]/messages/route')).POST
})
const params = { params: Promise.resolve({ botId: BOT }) }

function post(body: string | Buffer | ReadableStream<Uint8Array>, headers: Record<string, string> = {}) {
  business.length = 0
  return POST(new Request(`https://interop.example.invalid/api/v1/bots/${BOT}/messages`, {
    method: 'POST', body: body as BodyInit, duplex: 'half', headers: { authorization: 'Bearer mkp_fixture', ...headers },
  } as RequestInit), params)
}

test('a legitimate object body at the byte limit still reaches the business handler once', async () => {
  const pad = 6 * 1024 * 1024 - '{"text":"","key":"k"}'.length
  const text = `{"text":"${'a'.repeat(pad)}","key":"k"}`
  assert.equal(Buffer.byteLength(text, 'utf8'), 6 * 1024 * 1024)
  const response = await post(text, { 'content-length': String(Buffer.byteLength(text, 'utf8')) })
  assert.equal(response.status, 202)
  assert.equal(business.length, 1)
  assert.equal(business[0]!.kind, 'send')
})

test('an over-limit streamed body is refused as interop_invalid_request with zero business calls', async () => {
  let pulled = 0
  let offset = 0
  const total = 7 * 1024 * 1024
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= total) { controller.close(); return }
      const part = Buffer.alloc(Math.min(64 * 1024, total - offset), 0x61)
      offset += part.length; pulled += part.length
      controller.enqueue(part)
    },
  })
  const response = await post(stream)
  assert.equal(response.status, 400)
  assert.deepEqual(await response.json(), { error: 'interop_invalid_request' })
  assert.equal(business.length, 0, 'no business or database work happens for the refused body')
  assert.ok(pulled < total, `transport reading stopped early (pulled ${pulled} of ${total})`)
})

test('a chunked small body without content-length parses and oversized multibyte input does not', async () => {
  const encode = (text: string) => {
    const bytes = Buffer.from(text, 'utf8')
    let offset = 0
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= bytes.length) { controller.close(); return }
        const part = bytes.subarray(offset, Math.min(offset + 1024, bytes.length))
        offset += part.length
        controller.enqueue(part)
      },
    })
  }
  const small = await post(encode(JSON.stringify({ text: 'hello bot', key: 'small-1' })))
  assert.equal(small.status, 202)
  assert.deepEqual(business.map(call => call.kind), ['send'])
  // Valid JSON of 2 MiB four-byte characters: 8 MiB of bytes, 4 MiB UTF-16 units.
  const count = Math.floor((6 * 1024 * 1024 - 20) / 4) + 1
  const big = await post(encode(`{"text":"${'😀'.repeat(count)}","key":"big-1"}`))
  assert.equal(big.status, 400)
  assert.equal(business.length, 0)
})

test('a missing or wrong credential is still refused before the body is read', async () => {
  authorized = null
  try {
    const response = await post(JSON.stringify({ text: 'x', key: 'k' }))
    assert.equal(response.status, 401)
    assert.equal(business.length, 0)
  } finally { authorized = { user: { id: 'pat-owner' }, tokenWorkspaceId: WORKSPACE, tokenScopes: ['bots:write'] } }
})

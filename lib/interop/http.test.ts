import assert from 'node:assert/strict'
import test from 'node:test'
import { interopBody } from './http'
import { InteropError } from './errors'

const LIMIT = 6 * 1024 * 1024
const CHUNK = 64 * 1024

/** Valid `{"pad":"…"}` JSON of exactly `bytes` octets, ascii-only. */
function asciiJson(bytes: number): string {
  const pad = bytes - '{"pad":"'.length - '"}'.length
  assert.ok(pad >= 0)
  return `{"pad":"${'a'.repeat(pad)}"}`
}

type StreamStats = { pulled: number; cancelled: number }
/**
 * A POST Request whose body is produced in `chunkSize` parts up to `total` bytes,
 * counting what the consumer actually pulled and whether the source was cancelled.
 */
function streamedRequest(total: number, options: { headers?: Record<string, string>; chunkSize?: number; fill?: (part: Buffer, offset: number) => void } = {}) {
  const chunkSize = options.chunkSize ?? CHUNK
  const stats: StreamStats = { pulled: 0, cancelled: 0 }
  let offset = 0
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= total) { controller.close(); return }
      const part = Buffer.alloc(Math.min(chunkSize, total - offset))
      options.fill?.(part, offset)
      offset += part.length
      stats.pulled += part.length
      controller.enqueue(part)
    },
    cancel() { stats.cancelled += 1 },
  })
  const request = new Request('https://interop.example.invalid/api/v1/test', {
    method: 'POST', body: stream, duplex: 'half', headers: options.headers,
  } as RequestInit)
  return { request, stats }
}

/** Streams exact bytes (chunked, no truthful length) so transport bounding decides, not the header. */
function byteStreamRequest(bytes: Buffer, options: { headers?: Record<string, string>; chunkSize?: number } = {}) {
  const chunkSize = options.chunkSize ?? CHUNK
  const stats: StreamStats = { pulled: 0, cancelled: 0 }
  let offset = 0
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) { controller.close(); return }
      const part = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length))
      offset += part.length
      stats.pulled += part.length
      controller.enqueue(part)
    },
    cancel() { stats.cancelled += 1 },
  })
  const request = new Request('https://interop.example.invalid/api/v1/test', {
    method: 'POST', body: stream, duplex: 'half', headers: options.headers,
  } as RequestInit)
  return { request, stats }
}

function jsonRequest(text: string | Buffer, headers: Record<string, string> = {}) {
  return new Request('https://interop.example.invalid/api/v1/test', { method: 'POST', body: text as BodyInit, headers })
}

async function invalid(request: Request) {
  await assert.rejects(interopBody(request), (error: unknown) => error instanceof InteropError && error.code === 'interop_invalid_request')
}

test('interopBody accepts a valid object body exactly at the byte limit', async () => {
  const text = asciiJson(LIMIT)
  assert.equal(Buffer.byteLength(text, 'utf8'), LIMIT)
  const parsed = await interopBody(jsonRequest(text, { 'content-length': String(LIMIT) }))
  assert.equal((parsed.pad as string).length, LIMIT - 10)
})

test('interopBody rejects one byte over the limit even when content-length lies low or is missing', async () => {
  assert.equal(Buffer.byteLength(asciiJson(LIMIT + 1), 'utf8'), LIMIT + 1)
  await invalid(jsonRequest(asciiJson(LIMIT + 1), { 'content-length': String(LIMIT + 1) }))
  // Declared honestly over the limit: refused before the body is read.
  const honest = streamedRequest(LIMIT + CHUNK, { headers: { 'content-length': String(LIMIT + CHUNK) } })
  await invalid(honest.request)
  assert.ok(honest.stats.pulled <= CHUNK, `declared over-limit body is not consumed (pulled ${honest.stats.pulled})`)
  assert.ok(honest.stats.cancelled >= 1, 'the declared over-limit source stream is cancelled')
  // Missing length: the stream itself must stop at the limit, not buffer in full.
  const missing = streamedRequest(LIMIT + CHUNK)
  await invalid(missing.request)
  assert.ok(missing.stats.pulled <= LIMIT + 2 * CHUNK, `stream reading stopped at the limit (pulled ${missing.stats.pulled} of ${LIMIT + CHUNK})`)
  assert.ok(missing.stats.cancelled >= 1, 'the over-limit source stream is cancelled')
  // A lying low content-length cannot bypass the byte count either.
  const lying = streamedRequest(LIMIT + CHUNK, { headers: { 'content-length': '1024' } })
  await invalid(lying.request)
  assert.ok(lying.stats.pulled <= LIMIT + 2 * CHUNK)
})

test('interopBody measures the limit in bytes, not UTF-16 units', async () => {
  // One 😀 is 4 bytes on the wire but only 2 UTF-16 units. This is valid JSON
  // over the byte limit whose string length a character-counted check accepts;
  // streamed without a truthful length so only the byte count can refuse it.
  const count = Math.floor((LIMIT - 10) / 4) + 1
  const text = `{"pad":"${'😀'.repeat(count)}"}`
  const bytes = Buffer.byteLength(text, 'utf8')
  assert.ok(bytes > LIMIT, `fixture is over the byte limit (${bytes})`)
  assert.ok(text.length <= LIMIT, `fixture is under the UTF-16 limit (${text.length})`)
  const { request, stats } = byteStreamRequest(Buffer.from(text, 'utf8'))
  await invalid(request)
  assert.ok(stats.pulled <= LIMIT + 2 * CHUNK, `pulled ${stats.pulled} of ${bytes} bytes`)
})

test('interopBody rejects a body that dies mid-stream, empty input and non-object JSON', async () => {
  const died = new ReadableStream<Uint8Array>({
    pull(controller) { controller.enqueue(Buffer.alloc(16, 0x61)); controller.error(new Error('connection reset')) },
  })
  await invalid(new Request('https://interop.example.invalid/api/v1/test', { method: 'POST', body: died, duplex: 'half' } as RequestInit))
  await invalid(jsonRequest(''))
  await invalid(jsonRequest('not json'))
  await invalid(jsonRequest('[1,2]'))
  await invalid(jsonRequest('"text"'))
  await invalid(jsonRequest('null'))
  assert.deepEqual(await interopBody(jsonRequest('{"a":1}')), { a: 1 })
})

test('interopBody stays bounded without any content-length on a multi-megabyte multibyte stream', async () => {
  // 8 MiB on the wire as 2 MiB four-byte characters: 4 MiB UTF-16 units, which a
  // character-counted check would wave through. The byte reader must refuse it.
  const total = 8 * 1024 * 1024
  const glyph = Buffer.from('😀', 'utf8')
  const { request, stats } = streamedRequest(total, {
    fill(part) { for (let at = 0; at + 4 <= part.length; at += 4) glyph.copy(part, at) },
  })
  await invalid(request)
  assert.ok(stats.pulled <= LIMIT + 2 * CHUNK, `pulled ${stats.pulled}`)
})

/** Count actual bytes. A null result means overflow. Stream and decode errors propagate. */
async function readBounded(stream, limit, consume) {
  const reader = stream.getReader()
  let size = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return size
      const end = size + value.byteLength
      if (end > limit) {
        // Rejection must not wait for the sender to acknowledge cancellation.
        void reader.cancel().catch(() => undefined)
        return null
      }
      consume(value, size, end)
      size = end
    }
  } finally {
    reader.releaseLock()
  }
}

export async function boundedBytes(stream, limit) {
  // Avoid retaining an object per chunk when a peer sends one byte at a time.
  let bytes = new Uint8Array(Math.min(4096, limit))
  const size = await readBounded(stream, limit, (chunk, offset, end) => {
    if (end > bytes.length) {
      const grown = new Uint8Array(Math.min(limit, Math.max(end, bytes.length * 2)))
      grown.set(bytes.subarray(0, offset))
      bytes = grown
    }
    bytes.set(chunk, offset)
  })
  return size === null ? null : bytes.subarray(0, size)
}

export async function boundedJson(request, limit) {
  if (!request.body || Number(request.headers.get('content-length')) > limit) throw new RangeError()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let json = ''
  const size = await readBounded(request.body, limit, chunk => {
    json += decoder.decode(chunk, { stream: true })
  })
  if (size === null) throw new RangeError()
  return JSON.parse(json + decoder.decode())
}

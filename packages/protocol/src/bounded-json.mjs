/** Count real bytes, even for a body with no declared length. A null result
 * means the stream exceeded its budget. Read errors propagate to the caller. */
export async function boundedBytes(stream, limit) {
  // Avoid retaining an object per chunk when a peer sends one byte at a time.
  let bytes = new Uint8Array(Math.min(4096, limit))
  let size = 0
  const reader = stream.getReader()
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return bytes.subarray(0, size)
      const required = size + value.byteLength
      if (required > limit) {
        // A peer cannot delay rejection by withholding the cancellation acknowledgement.
        void reader.cancel().catch(() => undefined)
        return null
      }
      if (required > bytes.length) {
        const grown = new Uint8Array(Math.min(limit, Math.max(required, bytes.length * 2)))
        grown.set(bytes.subarray(0, size))
        bytes = grown
      }
      bytes.set(value, size)
      size = required
    }
  } finally {
    reader.releaseLock()
  }
}

export async function boundedJson(request, limit) {
  if (!request.body || Number(request.headers.get('content-length')) > limit) throw new RangeError()
  const bytes = await boundedBytes(request.body, limit)
  if (!bytes) throw new RangeError()
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
}

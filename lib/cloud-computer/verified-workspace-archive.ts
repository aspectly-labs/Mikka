import 'server-only'
import { createHash } from 'node:crypto'
import { verifyTaskArchive, type writeTaskArchive } from '@mikka/protocol/node-task-workspace-archive'
import type { Masker } from '../secrets/mask'

type ByteReceipt = Pick<Awaited<ReturnType<typeof writeTaskArchive>>, 'size' | 'sha256'>

/** Both reads must resolve to the same provider-sealed, immutable file. The
 * provider owns that seal and disposes it on failure or after storage finishes. */
export async function openVerifiedWorkspaceArchive<T extends ReadableStream<Uint8Array>>(
  readSealed: () => Promise<T>, receipt: ByteReceipt, mask: Masker,
): Promise<T> {
  const source = await readSealed()
  const digest = createHash('sha256')
  let size = 0
  const verifyRead = new AbortController()
  const measured = source.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      size += chunk.byteLength
      if (size > receipt.size) throw Error('Portable task workspace size mismatch')
      digest.update(chunk)
      controller.enqueue(chunk)
    },
  }), { signal: verifyRead.signal })
  try {
    await verifyTaskArchive(measured, mask)
    if (size !== receipt.size || digest.digest('hex') !== receipt.sha256) {
      throw Error('Portable task workspace checksum mismatch')
    }
  } finally {
    // Stop the remote read when the verifier rejects before the end of the file.
    verifyRead.abort()
  }
  return readSealed()
}

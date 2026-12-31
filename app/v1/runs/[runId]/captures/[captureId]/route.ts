import { boundedBytes } from '@mikka/protocol/bounded-json'
import { bufferedDeviceTransfer, withDeviceRoute } from '@/lib/device-route'
import { z } from 'zod'
import { INLINE_UPLOAD_MAX_BYTES, receiveUpload, resumeUpload } from '@/lib/captures/store'
import { captureFailure, captureJson, deviceRun } from '@/lib/captures/device'


/** Reissue a target for an existing unexpired reservation, including after run completion. */
async function handlePOST(request: Request, { params }: { params: Promise<{ runId: string; captureId: string }> }) {
  const { runId, captureId } = await params
  const found = await deviceRun(request, runId, true)
  if (found instanceof Response) return found
  if (!z.uuid().safeParse(captureId).success) return captureJson({ error: 'Unknown capture.' }, 404)
  const result = await resumeUpload(found.owner, captureId, bufferedDeviceTransfer(request))
  return 'error' in result ? captureFailure(result) : captureJson(result)
}

/** Bounded server upload for inline storage or a self-hosted relay. */
async function handlePUT(request: Request, { params }: { params: Promise<{ runId: string; captureId: string }> }) {
  const { runId, captureId } = await params
  const found = await deviceRun(request, runId, true)
  if (found instanceof Response) return found
  if (!z.uuid().safeParse(captureId).success) return captureJson({ error: 'Unknown capture.' }, 404)
  const declared = Number(request.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > INLINE_UPLOAD_MAX_BYTES) return captureJson({ error: 'Too large.' }, 413)
  if (!request.body) return captureJson({ error: 'Unreadable body.' }, 400)
  const body = await boundedBytes(request.body, INLINE_UPLOAD_MAX_BYTES)
  if (!body) return captureJson({ error: 'Too large.' }, 413)
  const result = await receiveUpload(found.owner, captureId, body, bufferedDeviceTransfer(request))
  return 'error' in result ? captureFailure(result) : new Response(null, { status: 204 })
}

export const POST = withDeviceRoute(handlePOST)
export const PUT = withDeviceRoute(handlePUT)

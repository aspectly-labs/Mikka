import { boundedBytes } from '@mikka/protocol/bounded-json'
import { z } from 'zod'
import { CodingWorkspaceError, workspaceReadReceipt } from '@mikka/protocol/coding-workspace'
import { withDeviceRoute } from '@/lib/device-route'
import { authenticateDevice, requireOwnedDevice } from '@/lib/device-link'
import { pool } from '@/lib/db'
import { workspacePool } from '@/lib/workspace-db'
import { finishWorkspaceRead } from '@/lib/coding-workspace/requests'

async function handlePOST(request: Request, context: { params: Promise<{ deviceId: string; requestId: string }> }) {
  const caller = await authenticateDevice(request)
  if (!caller) return new Response(null, { status: 401 })
  const { deviceId, requestId } = await context.params
  if (!z.uuid().safeParse(deviceId).success || !z.uuid().safeParse(requestId).success || !await requireOwnedDevice(caller, deviceId)) return new Response(null, { status: 404 })
  // Bound the byte stream before JSON parsing; content-length is not trusted.
  if (!request.body) return new Response(null, { status: 400 })
  try {
    const bytes = await boundedBytes(request.body, 4 * 1024 * 1024)
    if (!bytes) return new Response(null, { status: 413 })
    let data: unknown
    try { data = JSON.parse(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8')) } catch { return new Response(null, { status: 400 }) }
    const parsed = workspaceReadReceipt.safeParse(data)
    if (!parsed.success) return new Response(null, { status: 400 })
    const saved = await finishWorkspaceRead(pool, workspacePool, caller, deviceId, requestId, parsed.data)
    return new Response(null, { status: saved ? 204 : 409 })
  } catch (error) {
    if (error instanceof CodingWorkspaceError) return new Response(null, { status: 409 })
    throw error
  }
}

export const POST = withDeviceRoute(handlePOST)

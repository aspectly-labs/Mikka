import { z } from 'zod'
import { createHash } from 'node:crypto'
import { CHAT_FILE_BUFFERED_MAX_BYTES } from '@mikka/protocol/chat-attachments'
import { pool } from '@/lib/db'
import { withDeviceRoute } from '@/lib/device-route'
import { admitsRunDeviceTokenSql, authenticateDevice } from '@/lib/device-link'
import { chatAttachmentStorageEtag } from '@/lib/chat-attachments/storage-version'
import { executableThreadMessageSql } from '@/lib/threads/collaboration-note'
import { isDeviceAuthorityError } from '@/lib/db/device-scope'
import {
  authorizeFileScope,
  chatFileBytes,
  chatFileDownloadUrl,
  chatFileExpired,
  fileScope,
  readChatFile,
} from '@/lib/chat-attachments/store'

const headers = { 'Cache-Control': 'private, no-store' }
async function handleGET(
  request: Request,
  context: { params: Promise<{ deviceId: string; runId: string; id: string }> },
) {
  const actor = await authenticateDevice(request)
  if (!actor) return Response.json({ error: 'Unauthorized' }, { status: 401, headers })
  const parsed = z
    .object({ deviceId: z.uuid(), runId: z.uuid(), id: z.uuid() })
    .safeParse(await context.params)
  if (!parsed.success || (actor.scopeDeviceId && actor.scopeDeviceId !== parsed.data.deviceId))
    return Response.json({ error: 'Unavailable' }, { status: 404, headers })
  const { deviceId, runId, id } = parsed.data
  const run = (
    await pool.query<{ prompt: string }>(
      `SELECT r.prompt FROM agent_runs r
    JOIN devices d ON d.id=r."deviceId"
    WHERE r.id=$1 AND r."userId"=$2 AND r."deviceId"=$3 AND d."ownerId"=$2 AND d.enabled=true AND d."removedAt" IS NULL
      AND ${admitsRunDeviceTokenSql('r', '$4')} AND r.status IN ('preparing','running','waiting_input','paused')
      AND (position($5 in r.prompt)>0 OR EXISTS(SELECT 1 FROM run_messages m
        WHERE m."runId"=r.id AND m."userId"=$2 AND ${executableThreadMessageSql('m')} AND position($5 in m.text)>0))`,
      [runId, actor.userId, deviceId, actor.tokenId, `[mikka-file:${id}:`],
    )
  ).rows[0]
  if (!run) return Response.json({ error: 'Unavailable' }, { status: 404, headers })
  try {
    const workspace = await authorizeFileScope(actor.userId, { kind: 'thread', id: runId })
    if (actor.scopeWorkspaceId && actor.scopeWorkspaceId !== workspace) throw Error('scope')
    const file = await readChatFile(actor.userId, id)
    if ((await authorizeFileScope(actor.userId, fileScope(file))) !== workspace) throw Error('scope')
    if (!file.usedAt) return Response.json({ error: 'Unavailable' }, { status: 404, headers })
    if (chatFileExpired(file)) {
      if (new URL(request.url).searchParams.get('expired') === 'metadata')
        return Response.json({ id: file.id, name: file.name, size: file.size, mediaType: file.mediaType,
          text: file.textContent, expired: true }, { headers })
      // Released daemons require original bytes. Send an explicitly named
      // text summary so an expired reference can still start or resume a run.
      // The extension selects the local cache path on released daemons.
      const summaryExtension = /\.txt$/i.test(file.name) ? 'text' : 'txt'
      const summary = Buffer.from(`Original attachment ${JSON.stringify(file.name)} has expired.${file.textContent ? `\n\n${file.textContent}` : ''}`)
      return Response.json({
        id: file.id, name: `${file.name.slice(0, 240)}.expired.${summaryExtension}`, mediaType: 'text/plain', size: summary.length,
        data: summary.toString('base64'), sha256: createHash('sha256').update(summary).digest('hex'), text: null,
      }, { headers })
    }
    const streaming = new URL(request.url).searchParams.get('transfer') === 'stream'
    if (!streaming && file.size > CHAT_FILE_BUFFERED_MAX_BYTES)
      return Response.json({ error: 'Upgrade the Mikka daemon to download this attachment.' }, { status: 422, headers })
    const downloadUrl = streaming || file.sha256 ? await chatFileDownloadUrl(file) : null
    const bytes = downloadUrl ? null : Buffer.from(await chatFileBytes(file))
    const storageEtag = chatAttachmentStorageEtag(file.storageKey)
    const transfer = downloadUrl
      ? { downloadUrl, ...(storageEtag ? { storageEtag } : {}) }
      : { data: bytes!.toString('base64') }
    await readChatFile(actor.userId, id)
    return Response.json(
      {
        id: file.id,
        name: file.name,
        mediaType: file.mediaType,
        size: file.size,
        sha256: file.sha256 ?? (bytes && createHash('sha256').update(bytes).digest('hex')),
        ...transfer,
        text: file.textContent,
      },
      { headers },
    )
  } catch (error) {
    if (isDeviceAuthorityError(error)) throw error
    return Response.json({ error: 'Unavailable' }, { status: 404, headers })
  }
}
export const GET = withDeviceRoute(handleGET)

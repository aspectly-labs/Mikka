import { z } from 'zod'
import { createHash } from 'node:crypto'
import { CHAT_FILE_BUFFERED_MAX_BYTES } from '@mikka/protocol/chat-attachments'
import { pool } from '@/lib/db'
import { bufferedDeviceTransfer, withDeviceRoute } from '@/lib/device-route'
import { admitsRunDeviceTokenSql, authenticateDevice } from '@/lib/device-link'
import { chatAttachmentStorageEtag } from '@/lib/chat-attachments/storage-version'
import { referencesRunFile } from '@/lib/chat-attachments/run-reference'
import { isDeviceAuthorityError } from '@/lib/db/device-scope'
import { authorizeBlueprintWorker } from '@/lib/factory/blueprint-authority'
import { readFactoryInput } from '@/lib/factory/worker-input'
import { queuedChildRequest } from '@/lib/tenant-data/foreman-work'
import { readThreadRunIds } from '@/lib/threads/read'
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
    await pool.query<{ prompt: string; inputDigest: string | null; messages: string[]; name: string; fileRunId: string | null }>(
      `SELECT CASE WHEN r."promptTaskLength" IS NULL THEN r.prompt
        ELSE substring(r.prompt FROM coalesce(r."promptTaskStart",0)+1 FOR r."promptTaskLength") END AS prompt,
        r."agentDefinition"->>'inputDigest' AS "inputDigest", f.name, f."runId" AS "fileRunId",
        ARRAY(SELECT m.text FROM run_messages m
          WHERE m."runId"=r.id AND m."userId"=r."userId" AND m.origin='owner' AND m.failure IS NULL
            AND position(f.id::text in lower(m.text))>0
            AND NOT EXISTS (SELECT 1 FROM coordinator_events e WHERE e.id=m.id AND e."userId"=m."userId"
              AND e.payload ? 'threadSystemEvent')
            AND NOT EXISTS (SELECT 1 FROM coding_workspace_review_batches b WHERE b."userId"=m."userId"
              AND b.destination='agent' AND b.receipt#>>'{delivery,messageId}'=m.id::text)) AS messages
    FROM agent_runs r
    JOIN devices d ON d.id=r."deviceId"
    JOIN chat_attachments f ON f.id=$5::uuid AND f."userId"=r."userId" AND f."usedAt" IS NOT NULL
      AND (f."runId" IS NOT NULL OR f."botId"=r."botId")
      AND (f."foremanDraftId" IS NULL OR (f."workspaceId"=r."workspaceId" AND (
        f."foremanThreadId"=r.thread_id OR EXISTS (
          SELECT 1 FROM factory_thread_turns parent JOIN factory_thread_turns child
            ON child.worker_run_id=parent.worker_run_id AND child.message=parent.message
          WHERE parent.thread_id=f."foremanThreadId" AND child.thread_id=r.thread_id
            AND parent.owner_id=r."userId" AND child.owner_id=parent.owner_id
            AND parent.workspace_id=r."workspaceId" AND child.workspace_id=parent.workspace_id
            AND parent.bot_id=r."botId" AND child.bot_id=parent.bot_id
            AND position(f.id::text in lower(parent.message))>0
        ))))
    WHERE r.id=$1 AND r."userId"=$2 AND r."deviceId"=$3 AND d."ownerId"=$2 AND d.enabled=true AND d."removedAt" IS NULL
      AND ${admitsRunDeviceTokenSql('r', '$4')} AND r.status IN ('preparing','running','waiting_input','paused')`,
      [runId, actor.userId, deviceId, actor.tokenId, id.toLowerCase()],
    )
  ).rows[0]
  if (!run) return Response.json({ error: 'Unavailable' }, { status: 404, headers })
  try {
    const workspace = await authorizeFileScope(actor.userId, { kind: 'thread', id: runId })
    if (actor.scopeWorkspaceId && actor.scopeWorkspaceId !== workspace) throw Error('scope')
    const fileRef = { id, name: run.name }
    let sourceRunId: string | undefined
    if (run.fileRunId && run.fileRunId !== runId) {
      const chain = await readThreadRunIds(pool, actor.userId, runId)
      if (!chain) throw Error('scope')
      if (!chain.runIds.includes(run.fileRunId)) sourceRunId = run.fileRunId
    }
    // Use the same frozen input and current Worker grant as the device claim.
    // Never search unrelated runs, handoffs, or an earlier version of the task.
    let input: Awaited<ReturnType<typeof readFactoryInput>>
    if (run.inputDigest !== null || sourceRunId) {
      const grant = await authorizeBlueprintWorker(pool, { userId: actor.userId, workspaceId: workspace, runId, deviceId })
      if (!grant) throw Error('scope')
      if (run.inputDigest !== null) {
        input = await readFactoryInput(pool, grant.taskId, run.inputDigest)
        if (!input) throw Error('scope')
      }
      if (sourceRunId) {
        const prompt = await queuedChildRequest(pool, actor.userId, workspace, grant.taskId, sourceRunId)
        if (!prompt || !referencesRunFile(fileRef, { prompt }, [])) throw Error('scope')
      }
    }
    if (!referencesRunFile(fileRef, input ?? run, sourceRunId ? [] : run.messages)) throw Error('scope')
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
    const downloadUrl = streaming || (file.sha256 && !bufferedDeviceTransfer(request)) ? await chatFileDownloadUrl(file) : null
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

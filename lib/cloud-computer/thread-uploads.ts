import 'server-only'
import type { Pool } from 'pg'
import { ComputerError } from '@/lib/computer/store'
import { chatFileBrowserDownloadUrl, type FileRow } from '@/lib/chat-attachments/store'
import { withBasePath } from '@/lib/base-path'
import type { Actor } from './subagents'

/** The Files tab's 「Uploads」 view: every chat attachment recorded against this
 * thread, each with an authorized download URL (#2940). */
export async function readThreadUploads(pool: Pool, actor: Actor, runId: string) {
  const run = (await pool.query(
    `SELECT id,thread_id FROM agent_runs WHERE id=$1 AND "userId"=$2 AND "workspaceId"=$3`,
    [runId, actor.userId, actor.workspaceId],
  )).rows[0]
  if (!run) throw new ComputerError(404, 'Thread unavailable')

  const rows = (await pool.query<FileRow>(
    `SELECT id,"userId","botId","conversationId","runId",name,"mediaType",size,state,sha256,"storageKey","uploadKey","inlineData","textContent","usedAt","uploadExpiresAt","removedAt"
     FROM chat_attachments WHERE ("runId"=$1 OR ("foremanThreadId"=$3 AND "usedAt" IS NOT NULL AND "workspaceId"=$4))
       AND "userId"=$2 AND state='ready' AND "removedAt" IS NULL ORDER BY "usedAt" DESC NULLS LAST, id`,
    [runId, actor.userId, run.thread_id, actor.workspaceId],
  )).rows

  const uploads = await Promise.all(rows.map(async file => ({
    id: file.id,
    name: file.name,
    mediaType: file.mediaType,
    size: file.size,
    usedAt: file.usedAt ? new Date(file.usedAt).toISOString() : null,
    downloadUrl: await chatFileBrowserDownloadUrl(file) ?? withBasePath(`/api/chat/attachments/${file.id}?download`),
  })))
  return { uploads }
}

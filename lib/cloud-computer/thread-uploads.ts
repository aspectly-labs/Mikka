import 'server-only'
import type { Pool } from 'pg'
import { ComputerError } from '@/lib/computer/store'
import { chatFileBrowserDownloadUrl, type FileRow } from '@/lib/chat-attachments/store'
import { foremanThreadsSql, referencesChatFile } from '@/lib/chat-attachments/run-reference'
import { withBasePath } from '@/lib/base-path'
import type { Actor } from './subagents'

/** The Files tab's 「Uploads」 view: every chat attachment recorded against this
 * thread, each with an authorized download URL (#2940). */
export async function readThreadUploads(pool: Pool, actor: Actor, runId: string) {
  type Upload = Pick<FileRow, 'id' | 'name' | 'mediaType' | 'size' | 'usedAt' | 'storageKey'> & { messages: string[] | null }
  const { rows } = await pool.query<Upload>(
    `SELECT f.id,f.name,f."mediaType",f.size,f."storageKey",f."usedAt",foreman.messages
     FROM agent_runs r CROSS JOIN ${foremanThreadsSql}
     LEFT JOIN chat_attachments f
       ON f."userId"=r."userId" AND f.state='ready' AND f."removedAt" IS NULL
       AND ((f."runId"=r.id AND foreman.messages IS NULL) OR (f."foremanDraftId" IS NOT NULL AND f."usedAt" IS NOT NULL
         AND f."botId"=r."botId" AND f."workspaceId"=r."workspaceId" AND f."foremanThreadId"=foreman.thread_id))
     WHERE r.id=$1 AND r."userId"=$2 AND r."workspaceId"=$3
     ORDER BY f."usedAt" DESC NULLS LAST, f.id`,
    [runId, actor.userId, actor.workspaceId],
  )
  if (!rows.length) throw new ComputerError(404, 'Thread unavailable')
  const files = rows.filter(file => file.id && (file.messages === null || file.messages.some(text => referencesChatFile(file, text))))

  const uploads = await Promise.all(files.map(async file => ({
    id: file.id,
    name: file.name,
    mediaType: file.mediaType,
    size: file.size,
    usedAt: file.usedAt ? new Date(file.usedAt).toISOString() : null,
    downloadUrl: await chatFileBrowserDownloadUrl(file) ?? withBasePath(`/api/chat/attachments/${file.id}?download`),
  })))
  return { uploads }
}

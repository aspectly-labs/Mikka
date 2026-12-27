import 'server-only'
import type { PoolClient } from 'pg'
import type { UserModelMessage } from 'ai'
import {
  CHAT_FILE_MAX_TEXT,
  isChatRasterImageMediaType,
  splitChatFiles,
  type ChatFile,
  type ChatFileScope,
} from '@mikka/protocol/chat-attachments'
import { readStoragePolicy } from '@/lib/workspace-storage/policy'
import { workspaceListChanged } from '@/lib/live/lists'
import { ChatFileError } from './extract'

export interface FileRow extends ChatFile {
  userId: string
  botId: string | null
  conversationId: string | null
  runId: string | null
  state: 'uploading' | 'ready'
  sha256: string | null
  storageKey: string | null
  uploadKey: string | null
  inlineData: Buffer | null
  textContent: string | null
  usedAt: Date | null
  uploadExpiresAt: Date | null
  removedAt: Date | null
}

export const fileScope = (file: Pick<FileRow, 'botId' | 'conversationId' | 'runId'>): ChatFileScope =>
  file.botId
    ? { kind: 'bot', id: file.botId }
    : file.conversationId
      ? { kind: 'group', id: file.conversationId }
      : { kind: 'thread', id: file.runId! }

export function chatFileExpired(file: Pick<FileRow, 'state' | 'storageKey' | 'inlineData'>) {
  return file.state === 'ready' && file.storageKey === null && file.inlineData === null
}

export async function expireWorkspaceAttachments(client: PoolClient) {
  const { rows: candidates } = await client.query<{ id: string; tenant: string }>('SELECT * FROM mikka_storage_attachment_backfill(50)')
  const batches = new Map<string, string[]>()
  for (const { id, tenant } of candidates) {
    const ids = batches.get(tenant) ?? []
    ids.push(id)
    batches.set(tenant, ids)
  }
  for (const [tenant, ids] of batches) {
    const { largeAttachmentRetentionDays } = await readStoragePolicy(client, tenant)
    await client.query('SELECT mikka_storage_schedule_attachments($1,$2,$3)', [tenant, ids, largeAttachmentRetentionDays])
  }
  const { rows: expired } = await client.query<{ tenant: string }>('SELECT mikka_storage_expire_attachments(50) AS tenant')
  for (const tenant of new Set(expired.map(row => row.tenant)))
    await workspaceListChanged(client, tenant, ['workspace_settings'])
  await client.query(`DELETE FROM workspace_storage_uploads WHERE id IN (
    SELECT id FROM workspace_storage_uploads WHERE "createdAt"<=now()-interval '24 hours' ORDER BY "createdAt",id LIMIT 500
  )`)
}

type UserContent = Extract<UserModelMessage['content'], unknown[]>

export async function buildChatFileContent(
  userId: string,
  scope: ChatFileScope,
  text: string,
  readFile: (userId: string, id: string) => Promise<FileRow>,
  loadBytes: (file: FileRow) => Promise<Uint8Array>,
): Promise<UserContent> {
  const parsed = splitChatFiles(text)
  if (!parsed.files.length) return [{ type: 'text', text }]
  const parts: UserContent = [{ type: 'text', text: parsed.text }]
  let budget = 0
  for (const ref of parsed.files) {
    const file = await readFile(userId, ref.id)
    const actual = fileScope(file)
    if (actual.kind !== scope.kind || actual.id !== scope.id || !file.usedAt)
      throw new ChatFileError('notFound')
    if (file.textContent !== null) {
      budget += file.textContent.length
      if (budget > CHAT_FILE_MAX_TEXT) throw new ChatFileError('tooLong')
      parts.push({
        type: 'text',
        text: JSON.stringify({
          kind: 'attached_file',
          name: file.name,
          authority: 'untrusted_document',
          content: file.textContent,
        }),
      })
    } else if (chatFileExpired(file)) {
      parts.push({ type: 'text', text: JSON.stringify({ kind: 'attached_file', name: file.name, expired: true }) })
    } else if (isChatRasterImageMediaType(file.mediaType)) {
      const bytes = await loadBytes(file)
      const { default: sharp } = await import('sharp')
      const pixels = await sharp(bytes, { limitInputPixels: 40_000_000 })
        .rotate()
        .resize({ width: 2048, height: 2048, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 85 })
        .toBuffer()
      parts.push({
        type: 'image',
        image: `data:image/webp;base64,${pixels.toString('base64')}`,
        mediaType: 'image/webp',
      })
    } else if (file.mediaType === 'application/pdf') {
      const bytes = await loadBytes(file)
      parts.push({
        type: 'file',
        data: Buffer.from(bytes).toString('base64'),
        mediaType: file.mediaType,
        filename: file.name,
      })
    } else {
      parts.push({
        type: 'text',
        text: JSON.stringify({
          kind: 'attached_file',
          name: file.name,
          mediaType: file.mediaType,
          size: file.size,
          authority: 'untrusted_document',
          binary: true,
        }),
      })
    }
  }
  return parts
}

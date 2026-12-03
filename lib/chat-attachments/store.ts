import 'server-only'
import { createHash } from 'node:crypto'
import type { PoolClient } from 'pg'
import type { UserModelMessage } from 'ai'
import { and, eq } from 'drizzle-orm'
import {
  CHAT_FILE_MAX_COUNT,
  CHAT_FILE_MAX_TEXT,
  chatFileContentDisposition,
  chatFileScopeSchema,
  isChatInlineMediaType,
  isChatRasterImageMediaType,
  splitChatFiles,
  type ChatFile,
  type ChatFileScope,
} from '@mikka/protocol/chat-attachments'
import { db, pool } from '@/lib/db'
import { agentRuns } from '@/lib/db/schema'
import { LARGE_CHAT_ATTACHMENT_BYTES } from '@/lib/billing/resource-plan'
import { readStoragePolicy } from '@/lib/workspace-storage/quota'
import { workspaceListChanged } from '@/lib/live/lists'
import { chatStorageCleanupOwner } from '@/lib/account-deletions-due'
import { armDueTimerAfterCommit } from '@/lib/due-timer'
import { workspacePool } from '@/lib/workspace-db'
import {
  artifactStorage,
  deleteArtifactObject,
  getArtifactObjectStream,
  presignArtifactGet,
} from '@/lib/artifacts/storage'
import { chatAttachmentStorageEtag } from './storage-version'
import { readRunChain } from '@/lib/run-chain'
import {
  boundedChatFileBytes,
  ChatFileError,
} from './extract'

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
export const chatFileColumns =
  'id,"userId","botId","conversationId","runId",name,"mediaType",size,state,sha256,"storageKey","uploadKey","inlineData","textContent","usedAt","uploadExpiresAt","removedAt"'
export const fileScope = (file: Pick<FileRow, 'botId' | 'conversationId' | 'runId'>): ChatFileScope =>
  file.botId
    ? { kind: 'bot', id: file.botId }
    : file.conversationId
      ? { kind: 'group', id: file.conversationId }
      : { kind: 'thread', id: file.runId! }

/** Live membership/ownership is checked at upload, completion and every read. */
export async function authorizeFileScope(
  userId: string,
  scope: ChatFileScope,
  database: Pick<PoolClient, 'query'> = pool,
): Promise<string> {
  const { kind, id } = chatFileScopeSchema.parse(scope)
  let threadWorkspace: string | undefined
  if (kind === 'thread') {
    const run = (
      await database.query<{
        workspaceId: string | null
        bindingWorkspace: string | null
        issueId: string | null
      }>(
        `SELECT b."workspaceId",c."workspaceId" AS "bindingWorkspace",r."issueId" FROM agent_runs r LEFT JOIN bots b ON b.id=r."botId" LEFT JOIN computer_run_bindings c ON c."runId"=r.id WHERE r.id=$1 AND r."userId"=$2`,
        [id, userId],
      )
    ).rows[0]
    if (!run) throw new ChatFileError('notFound')
    const persisted = db.select({ workspaceId: agentRuns.workspaceId }).from(agentRuns)
      .where(and(eq(agentRuns.id, id), eq(agentRuns.userId, userId))).toSQL()
    const { rows: [storedScope] } = await database.query<{ workspaceId: string | null }>(persisted.sql, persisted.params)
    if (!storedScope) throw new ChatFileError('notFound')
    const task = run.issueId
      ? (
          await workspacePool.query<{ workspaceId: string }>(
            'SELECT "workspaceId" FROM mikka_team_issues WHERE "issueId"=$1',
            [run.issueId],
          )
        ).rows[0]?.workspaceId
      : undefined
    const named = [
      ...new Set(
        [storedScope.workspaceId, run.workspaceId, run.bindingWorkspace, task].filter((value): value is string => Boolean(value)),
      ),
    ]
    if (named.length > 1) throw new ChatFileError('notFound')
    threadWorkspace =
      named[0] ??
      (
        await workspacePool.query<{ id: string }>(
          'SELECT id FROM mikka_workspaces WHERE "userId"=$1 AND kind=\'personal\' ORDER BY "createdAt",id LIMIT 1',
          [userId],
        )
      ).rows[0]?.id
  }
  const result =
    kind === 'bot'
      ? await database.query<{ workspaceId: string }>(
          'SELECT "workspaceId" FROM bots WHERE id=$1 AND "ownerId"=$2',
          [id, userId],
        )
      : kind === 'group'
        ? await database.query<{ workspaceId: string }>(
            `SELECT c."workspaceId" FROM conversations c JOIN conversation_members m ON m."conversationId"=c.id
        WHERE c.id=$1 AND m."memberType"='user' AND m."memberId"=$2 AND m."leftAt" IS NULL`,
            [id, userId],
          )
        : { rows: threadWorkspace ? [{ workspaceId: threadWorkspace }] : [] }
  const workspace = result.rows[0]?.workspaceId
  if (!workspace) throw new ChatFileError('notFound')
  const active = await workspacePool.query(
    'SELECT 1 FROM mikka_workspace_members WHERE "workspaceId"=$1 AND "userId"=$2 AND status=\'active\'',
    [workspace, userId],
  )
  if (!active.rowCount) throw new ChatFileError('notFound')
  return workspace
}

export async function readChatFile(userId: string, id: string): Promise<FileRow> {
  let row = (
    await pool.query<FileRow>(
      `SELECT ${chatFileColumns} FROM chat_attachments WHERE id=$1 AND state='ready' AND "removedAt" IS NULL`,
      [id],
    )
  ).rows[0]
  row ??= (await pool.query<FileRow>('SELECT * FROM mikka_storage_removed_sent_attachment($1)', [id])).rows[0]
  if (!row || (row.userId !== userId && (!row.conversationId || !row.usedAt)))
    throw new ChatFileError('notFound')
  await authorizeFileScope(userId, fileScope(row))
  return row
}
export function chatFileExpired(file: Pick<FileRow, 'state' | 'storageKey' | 'inlineData'>) {
  return file.state === 'ready' && file.storageKey === null && file.inlineData === null
}

export async function chatFileBytes(file: FileRow): Promise<Uint8Array> {
  if (chatFileExpired(file)) throw new ChatFileError('expired')
  const bytes =
    file.inlineData ??
    (file.storageKey
      ? await boundedChatFileBytes(
          await getArtifactObjectStream(file.storageKey, AbortSignal.timeout(60_000), undefined, chatAttachmentStorageEtag(file.storageKey)),
          file.size,
        )
      : null)
  if (
    !bytes ||
    bytes.length !== file.size ||
    (file.sha256 !== null && createHash('sha256').update(bytes).digest('hex') !== file.sha256)
  )
    throw new ChatFileError('unreadable')
  return bytes
}

export async function chatFileDownloadBody(file: FileRow, signal: AbortSignal) {
  return file.storageKey
    ? getArtifactObjectStream(file.storageKey, signal, undefined, chatAttachmentStorageEtag(file.storageKey))
    : new Uint8Array(await chatFileBytes(file))
}
export async function removeChatFile(userId: string, id: string, tokenWorkspaceId?: string) {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const row = (
      await client.query<FileRow>(
        `SELECT ${chatFileColumns} FROM chat_attachments WHERE id=$1 AND "userId"=$2 AND "usedAt" IS NULL FOR UPDATE`,
        [id, userId],
      )
    ).rows[0]
    if (row) {
      const workspace = await authorizeFileScope(userId, fileScope(row), client)
      if (tokenWorkspaceId && workspace !== tokenWorkspaceId) throw new ChatFileError('notFound')
      await client.query('UPDATE chat_attachments SET "removedAt"=now() WHERE id=$1 AND "usedAt" IS NULL', [
        id,
      ])
      await workspaceListChanged(client, workspace, ['workspace_settings'])
      // A removed draft is cleaned up once its upload grant expires (#1371).
      armDueTimerAfterCommit(client, 'account-deletions')
    }
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

/** Only ready, same-chat, caller-owned files can become part of a new submission. */
export async function validateChatFiles(
  userId: string,
  scope: ChatFileScope,
  text: string,
  executor?: PoolClient,
) {
  return validateChatFileIds(userId, scope, splitChatFiles(text).files.map(ref => ref.id), { executor })
}

export async function validateChatFileIds(
  userId: string,
  scope: ChatFileScope,
  ids: readonly string[],
  { executor, workspaceId: expectedWorkspaceId }: { executor?: PoolClient; workspaceId?: string } = {},
) {
  if (!ids.length) return
  if (ids.length > CHAT_FILE_MAX_COUNT) throw new ChatFileError('tooMany')
  const client = executor ?? (await pool.connect())
  try {
    if (!executor) await client.query('BEGIN')
    const workspaceId = await authorizeFileScope(userId, scope, client)
    if (expectedWorkspaceId && workspaceId !== expectedWorkspaceId) throw new ChatFileError('notFound')
    const files = (
      await client.query<FileRow>(
        `SELECT ${chatFileColumns} FROM chat_attachments WHERE id=ANY($1::uuid[]) AND "userId"=$2 AND state='ready' AND "removedAt" IS NULL ORDER BY id FOR UPDATE`,
        [ids, userId],
      )
    ).rows
    if (files.length !== ids.length) throw new ChatFileError('notFound')
    let textSize = 0
    for (const file of files) {
      const actual = fileScope(file)
      let same = actual.kind === scope.kind && actual.id === scope.id
      if (!same && actual.kind === 'thread' && scope.kind === 'thread')
        same = Boolean(
          (await readRunChain(client, userId, scope.id))?.attempts.some(
            (attempt) => attempt.runId === actual.id,
          ),
        )
      if (file.userId !== userId || !same) throw new ChatFileError('notFound')
      textSize += file.textContent?.length ?? 0
    }
    if (textSize > CHAT_FILE_MAX_TEXT) throw new ChatFileError('tooLong')
    await client.query(
      'UPDATE chat_attachments SET "usedAt"=coalesce("usedAt",now()) WHERE "userId"=$1 AND id=ANY($2::uuid[])',
      [userId, ids],
    )
    const newlySentLarge = files.filter(file => file.size > LARGE_CHAT_ATTACHMENT_BYTES && !file.usedAt)
    if (newlySentLarge.length) {
      const { largeAttachmentRetentionDays } = await readStoragePolicy(client, workspaceId)
      await client.query('SELECT mikka_storage_schedule_attachments($1,$2,$3)',
        [workspaceId, newlySentLarge.map(file => file.id), largeAttachmentRetentionDays])
      armDueTimerAfterCommit(client, 'account-deletions')
    }
    if (!executor) await client.query('COMMIT')
  } catch (error) {
    if (!executor) await client.query('ROLLBACK')
    throw error
  } finally {
    if (!executor) client.release()
  }
}

async function expireWorkspaceAttachments(client: PoolClient) {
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

/** Bounded cleanup of cancelled/abandoned uploads, expired PUT grants, expired inline task files and deleted-chat objects. */
export async function cleanupChatFiles() {
  // Removing an inline task file queues its object below, in the same pass.
  const taskInlineFiles = await (await import('@/lib/task-attachments/store')).cleanupTaskInlineFiles()
  const availableDraft = chatStorageCleanupOwner('chat_attachments')
  const availableRetirement = chatStorageCleanupOwner('chat_attachment_retirements')
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query(
      `DELETE FROM chat_attachments WHERE id IN (SELECT id FROM chat_attachments WHERE "usedAt" IS NULL AND ("removedAt" IS NOT NULL OR "createdAt"<now()-interval '1 day') AND ("uploadExpiresAt" IS NULL OR "uploadExpiresAt"<now()) AND ${availableDraft} LIMIT 50 FOR UPDATE SKIP LOCKED)`,
    )
    await client.query(
      `INSERT INTO chat_attachment_retirements("storageKey","userId") SELECT "uploadKey","userId" FROM chat_attachments WHERE "uploadKey" IS NOT NULL AND "uploadExpiresAt"<now() AND ${availableDraft} ON CONFLICT DO NOTHING`,
    )
    await client.query(
      `UPDATE chat_attachments SET "uploadKey"=NULL,"uploadExpiresAt"=NULL WHERE "uploadExpiresAt"<now() AND ${availableDraft}`,
    )
    await expireWorkspaceAttachments(client)
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
  const retired = (
    await pool.query<{ storageKey: string }>(
      `SELECT "storageKey" FROM chat_attachment_retirements WHERE "notBefore"<=now() AND ${availableRetirement} ORDER BY "notBefore" LIMIT 50`,
    )
  ).rows
  let removed = 0
  for (const row of retired) {
    try {
      await deleteArtifactObject(row.storageKey)
      await pool.query('DELETE FROM chat_attachment_retirements WHERE "storageKey"=$1', [row.storageKey])
      removed++
    } catch {
      /* Durable queue retains failed deletes. */
    }
  }
  return { retired: removed, taskInlineFiles }
}

type UserContent = Extract<UserModelMessage['content'], unknown[]>
export async function chatFileContent(
  userId: string,
  scope: ChatFileScope,
  text: string,
): Promise<UserContent> {
  const parsed = splitChatFiles(text)
  if (!parsed.files.length) return [{ type: 'text', text }]
  const parts: UserContent = [{ type: 'text', text: parsed.text }]
  let budget = 0
  for (const ref of parsed.files) {
    const file = await readChatFile(userId, ref.id)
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
      const bytes = await chatFileBytes(file)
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
      const bytes = await chatFileBytes(file)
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

export async function chatFileDownloadUrl(
  file: Pick<FileRow, 'storageKey' | 'mediaType' | 'name'>,
  download = true,
): Promise<string | null> {
  if (!file.storageKey) return null
  if (artifactStorage() !== 'r2') return null
  return presignArtifactGet(
    file.storageKey,
    file.mediaType,
    chatFileContentDisposition(file.name, file.mediaType, download),
  )
}

/** Non-inline browser downloads use the authenticated route with its security headers. */
export function chatFileBrowserDownloadUrl(file: Pick<FileRow, 'storageKey' | 'mediaType' | 'name'>, download = true) {
  return isChatInlineMediaType(file.mediaType) ? chatFileDownloadUrl(file, download) : null
}

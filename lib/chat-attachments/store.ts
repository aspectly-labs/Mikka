import 'server-only'
import { createHash } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { and, desc, eq, getTableName, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import {
  CHAT_FILE_BUFFERED_MAX_BYTES, CHAT_FILE_CHUNK_BYTES, CHAT_FILE_MAX_COUNT, CHAT_FILE_MAX_TEXT,
  chatFileContentDisposition, chatFileScopeSchema, isChatInlineMediaType, splitChatFiles, type ChatFileScope,
} from '@mikka/protocol/chat-attachments'
import { db, pool } from '@/lib/db'
import { correlatedColumn } from '@/lib/db/correlated-column'
import { agentRuns, bots, threads } from '@/lib/db/schema'
import { LARGE_CHAT_ATTACHMENT_BYTES } from '@/lib/billing/resource-plan'
import { readStoragePolicy, storageTransaction } from '@/lib/workspace-storage/quota'
import { workspaceListChanged } from '@/lib/live/lists'
import { chatStorageCleanupOwner } from '@/lib/account-deletions-due'
import { armDueTimerAfterCommit } from '@/lib/due-timer'
import { workspacePool } from '@/lib/workspace-db'
import {
  artifactStorage, canDirectUploadArtifactFromBrowser, copyArtifactObject, deleteArtifactObject,
  getArtifactObjectStream, headArtifactObject, ObjectStorageReadError, presignArtifactGet, presignArtifactPut, putArtifactObject,
} from '@/lib/artifacts/storage'
import { chatAttachmentStorageEtag } from './storage-version'
import { readRunChain } from '@/lib/threads/read'
import { boundedChatFileBytes, ChatFileError } from './extract'
import { buildChatFileContent, chatFileExpired, expireWorkspaceAttachments, fileScope, type FileRow } from './content'
import { safeErrorSummary } from '@/lib/primitives/cleanup'
import { querySql } from '@/lib/primitives/pg-sql'
import { chatAttachments as attachment } from './table'

export {
  artifactStorage, canDirectUploadArtifactFromBrowser, chatFileExpired, copyArtifactObject, deleteArtifactObject,
  fileScope, getArtifactObjectStream, headArtifactObject, ObjectStorageReadError, presignArtifactPut, putArtifactObject,
  type FileRow,
}

const scopeFields = {
  botId: attachment.botId, conversationId: attachment.conversationId, runId: attachment.runId,
}
const draftFields = {
  ...scopeFields, size: attachment.size, state: attachment.state, uploadKey: attachment.uploadKey,
  uploadExpiresAt: attachment.uploadExpiresAt, removedAt: attachment.removedAt,
}
const ownedFile = (userId: string, id: string) => and(eq(attachment.id, id), eq(attachment.userId, userId))

/** Live membership/ownership is checked at upload, completion and every read. */
export async function authorizeFileScope(
  userId: string,
  scope: ChatFileScope,
  database: Pick<PoolClient, 'query'> = pool,
  expectedWorkspaceId?: string,
): Promise<string> {
  const { kind, id } = chatFileScopeSchema.parse(scope)
  let threadWorkspace: string | undefined
  if (kind === 'thread') {
    const run = (
      await querySql<{ workspaceId: string | null; bindingWorkspace: string | null; issueId: string | null }>(
        database,
        sql`SELECT b."workspaceId",c."workspaceId" AS "bindingWorkspace",r."issueId" FROM ${agentRuns} r LEFT JOIN ${bots} b ON b.id=r."botId" LEFT JOIN computer_run_bindings c ON c."runId"=r.id WHERE r.id=${id} AND r."userId"=${userId}`,
      )
    ).rows[0]
    if (!run) throw new ChatFileError('notFound')
    const persisted = db.select({ workspaceId: agentRuns.workspaceId }).from(agentRuns)
      .where(and(eq(agentRuns.id, id), eq(agentRuns.userId, userId))).toSQL()
    const { rows: [storedScope] } = await database.query<{ workspaceId: string | null }>(persisted.sql, persisted.params)
    if (!storedScope) throw new ChatFileError('notFound')
    const task = run.issueId
      ? (await workspacePool.query<{ workspaceId: string }>('SELECT "workspaceId" FROM mikka_team_issues WHERE "issueId"=$1', [run.issueId])).rows[0]?.workspaceId
      : undefined
    const named = [...new Set([storedScope.workspaceId, run.workspaceId, run.bindingWorkspace, task].filter((value): value is string => Boolean(value)))]
    if (named.length > 1) throw new ChatFileError('notFound')
    threadWorkspace = named[0] ?? (
      await workspacePool.query<{ id: string }>(
        'SELECT id FROM mikka_workspaces WHERE "userId"=$1 AND kind=\'personal\' ORDER BY "createdAt",id LIMIT 1',
        [userId],
      )
    ).rows[0]?.id
  }
  const result =
    kind === 'bot'
      ? await querySql<{ workspaceId: string }>(database, sql`SELECT "workspaceId" FROM ${bots} WHERE id=${id} AND "ownerId"=${userId}`)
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
  if (!active.rowCount || (expectedWorkspaceId && workspace !== expectedWorkspaceId)) throw new ChatFileError('notFound')
  return workspace
}

export async function assertChatFileDraftCapacity(client: PoolClient, userId: string) {
  const count = await querySql<{ n: number }>(
    client,
    sql`SELECT count(*)::int AS n FROM ${attachment} WHERE "userId"=${userId} AND "usedAt" IS NULL AND "removedAt" IS NULL AND "createdAt">now()-interval '1 day'`,
  )
  if (count.rows[0]!.n >= 100) throw new ChatFileError('tooMany')
}

export async function insertChatFileDraft(client: PoolClient, draft: {
  foremanDraft?: { id: string; threadId?: string }
  id: string; userId: string; scope: ChatFileScope; name: string; mediaType: string; size: number; uploadKey: string | null; expiresAt: Date
}) {
  const { id, userId, scope, name, mediaType, size, uploadKey, expiresAt } = draft
  await drizzle(client).insert(attachment).values({
    id, userId, name, mediaType: mediaType.slice(0, 100), size, uploadKey, uploadExpiresAt: expiresAt,
    botId: scope.kind === 'bot' ? scope.id : null,
    conversationId: scope.kind === 'group' ? scope.id : null,
    runId: scope.kind === 'thread' ? scope.id : null,
    foremanDraftId: draft.foremanDraft?.id, foremanThreadId: draft.foremanDraft?.threadId,
  })
}

export async function readSentBotChatFiles(database: Pool, input: { ownerId: string; workspaceId: string; botId: string }) {
  return drizzle(database).select({
    id: attachment.id, name: attachment.name, mediaType: attachment.mediaType,
    size: attachment.size, createdAt: attachment.createdAt,
  }).from(attachment).where(and(
    eq(attachment.workspaceId, input.workspaceId), eq(attachment.userId, input.ownerId), eq(attachment.botId, input.botId),
    or(
      isNull(attachment.foremanDraftId),
      sql`exists (select 1 from ${threads} t where t.id=${correlatedColumn(attachment.foremanThreadId)} and t.kind='bot_home' and t.owner_id=${input.ownerId} and t.workspace_id=${input.workspaceId} and t.bot_id=${input.botId} and t.archived_at is null)`,
    ),
    eq(attachment.state, 'ready'), isNull(attachment.removedAt), isNotNull(attachment.usedAt),
  )).orderBy(desc(attachment.createdAt), attachment.id).limit(200)
}

/** Same-origin parts stay below the platform's body limit; each accepted offset is immutable on retry. */
export async function uploadChatFilePart(
  userId: string,
  id: string,
  part: number,
  bytes: Uint8Array,
  tokenWorkspaceId?: string,
) {
  if (!Number.isSafeInteger(part) || part < 0 || part >= Math.ceil(CHAT_FILE_BUFFERED_MAX_BYTES / CHAT_FILE_CHUNK_BYTES))
    throw new ChatFileError('unreadable')
  return storageTransaction(pool, async client => {
    const [row] = await drizzle(client).select({
      ...draftFields, received: sql<number>`coalesce(octet_length("inlineData"), 0)`,
    }).from(attachment).where(ownedFile(userId, id)).for('update')
    if (!row || row.removedAt || row.state !== 'uploading' || row.uploadKey || !row.uploadExpiresAt || row.uploadExpiresAt.getTime() < Date.now())
      throw new ChatFileError('notFound')
    await authorizeFileScope(userId, fileScope(row), client, tokenWorkspaceId)
    await client.query('SELECT mikka_account_assert_writable($1)', [userId])
    const offset = part * CHAT_FILE_CHUNK_BYTES
    const expected = Math.min(CHAT_FILE_CHUNK_BYTES, row.size - offset)
    if (expected <= 0 || bytes.length !== expected || offset > row.received)
      throw new ChatFileError('unreadable')
    if (offset < row.received) {
      const same = (
        await querySql<{ same: boolean }>(
          client,
          sql`SELECT substring("inlineData" FROM ${offset + 1} FOR ${bytes.length})=${Buffer.from(bytes)}::bytea AS same FROM ${attachment} WHERE id=${id}`,
        )
      ).rows[0]?.same
      if (!same) throw new ChatFileError('unreadable')
    } else {
      await querySql(
        client,
        sql`UPDATE ${attachment} SET "inlineData"=coalesce("inlineData",''::bytea)||${Buffer.from(bytes)}::bytea WHERE id=${id}`,
      )
    }
    return { received: Math.max(row.received, offset + bytes.length) }
  })
}

export async function lockChatFileForCompletion(
  client: PoolClient,
  userId: string,
  id: string,
  tokenWorkspaceId?: string,
) {
  const [row] = await drizzle(client).select({
    ...draftFields, id: attachment.id, name: attachment.name, mediaType: attachment.mediaType,
    storageKey: attachment.storageKey,
    inlineData: sql<Buffer | null>`CASE WHEN ${attachment.state}='uploading'
      AND ${attachment.uploadKey} IS NULL AND ${attachment.removedAt} IS NULL THEN "inlineData" END`,
  }).from(attachment).where(ownedFile(userId, id)).for('update')
  if (!row || row.removedAt) throw new ChatFileError('notFound')
  const workspaceId = await authorizeFileScope(userId, fileScope(row), client, tokenWorkspaceId)
  await client.query('SELECT mikka_account_assert_writable($1)', [userId])
  if (row.state !== 'ready' && (!row.uploadExpiresAt || row.uploadExpiresAt.getTime() < Date.now()))
    throw new ChatFileError('unavailable')
  return { row, workspaceId }
}

export async function updateChatFileDraftKey(client: PoolClient, id: string, key: string | null) {
  await drizzle(client).update(attachment).set({ storageKey: key }).where(eq(attachment.id, id))
}

export async function publishChatFileDraft(client: PoolClient, id: string, userId: string, content: {
  hash: string | null; key: string | null; inlineData: Buffer | null; text: string | null; mediaType: string
}) {
  const { hash, key, inlineData, text, mediaType } = content
  await querySql(
    client,
    sql`UPDATE ${attachment} SET state='ready',sha256=${hash},"storageKey"=${key},"inlineData"=${inlineData},"textContent"=${text},"mediaType"=${mediaType} WHERE id=${id} AND "userId"=${userId}`,
  )
}

export async function readChatFile(userId: string, id: string): Promise<FileRow> {
  let row = (
    await querySql<FileRow>(
      pool,
      sql`SELECT id,"userId","botId","conversationId","runId",name,"mediaType",size,state,sha256,"storageKey","uploadKey","inlineData","textContent","usedAt","uploadExpiresAt","removedAt"
       FROM ${attachment} WHERE id=${id} AND state='ready' AND "removedAt" IS NULL`,
    )
  ).rows[0]
  row ??= (await pool.query<FileRow>('SELECT * FROM mikka_storage_removed_sent_attachment($1)', [id])).rows[0]
  if (!row || (row.userId !== userId && (!row.conversationId || !row.usedAt)))
    throw new ChatFileError('notFound')
  await authorizeFileScope(userId, fileScope(row))
  return row
}

export async function chatFileBytes(file: FileRow): Promise<Uint8Array> {
  if (chatFileExpired(file)) throw new ChatFileError('expired')
  const bytes = file.inlineData ?? (file.storageKey
    ? await boundedChatFileBytes(
        await getArtifactObjectStream(file.storageKey, AbortSignal.timeout(60_000), undefined, chatAttachmentStorageEtag(file.storageKey)),
        file.size,
      )
    : null)
  if (!bytes || bytes.length !== file.size || (file.sha256 !== null && createHash('sha256').update(bytes).digest('hex') !== file.sha256))
    throw new ChatFileError('unreadable')
  return bytes
}

export async function chatFileDownloadBody(file: FileRow, signal: AbortSignal) {
  return file.storageKey
    ? getArtifactObjectStream(file.storageKey, signal, undefined, chatAttachmentStorageEtag(file.storageKey))
    : new Uint8Array(await chatFileBytes(file))
}

export async function removeChatFile(userId: string, id: string, tokenWorkspaceId?: string) {
  await storageTransaction(pool, async client => {
    const [row] = await drizzle(client).select(scopeFields).from(attachment)
      .where(and(ownedFile(userId, id), isNull(attachment.usedAt))).for('update')
    if (!row) return
    const workspace = await authorizeFileScope(userId, fileScope(row), client, tokenWorkspaceId)
    await drizzle(client).update(attachment).set({ removedAt: sql`now()` }).where(and(eq(attachment.id, id), isNull(attachment.usedAt)))
    await workspaceListChanged(client, workspace, ['workspace_settings'])
    // A removed draft is cleaned up once its upload grant expires (#1371).
    armDueTimerAfterCommit(client, 'account-deletions')
  })
}

/** Only ready, same-chat, caller-owned files can become part of a new submission. */
export async function validateChatFiles(userId: string, scope: ChatFileScope, text: string, executor?: PoolClient) {
  return validateChatFileIds(userId, scope, splitChatFiles(text).files.map(ref => ref.id), { executor })
}

export async function validateChatFileIds(
  userId: string,
  scope: ChatFileScope,
  ids: readonly string[],
  { executor, workspaceId: expectedWorkspaceId, foreman }: {
    executor?: PoolClient
    workspaceId?: string
    foreman?: { draftId: string; threadId: string; reply: boolean; names: ReadonlyMap<string, string> }
  } = {},
) {
  if (!ids.length) return
  if (ids.length > CHAT_FILE_MAX_COUNT) throw new ChatFileError('tooMany')
  const run = async (client: PoolClient) => {
    const workspaceId = await authorizeFileScope(userId, scope, client, expectedWorkspaceId)
    const files = await drizzle(client).select({
      name: attachment.name, workspaceId: attachment.workspaceId,
      draftId: attachment.foremanDraftId, threadId: attachment.foremanThreadId,
      ...scopeFields, id: attachment.id, userId: attachment.userId, usedAt: attachment.usedAt,
      size: attachment.size, textContent: attachment.textContent,
    }).from(attachment).where(and(
      inArray(attachment.id, [...ids]), eq(attachment.userId, userId),
      eq(attachment.state, 'ready'), isNull(attachment.removedAt),
    )).orderBy(attachment.id).for('update')
    if (files.length !== ids.length) throw new ChatFileError('notFound')
    let textSize = 0
    for (const file of files) {
      if (file.draftId !== (foreman?.draftId ?? null)) throw new ChatFileError('notFound')
      if (foreman && (file.usedAt || file.workspaceId !== workspaceId || file.name !== foreman.names.get(file.id) ||
          file.threadId !== (foreman.reply ? foreman.threadId : null))) throw new ChatFileError('notFound')
      const actual = fileScope(file)
      let same = actual.kind === scope.kind && actual.id === scope.id
      if (!same && actual.kind === 'thread' && scope.kind === 'thread')
        same = Boolean((await readRunChain(client, userId, scope.id))?.attempts.some((attempt) => attempt.runId === actual.id))
      if (file.userId !== userId || !same) throw new ChatFileError('notFound')
      textSize += file.textContent?.length ?? 0
    }
    if (textSize > CHAT_FILE_MAX_TEXT) throw new ChatFileError('tooLong')
    await drizzle(client).update(attachment).set({
      usedAt: sql`coalesce(${attachment.usedAt}, now())`, foremanThreadId: foreman?.threadId ?? null,
    }).where(and(eq(attachment.userId, userId), inArray(attachment.id, [...ids])))
    const newlySentLarge = files.filter(file => file.size > LARGE_CHAT_ATTACHMENT_BYTES && !file.usedAt)
    if (newlySentLarge.length) {
      const { largeAttachmentRetentionDays } = await readStoragePolicy(client, workspaceId)
      await client.query('SELECT mikka_storage_schedule_attachments($1,$2,$3)', [workspaceId, newlySentLarge.map(file => file.id), largeAttachmentRetentionDays])
      armDueTimerAfterCommit(client, 'account-deletions')
    }
  }
  await (executor ? run(executor) : storageTransaction(pool, run))
}

/** Bounded cleanup of cancelled/abandoned uploads, expired PUT grants, expired inline task files and deleted-chat objects. */
export async function cleanupChatFiles() {
  // Removing an inline task file queues its object below, in the same pass.
  const taskInlineFiles = await (await import('@/lib/task-attachments/store')).cleanupTaskInlineFiles()
  const availableDraft = sql.raw(chatStorageCleanupOwner(getTableName(attachment)))
  const availableRetirement = chatStorageCleanupOwner('chat_attachment_retirements')
  await storageTransaction(pool, async client => {
    await querySql(
      client,
      sql`DELETE FROM ${attachment} WHERE id IN (SELECT id FROM ${attachment} WHERE "usedAt" IS NULL AND ("removedAt" IS NOT NULL OR "createdAt"<now()-interval '1 day') AND ("uploadExpiresAt" IS NULL OR "uploadExpiresAt"<now()) AND ${availableDraft} LIMIT 50 FOR UPDATE SKIP LOCKED)`,
    )
    await querySql(
      client,
      sql`INSERT INTO chat_attachment_retirements("storageKey","userId") SELECT "uploadKey","userId" FROM ${attachment} WHERE "uploadKey" IS NOT NULL AND "uploadExpiresAt"<now() AND ${availableDraft} ON CONFLICT DO NOTHING`,
    )
    await querySql(
      client,
      sql`UPDATE ${attachment} SET "uploadKey"=NULL,"uploadExpiresAt"=NULL WHERE "uploadExpiresAt"<now() AND ${availableDraft}`,
    )
    await expireWorkspaceAttachments(client)
  })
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
    } catch (error) {
      // Durable chat_attachment_retirements queue retains failed R2 object deletes for retry.
      console.warn('[chat-attachments] Failed to delete retired object; retaining in retirement queue', safeErrorSummary(error))
    }
  }
  return { retired: removed, taskInlineFiles }
}

export async function chatFileContent(userId: string, scope: ChatFileScope, text: string) {
  return buildChatFileContent(userId, scope, text, readChatFile, chatFileBytes)
}

export async function chatFileDownloadUrl(file: Pick<FileRow, 'storageKey' | 'mediaType' | 'name'>, download = true): Promise<string | null> {
  if (!file.storageKey || artifactStorage() !== 'r2') return null
  return presignArtifactGet(file.storageKey, file.mediaType, chatFileContentDisposition(file.name, file.mediaType, download))
}

/** Non-inline browser downloads use the authenticated route with its security headers. */
export function chatFileBrowserDownloadUrl(file: Pick<FileRow, 'storageKey' | 'mediaType' | 'name'>, download = true) {
  return isChatInlineMediaType(file.mediaType) ? chatFileDownloadUrl(file, download) : null
}

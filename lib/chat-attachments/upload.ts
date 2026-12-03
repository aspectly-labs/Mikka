import 'server-only'
import { createHash, randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import {
  CHAT_FILE_BUFFERED_MAX_BYTES,
  CHAT_FILE_CHUNK_BYTES,
  CHAT_FILE_MAX_TEXT,
  CHAT_FILE_UPLOAD_GRANT_SECONDS,
  supportedChatFile,
  type ChatFile,
  type ChatFileScope,
} from '@mikka/protocol/chat-attachments'
import {
  artifactStorage,
  canDirectUploadArtifactFromBrowser,
  copyArtifactObject,
  deleteArtifactObject,
  getArtifactObjectStream,
  headArtifactObject,
  ObjectStorageReadError,
  presignArtifactPut,
  putArtifactObject,
} from '@/lib/artifacts/storage'
import { pool } from '@/lib/db'
import { armDueTimerSoon } from '@/lib/due-timer'
import { workspaceListChanged } from '@/lib/live/lists'
import { lockWorkspaceStorage, readStoragePolicy, reserveWorkspaceUpload, storageTransaction } from '@/lib/workspace-storage/quota'
import {
  binaryChatFileMediaType,
  boundedChatFileBytes,
  ChatFileError,
  checkChatFileSize,
  extractChatFile,
  needsChatFileExtraction,
} from './extract'
import { authorizeFileScope, chatFileColumns, fileScope, type FileRow } from './store'

const publicFile = ({ id, name, size, mediaType }: ChatFile): ChatFile => ({ id, name, size, mediaType })

export async function beginChatFile(
  userId: string,
  scope: ChatFileScope,
  input: { name: string; size: number; mediaType: string },
  allowDirect = true,
) {
  const workspaceId = await authorizeFileScope(userId, scope)
  const name =
    [...input.name]
      .filter((char) => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127)
      .join('')
      .split(/[\\/]/)
      .at(-1)
      ?.trim() ?? ''
  if (!name || name.length > 255 || !supportedChatFile(name, input.mediaType))
    throw new ChatFileError('unsupported')
  checkChatFileSize(name, input.mediaType, input.size)
  const direct = artifactStorage() === 'r2' && allowDirect && canDirectUploadArtifactFromBrowser()
  if (!direct && input.size > CHAT_FILE_BUFFERED_MAX_BYTES) throw new ChatFileError('tooLarge')
  const id = randomUUID()
  const uploadKey = direct ? `chat-uploads/${userId}/${id}` : null
  const expiresAt = new Date(Date.now() + (direct ? CHAT_FILE_UPLOAD_GRANT_SECONDS : 24 * 60 * 60) * 1000)
  const grant = uploadKey
    ? await presignArtifactPut(uploadKey, 'application/octet-stream', CHAT_FILE_UPLOAD_GRANT_SECONDS, input.size)
    : null
  const policy = await readStoragePolicy(pool, workspaceId)
  await storageTransaction(pool, async client => {
    await lockWorkspaceStorage(client, workspaceId)
    const count = await client.query(
      `SELECT count(*)::int AS n FROM chat_attachments WHERE "userId"=$1 AND "usedAt" IS NULL AND "removedAt" IS NULL AND "createdAt">now()-interval '1 day'`,
      [userId],
    )
    if (count.rows[0].n >= 100) throw new ChatFileError('tooMany')
    await reserveWorkspaceUpload(client, workspaceId, input.size, 'attachment', policy)
    await client.query(
      `INSERT INTO chat_attachments(id,"userId","botId","conversationId","runId",name,"mediaType",size,"uploadKey","uploadExpiresAt") VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        id,
        userId,
        scope.kind === 'bot' ? scope.id : null,
        scope.kind === 'group' ? scope.id : null,
        scope.kind === 'thread' ? scope.id : null,
        name,
        input.mediaType.slice(0, 100),
        input.size,
        uploadKey,
        expiresAt,
      ],
    )
    await client.query('SELECT mikka_storage_attribute_attachment($1,$2)', [id, workspaceId])
    await workspaceListChanged(client, workspaceId, ['workspace_settings'])
  })
  // The existing timer retires replayable staging keys once the grant expires.
  armDueTimerSoon('account-deletions')
  return grant ? { id, uploadUrl: grant.url, headers: grant.headers } : { id, chunkSize: CHAT_FILE_CHUNK_BYTES }
}

/** Same-origin parts stay below the platform's body limit; each accepted offset is immutable on retry. */
export async function uploadChatFilePart(
  userId: string,
  id: string,
  part: number,
  bytes: Uint8Array,
  tokenWorkspaceId?: string,
) {
  if (
    !Number.isSafeInteger(part) ||
    part < 0 ||
    part >= Math.ceil(CHAT_FILE_BUFFERED_MAX_BYTES / CHAT_FILE_CHUNK_BYTES)
  )
    throw new ChatFileError('unreadable')
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const row = (
      await client.query<FileRow & { received: number }>(
        `SELECT ${chatFileColumns.replace('"inlineData",', '')},coalesce(octet_length("inlineData"),0) AS received FROM chat_attachments WHERE id=$1 AND "userId"=$2 FOR UPDATE`,
        [id, userId],
      )
    ).rows[0]
    if (
      !row ||
      row.removedAt ||
      row.state !== 'uploading' ||
      row.uploadKey ||
      !row.uploadExpiresAt ||
      row.uploadExpiresAt.getTime() < Date.now()
    )
      throw new ChatFileError('notFound')
    const workspace = await authorizeFileScope(userId, fileScope(row), client)
    if (tokenWorkspaceId && workspace !== tokenWorkspaceId) throw new ChatFileError('notFound')
    await client.query('SELECT mikka_account_assert_writable($1)', [userId])
    const offset = part * CHAT_FILE_CHUNK_BYTES
    const expected = Math.min(CHAT_FILE_CHUNK_BYTES, row.size - offset)
    if (expected <= 0 || bytes.length !== expected || offset > row.received)
      throw new ChatFileError('unreadable')
    if (offset < row.received) {
      const same = (
        await client.query<{ same: boolean }>(
          'SELECT substring("inlineData" FROM $2 FOR $3)=$4::bytea AS same FROM chat_attachments WHERE id=$1',
          [id, offset + 1, bytes.length, Buffer.from(bytes)],
        )
      ).rows[0]?.same
      if (!same) throw new ChatFileError('unreadable')
    } else {
      await client.query(
        'UPDATE chat_attachments SET "inlineData"=coalesce("inlineData",\'\'::bytea)||$2::bytea WHERE id=$1',
        [id, Buffer.from(bytes)],
      )
    }
    await client.query('COMMIT')
    return { received: Math.max(row.received, offset + bytes.length) }
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

async function lockChatFileForCompletion(
  client: PoolClient,
  userId: string,
  id: string,
  tokenWorkspaceId?: string,
) {
  const row = (
    await client.query<FileRow>(
      `SELECT ${chatFileColumns} FROM chat_attachments WHERE id=$1 AND "userId"=$2 FOR UPDATE`,
      [id, userId],
    )
  ).rows[0]
  if (!row || row.removedAt) throw new ChatFileError('notFound')
  const workspaceId = await authorizeFileScope(userId, fileScope(row), client)
  if (tokenWorkspaceId && workspaceId !== tokenWorkspaceId) throw new ChatFileError('notFound')
  await client.query('SELECT mikka_account_assert_writable($1)', [userId])
  if (row.state !== 'ready' && (!row.uploadExpiresAt || row.uploadExpiresAt.getTime() < Date.now()))
    throw new ChatFileError('unavailable')
  return { row, workspaceId }
}

/** Freeze the uploaded object under a new immutable key before making it readable. */
export async function completeChatFile(
  userId: string,
  id: string,
  inline?: Uint8Array,
  tokenWorkspaceId?: string,
): Promise<ChatFile> {
  const client = await pool.connect()
  let stage = 'read'
  try {
    await client.query('BEGIN')
    let { row, workspaceId } = await lockChatFileForCompletion(client, userId, id, tokenWorkspaceId)
    if (row.state === 'ready') {
      await client.query('COMMIT')
      return publicFile(row)
    }
    const stagingKey = row.uploadKey
    if (stagingKey && inline) throw new ChatFileError('unreadable')
    const head = stagingKey ? await headArtifactObject(stagingKey) : null
    if (stagingKey && (!head?.etag || head.size !== row.size)) {
      if (head) await deleteArtifactObject(stagingKey, AbortSignal.timeout(10_000))
      throw new ChatFileError('unreadable')
    }
    const copy = stagingKey && !needsChatFileExtraction(row.name, row.mediaType, row.size)
    const bytes = copy ? null : stagingKey
      ? await boundedChatFileBytes(
          await getArtifactObjectStream(stagingKey, AbortSignal.timeout(60_000), undefined, head!.etag!),
          row.size,
        )
      : inline ?? row.inlineData
    if (!copy && bytes?.length !== row.size) throw new ChatFileError('unreadable')
    const hash = bytes ? createHash('sha256').update(bytes).digest('hex') : null
    // Put and copy retries use the same owned key for the same content version.
    const stagedVersion = head?.etag?.match(/^"([a-f0-9]{32})"$/)?.[1]
    if (copy && !stagedVersion) throw new ChatFileError('unreadable')
    const version = hash ?? `etag-${stagedVersion}`
    const key = artifactStorage() === 'r2' ? `chat-files/${userId}/${id}/${version}` : null
    if (key !== row.storageKey) {
      // Keep the final object discoverable to the existing draft/account cleanup trigger,
      // including when the process disappears after PUT but before the ready row commits.
      // An earlier unpublished attempt used a different body; only its locked draft owns it.
      if (row.storageKey) await deleteArtifactObject(row.storageKey)
      await client.query('UPDATE chat_attachments SET "storageKey"=$2 WHERE id=$1', [id, key])
      await client.query('COMMIT')
      await client.query('BEGIN')
      const fresh = await lockChatFileForCompletion(client, userId, id, tokenWorkspaceId)
      row = fresh.row
      workspaceId = fresh.workspaceId
      if (row.state === 'ready') {
        await client.query('COMMIT')
        return publicFile(row)
      }
      if (row.storageKey !== key) throw new ChatFileError('unavailable')
    }
    stage = 'extract'
    const extracted = bytes
      ? await extractChatFile(row.name, row.mediaType, bytes)
      : { mediaType: binaryChatFileMediaType(row.name), text: null }
    let { text } = extracted
    const { mediaType } = extracted
    if (bytes && mediaType.startsWith('audio/')) {
      stage = 'transcribe'
      const { transcribeChatAudio } = await import('./transcribe')
      text = await transcribeChatAudio(userId, workspaceId, bytes, client)
      if (text.length > CHAT_FILE_MAX_TEXT) throw new ChatFileError('tooLong')
    }
    stage = 'store'
    if (key && bytes) await putArtifactObject(key, new Uint8Array(bytes), mediaType)
    if (copy && key) {
      const copiedEtag = await copyArtifactObject(stagingKey, key, mediaType, head!.etag!, AbortSignal.timeout(60_000))
      if (copiedEtag !== head!.etag) throw new ChatFileError('unreadable')
    }
    stage = 'commit'
    await client.query(
      `UPDATE chat_attachments SET state='ready',sha256=$3,"storageKey"=$4,"inlineData"=$5,"textContent"=$6,"mediaType"=$7 WHERE id=$1 AND "userId"=$2`,
      [id, userId, hash, key, key || !bytes ? null : Buffer.from(bytes), text, mediaType],
    )
    await client.query('COMMIT')
    // Retain the staging key in the row: a holder can PUT again until expiry.
    if (stagingKey) await deleteArtifactObject(stagingKey, AbortSignal.timeout(10_000)).catch(() => {})
    return publicFile({ ...row, mediaType })
  } catch (error) {
    if (error instanceof ObjectStorageReadError && (error.code === 404 || error.code === 412)) {
      await client.query('ROLLBACK')
      throw Object.assign(new ChatFileError('unreadable'), { cause: error })
    }
    if (!(error instanceof ChatFileError)) {
      // Do not log file names, contents, database details or signed storage URLs.
      const diagnostic = error as { name?: unknown; code?: unknown; cause?: { code?: unknown }; message?: unknown }
      const label = (value: unknown) => typeof value === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(value) ? value : undefined
      console.error('Chat attachment completion failed', {
        stage,
        name: label(diagnostic?.name),
        code: label(diagnostic?.code),
        causeCode: label(diagnostic?.cause?.code),
        storageStatus: typeof diagnostic?.message === 'string' ? /^R2 put failed: (\d{3})$/.exec(diagnostic.message)?.[1] : undefined,
      })
    }
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

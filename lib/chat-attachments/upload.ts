import 'server-only'
import { bestEffortCleanup } from '@/lib/primitives/cleanup'
import { createHash, randomUUID } from 'node:crypto'
import {
  CHAT_FILE_BUFFERED_MAX_BYTES,
  CHAT_FILE_CHUNK_BYTES,
  CHAT_FILE_MAX_TEXT,
  CHAT_FILE_UPLOAD_GRANT_SECONDS,
  supportedChatFile,
  type ChatFile,
  type ChatFileScope,
} from '@mikka/protocol/chat-attachments'
import { pool } from '@/lib/db'
import { armDueTimerSoon } from '@/lib/due-timer'
import { workspaceListChanged } from '@/lib/live/lists'
import { readThreadScope } from '@/lib/threads/thread-context'
import { lockWorkspaceStorage, readStoragePolicy, reserveWorkspaceUpload, storageTransaction } from '@/lib/workspace-storage/quota'
import {
  binaryChatFileMediaType,
  boundedChatFileBytes,
  ChatFileError,
  checkChatFileSize,
  extractChatFile,
  needsChatFileExtraction,
} from './extract'
import {
  artifactStorage,
  assertChatFileDraftCapacity,
  authorizeFileScope,
  canDirectUploadArtifactFromBrowser,
  copyArtifactObject,
  deleteArtifactObject,
  getArtifactObjectStream,
  headArtifactObject,
  insertChatFileDraft,
  lockChatFileForCompletion,
  ObjectStorageReadError,
  presignArtifactPut,
  publishChatFileDraft,
  putArtifactObject,
  updateChatFileDraftKey,
} from './store'

const publicFile = ({ id, name, size, mediaType }: ChatFile): ChatFile => ({ id, name, size, mediaType })

export async function beginChatFile(
  userId: string,
  scope: ChatFileScope,
  input: { name: string; size: number; mediaType: string; foremanDraft?: { id: string; threadId?: string } },
  allowDirect = true,
) {
  const workspaceId = await authorizeFileScope(userId, scope)
  if (input.foremanDraft) {
    if (scope.kind !== 'bot') throw new ChatFileError('notFound')
    if (input.foremanDraft.threadId) {
      const thread = await readThreadScope(pool, { ownerId: userId, workspaceId }, input.foremanDraft.threadId)
      if (!thread || thread.botId !== scope.id || thread.kind !== 'work') throw new ChatFileError('notFound')
    }
  }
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
    await assertChatFileDraftCapacity(client, userId)
    await reserveWorkspaceUpload(client, workspaceId, input.size, 'attachment', policy)
    await insertChatFileDraft(client, {
      id, userId, scope, foremanDraft: input.foremanDraft, name, mediaType: input.mediaType, size: input.size, uploadKey, expiresAt,
    })
    await client.query('SELECT mikka_storage_attribute_attachment($1,$2)', [id, workspaceId])
    await workspaceListChanged(client, workspaceId, ['workspace_settings'])
  })
  // The existing timer retires replayable staging keys once the grant expires.
  armDueTimerSoon('account-deletions')
  return grant ? { id, uploadUrl: grant.url, headers: grant.headers } : { id, chunkSize: CHAT_FILE_CHUNK_BYTES }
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
      await updateChatFileDraftKey(client, id, key)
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
    await publishChatFileDraft(client, id, userId, {
      hash, key, inlineData: key || !bytes ? null : Buffer.from(bytes), text, mediaType,
    })
    await client.query('COMMIT')
    // Retain the staging key in the row: a holder can PUT again until expiry.
    if (stagingKey) {
      const cleanupKey = stagingKey
      await bestEffortCleanup(
        'chat-attachments.upload.deleteStaging',
        () => deleteArtifactObject(cleanupKey, AbortSignal.timeout(10_000)),
      )
    }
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

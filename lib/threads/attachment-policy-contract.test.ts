import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildThreadAttachmentKey,
  MAX_ATTACHMENT_BYTES_DOCUMENT,
  MAX_ATTACHMENT_BYTES_IMAGE,
  MAX_ATTACHMENTS_PER_MESSAGE,
  THREAD_ATTACHMENT_KEY_PREFIX,
  validateThreadAttachment,
  validateThreadAttachmentBatch,
} from './attachment-policy-contract'

const SCOPE = { workspaceId: 'ws-1', threadId: 'thread-1' }

test('accepts valid scoped image and document attachments with no Task/Run coupling', () => {
  const png = validateThreadAttachment(SCOPE, {
    workspaceId: 'ws-1',
    threadId: 'thread-1',
    attachmentId: 'att-1',
    uploaderUserId: 'user-1',
    filename: 'architecture-diagram.png',
    mimeType: 'image/png',
    sizeBytes: 2048,
    sha256: 'a'.repeat(64),
  })
  assert.equal(png.ok, true)
  if (png.ok) {
    assert.equal(png.attachment.storageKey, `${THREAD_ATTACHMENT_KEY_PREFIX}ws-1:thread-1:att-1`)
    assert.equal(png.attachment.category, 'image')
    assert.equal(png.attachment.requiresTask, false)
    assert.equal(png.attachment.exposesRun, false)
  }

  const pdf = validateThreadAttachment(SCOPE, {
    workspaceId: 'ws-1',
    threadId: 'thread-1',
    attachmentId: 'att-2',
    uploaderUserId: 'user-1',
    filename: 'spec.pdf',
    mimeType: 'application/pdf',
    sizeBytes: MAX_ATTACHMENT_BYTES_DOCUMENT,
  })
  assert.equal(pdf.ok, true)
  if (pdf.ok) assert.equal(pdf.attachment.category, 'document')
})

test('blocks path traversal, dotfiles, executables, SVG/HTML, and double-extension masquerading', () => {
  const base = {
    workspaceId: 'ws-1',
    threadId: 'thread-1',
    attachmentId: 'att-x',
    uploaderUserId: 'user-1',
    mimeType: 'text/plain',
    sizeBytes: 128,
  }

  const traversal = validateThreadAttachment(SCOPE, { ...base, filename: '../secrets.txt' })
  assert.equal(!traversal.ok && traversal.code, 'path_traversal_forbidden')

  const slash = validateThreadAttachment(SCOPE, { ...base, filename: 'sub/dir.txt' })
  assert.equal(!slash.ok && slash.code, 'path_traversal_forbidden')

  const dotfile = validateThreadAttachment(SCOPE, { ...base, filename: '.env' })
  assert.equal(!dotfile.ok && dotfile.code, 'invalid_filename')

  const exe = validateThreadAttachment(SCOPE, { ...base, filename: 'installer.exe' })
  assert.equal(!exe.ok && exe.code, 'forbidden_executable_extension')

  const svg = validateThreadAttachment(SCOPE, { ...base, filename: 'xss.svg', mimeType: 'image/svg+xml' })
  assert.equal(!svg.ok && svg.code, 'forbidden_executable_extension')

  const doubleExt = validateThreadAttachment(SCOPE, { ...base, filename: 'payload.sh.txt' })
  assert.equal(!doubleExt.ok && doubleExt.code, 'forbidden_executable_extension')
})

test('enforces MIME allowlist, extension consistency, size caps, scope isolation, and rejects runId/taskId', () => {
  const base = {
    workspaceId: 'ws-1',
    threadId: 'thread-1',
    attachmentId: 'att-1',
    uploaderUserId: 'user-1',
    filename: 'photo.png',
    mimeType: 'image/png',
    sizeBytes: 1024,
  }

  const badMime = validateThreadAttachment(SCOPE, { ...base, mimeType: 'application/octet-stream' })
  assert.equal(!badMime.ok && badMime.code, 'unsupported_mime_type')

  const mismatch = validateThreadAttachment(SCOPE, { ...base, filename: 'report.pdf', mimeType: 'image/png' })
  assert.equal(!mismatch.ok && mismatch.code, 'mime_extension_mismatch')

  const empty = validateThreadAttachment(SCOPE, { ...base, sizeBytes: 0 })
  assert.equal(!empty.ok && empty.code, 'empty_file_forbidden')

  const oversized = validateThreadAttachment(SCOPE, { ...base, sizeBytes: MAX_ATTACHMENT_BYTES_IMAGE + 1 })
  assert.equal(!oversized.ok && oversized.code, 'file_size_exceeded')

  const crossScope = validateThreadAttachment(SCOPE, { ...base, threadId: 'thread-other' })
  assert.equal(!crossScope.ok && crossScope.code, 'cross_scope_rejected')

  const leakedRun = validateThreadAttachment(SCOPE, { ...base, runId: 'run-123' })
  assert.equal(!leakedRun.ok && leakedRun.code, 'invalid_input')

  assert.equal(buildThreadAttachmentKey({ workspaceId: 'ws:1', threadId: 't-1' }, 'att-1'), null)
})

test('validateThreadAttachmentBatch enforces max count, total byte cap, and unique attachmentIds', () => {
  const makeItem = (i: number, sizeBytes = 1024) => ({
    workspaceId: 'ws-1',
    threadId: 'thread-1',
    attachmentId: `att-${i}`,
    uploaderUserId: 'user-1',
    filename: `note-${i}.txt`,
    mimeType: 'text/plain',
    sizeBytes,
  })

  const okBatch = validateThreadAttachmentBatch(SCOPE, [makeItem(1, 500), makeItem(2, 700)])
  assert.equal(okBatch.ok, true)
  if (okBatch.ok) assert.equal(okBatch.totalBytes, 1200)

  const dupBatch = validateThreadAttachmentBatch(SCOPE, [makeItem(1), makeItem(1)])
  assert.equal(!dupBatch.ok && dupBatch.code, 'duplicate_attachment_id')

  const tooMany = validateThreadAttachmentBatch(
    SCOPE,
    Array.from({ length: MAX_ATTACHMENTS_PER_MESSAGE + 1 }, (_, i) => makeItem(i)),
  )
  assert.equal(!tooMany.ok && tooMany.code, 'batch_count_exceeded')

  const tooBigTotal = validateThreadAttachmentBatch(SCOPE, [
    makeItem(1, 20 * 1024 * 1024),
    makeItem(2, 20 * 1024 * 1024),
    makeItem(3, 15 * 1024 * 1024),
  ])
  assert.equal(!tooBigTotal.ok && tooBigTotal.code, 'batch_total_size_exceeded')
})

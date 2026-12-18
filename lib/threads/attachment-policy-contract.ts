import { z } from 'zod'

/**
 * Canonical Thread attachment upload & validation contract (Mikka #4075).
 *
 * Strictly bound to `(workspaceId, threadId)`:
 * - Enforces explicit MIME allowlist, extension-to-MIME consistency, and per-file/batch size caps.
 * - Blocks path traversal, dotfiles, control characters, active HTML/SVG, and executable masquerading.
 * - Thread-first: zero `Task` (`issueId`) or internal `Run` (`runId`) dependency.
 */
export const THREAD_ATTACHMENT_KEY_PREFIX = 'thread_attachment:v1:'

export const MAX_ATTACHMENT_BYTES_IMAGE = 10 * 1024 * 1024
export const MAX_ATTACHMENT_BYTES_DOCUMENT = 25 * 1024 * 1024
export const MAX_ATTACHMENTS_PER_MESSAGE = 10
export const MAX_TOTAL_MESSAGE_ATTACHMENT_BYTES = 50 * 1024 * 1024
export const MAX_ATTACHMENT_FILENAME_LENGTH = 255

export const ALLOWED_ATTACHMENT_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'application/pdf',
  'text/plain',
  'text/markdown',
  'text/csv',
  'application/json',
] as const

export type AllowedAttachmentMimeType = (typeof ALLOWED_ATTACHMENT_MIME_TYPES)[number]
export const allowedAttachmentMimeTypeSchema = z.enum(ALLOWED_ATTACHMENT_MIME_TYPES)

export const MIME_TO_ALLOWED_EXTENSIONS: Readonly<Record<AllowedAttachmentMimeType, readonly string[]>> = Object.freeze({
  'image/png': Object.freeze(['.png']),
  'image/jpeg': Object.freeze(['.jpg', '.jpeg']),
  'image/webp': Object.freeze(['.webp']),
  'image/gif': Object.freeze(['.gif']),
  'application/pdf': Object.freeze(['.pdf']),
  'text/plain': Object.freeze(['.txt', '.log']),
  'text/markdown': Object.freeze(['.md', '.markdown']),
  'text/csv': Object.freeze(['.csv']),
  'application/json': Object.freeze(['.json']),
})

export const FORBIDDEN_EXECUTABLE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.exe',
  '.dll',
  '.bat',
  '.cmd',
  '.com',
  '.msi',
  '.scr',
  '.sh',
  '.bash',
  '.zsh',
  '.ps1',
  '.vbs',
  '.js',
  '.mjs',
  '.cjs',
  '.app',
  '.dmg',
  '.pkg',
  '.deb',
  '.rpm',
  '.apk',
  '.jar',
  '.wasm',
  '.elf',
  '.so',
  '.dylib',
  '.html',
  '.htm',
  '.svg',
])

const SAFE_SCOPE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/
const scopeIdSchema = z.string().trim().regex(SAFE_SCOPE_ID_RE)
const sha256HexSchema = z.string().trim().toLowerCase().regex(/^[a-f0-9]{64}$/)

export const threadAttachmentScopeSchema = z.object({
  workspaceId: scopeIdSchema,
  threadId: scopeIdSchema,
}).strict()

export type ThreadAttachmentScope = z.infer<typeof threadAttachmentScopeSchema>

export const threadAttachmentInputSchema = z.object({
  workspaceId: scopeIdSchema,
  threadId: scopeIdSchema,
  attachmentId: scopeIdSchema,
  uploaderUserId: scopeIdSchema,
  filename: z.string().min(1).max(MAX_ATTACHMENT_FILENAME_LENGTH),
  mimeType: z.string().trim().toLowerCase().min(1).max(128),
  sizeBytes: z.number().int(),
  sha256: sha256HexSchema.optional(),
}).strict()

export type ThreadAttachmentInput = z.input<typeof threadAttachmentInputSchema>

export type AttachmentViolationCode =
  | 'invalid_input'
  | 'cross_scope_rejected'
  | 'invalid_filename'
  | 'path_traversal_forbidden'
  | 'forbidden_executable_extension'
  | 'unsupported_mime_type'
  | 'mime_extension_mismatch'
  | 'empty_file_forbidden'
  | 'file_size_exceeded'
  | 'batch_count_exceeded'
  | 'batch_total_size_exceeded'
  | 'duplicate_attachment_id'

export interface ValidatedThreadAttachment {
  readonly storageKey: string
  readonly workspaceId: string
  readonly threadId: string
  readonly attachmentId: string
  readonly uploaderUserId: string
  readonly filename: string
  readonly extension: string
  readonly mimeType: AllowedAttachmentMimeType
  readonly category: 'image' | 'document'
  readonly sizeBytes: number
  readonly sha256: string | null
  readonly requiresTask: false
  readonly exposesRun: false
}

export type ThreadAttachmentValidationResult =
  | { readonly ok: true; readonly attachment: ValidatedThreadAttachment }
  | { readonly ok: false; readonly code: AttachmentViolationCode; readonly reason: string }

export type ThreadAttachmentBatchValidationResult =
  | {
      readonly ok: true
      readonly attachments: readonly ValidatedThreadAttachment[]
      readonly totalBytes: number
    }
  | {
      readonly ok: false
      readonly code: AttachmentViolationCode
      readonly reason: string
      readonly index?: number
    }

/** Build a delimiter-safe storage key strictly scoped to `(workspaceId, threadId, attachmentId)`. */
export function buildThreadAttachmentKey(
  scope: ThreadAttachmentScope,
  attachmentId: string,
): string | null {
  const parsedScope = threadAttachmentScopeSchema.safeParse(scope)
  const parsedId = scopeIdSchema.safeParse(attachmentId)
  if (!parsedScope.success || !parsedId.success) return null
  return `${THREAD_ATTACHMENT_KEY_PREFIX}${parsedScope.data.workspaceId}:${parsedScope.data.threadId}:${parsedId.data}`
}

/** Extract the final lowercase extension (including leading `.`) or empty string. */
function extractExtension(filename: string): string {
  const dot = filename.lastIndexOf('.')
  if (dot <= 0 || dot === filename.length - 1) return ''
  return filename.slice(dot).toLowerCase()
}

function hasControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

/**
 * Validate a raw attachment filename against path traversal, hidden dotfiles,
 * control characters, and executable/script masquerading.
 */
export function validateAttachmentFilename(
  filename: string,
): { readonly ok: true; readonly normalized: string; readonly extension: string }
  | { readonly ok: false; readonly code: AttachmentViolationCode; readonly reason: string } {
  if (typeof filename !== 'string' || filename.length === 0 || filename.length > MAX_ATTACHMENT_FILENAME_LENGTH) {
    return { ok: false, code: 'invalid_filename', reason: 'Attachment filename is empty or exceeds maximum length.' }
  }
  if (hasControlCharacters(filename)) {
    return { ok: false, code: 'invalid_filename', reason: 'Attachment filename contains control characters.' }
  }
  if (filename.includes('/') || filename.includes('\\') || filename.includes('..')) {
    return { ok: false, code: 'path_traversal_forbidden', reason: 'Attachment filename must not contain path separators or traversal segments.' }
  }
  const trimmed = filename.trim()
  if (!trimmed || trimmed.startsWith('.') || trimmed.endsWith('.')) {
    return { ok: false, code: 'invalid_filename', reason: 'Attachment filename must not be empty, a dotfile, or end with a dot.' }
  }

  const extension = extractExtension(trimmed)
  if (!extension) {
    return { ok: false, code: 'invalid_filename', reason: 'Attachment filename must include a file extension.' }
  }
  if (FORBIDDEN_EXECUTABLE_EXTENSIONS.has(extension)) {
    return { ok: false, code: 'forbidden_executable_extension', reason: `Executable or active-content extension "${extension}" is forbidden.` }
  }

  // Catch double-extension executable masquerading such as `payload.exe.txt` or `run.sh.pdf`
  const segments = trimmed.toLowerCase().split('.')
  for (let i = 1; i < segments.length - 1; i += 1) {
    const innerExt = `.${segments[i]}`
    if (FORBIDDEN_EXECUTABLE_EXTENSIONS.has(innerExt)) {
      return { ok: false, code: 'forbidden_executable_extension', reason: `Embedded executable extension "${innerExt}" is forbidden.` }
    }
  }

  return { ok: true, normalized: trimmed, extension }
}

/**
 * Validate a single Thread attachment upload descriptor against `(workspaceId, threadId)`
 * isolation, MIME allowlist, extension consistency, and size caps.
 */
export function validateThreadAttachment(
  scope: ThreadAttachmentScope,
  raw: unknown,
): ThreadAttachmentValidationResult {
  const parsed = threadAttachmentInputSchema.safeParse(raw)
  if (!parsed.success) {
    return { ok: false, code: 'invalid_input', reason: 'Attachment payload failed schema validation or contained forbidden fields.' }
  }

  const input = parsed.data
  if (input.workspaceId !== scope.workspaceId || input.threadId !== scope.threadId) {
    return { ok: false, code: 'cross_scope_rejected', reason: 'Attachment workspaceId/threadId does not match target Thread scope.' }
  }

  const filenameCheck = validateAttachmentFilename(input.filename)
  if (!filenameCheck.ok) return filenameCheck

  const mimeParsed = allowedAttachmentMimeTypeSchema.safeParse(input.mimeType)
  if (!mimeParsed.success) {
    return { ok: false, code: 'unsupported_mime_type', reason: `MIME type "${input.mimeType}" is not allowed.` }
  }

  const mimeType = mimeParsed.data
  const allowedExts = MIME_TO_ALLOWED_EXTENSIONS[mimeType]
  if (!allowedExts.includes(filenameCheck.extension)) {
    return {
      ok: false,
      code: 'mime_extension_mismatch',
      reason: `Extension "${filenameCheck.extension}" does not match declared MIME type "${mimeType}".`,
    }
  }

  if (input.sizeBytes <= 0) {
    return { ok: false, code: 'empty_file_forbidden', reason: 'Attachment sizeBytes must be greater than zero.' }
  }

  const category = mimeType.startsWith('image/') ? 'image' : 'document'
  const maxBytes = category === 'image' ? MAX_ATTACHMENT_BYTES_IMAGE : MAX_ATTACHMENT_BYTES_DOCUMENT
  if (input.sizeBytes > maxBytes) {
    return {
      ok: false,
      code: 'file_size_exceeded',
      reason: `Attachment size (${input.sizeBytes} bytes) exceeds ${category} limit (${maxBytes} bytes).`,
    }
  }

  const storageKey = buildThreadAttachmentKey(scope, input.attachmentId)
  if (!storageKey) {
    return { ok: false, code: 'invalid_input', reason: 'Unable to derive scoped attachment storage key.' }
  }

  return {
    ok: true,
    attachment: {
      storageKey,
      workspaceId: input.workspaceId,
      threadId: input.threadId,
      attachmentId: input.attachmentId,
      uploaderUserId: input.uploaderUserId,
      filename: filenameCheck.normalized,
      extension: filenameCheck.extension,
      mimeType,
      category,
      sizeBytes: input.sizeBytes,
      sha256: input.sha256 ?? null,
      requiresTask: false,
      exposesRun: false,
    },
  }
}

/**
 * Validate a batch of attachments on one Thread message, enforcing max count,
 * total byte cap, and unique `attachmentId`s.
 */
export function validateThreadAttachmentBatch(
  scope: ThreadAttachmentScope,
  rawItems: readonly unknown[],
): ThreadAttachmentBatchValidationResult {
  if (rawItems.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    return {
      ok: false,
      code: 'batch_count_exceeded',
      reason: `Attachment count (${rawItems.length}) exceeds max per message (${MAX_ATTACHMENTS_PER_MESSAGE}).`,
    }
  }

  const validated: ValidatedThreadAttachment[] = []
  const seenIds = new Set<string>()
  let totalBytes = 0

  for (let i = 0; i < rawItems.length; i += 1) {
    const res = validateThreadAttachment(scope, rawItems[i])
    if (!res.ok) return { ...res, index: i }
    if (seenIds.has(res.attachment.attachmentId)) {
      return {
        ok: false,
        code: 'duplicate_attachment_id',
        reason: `Duplicate attachmentId "${res.attachment.attachmentId}" in message batch.`,
        index: i,
      }
    }
    seenIds.add(res.attachment.attachmentId)
    totalBytes += res.attachment.sizeBytes
    if (totalBytes > MAX_TOTAL_MESSAGE_ATTACHMENT_BYTES) {
      return {
        ok: false,
        code: 'batch_total_size_exceeded',
        reason: `Total attachment bytes (${totalBytes}) exceeds message limit (${MAX_TOTAL_MESSAGE_ATTACHMENT_BYTES}).`,
        index: i,
      }
    }
    validated.push(res.attachment)
  }

  return { ok: true, attachments: validated, totalBytes }
}

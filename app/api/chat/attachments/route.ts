import { z } from 'zod'
import {
  CHAT_FILE_CHUNK_BYTES,
  CHAT_FILE_BUFFERED_MAX_BYTES,
  chatFileScopeSchema,
} from '@mikka/protocol/chat-attachments'
import { apiWorkspaceAllowed } from '@/lib/api-auth'
import { authorizeFileScope, uploadChatFilePart } from '@/lib/chat-attachments/store'
import { beginChatFile, completeChatFile } from '@/lib/chat-attachments/upload'
import { WorkspaceStorageError } from '@/lib/workspace-storage/error'
import { ChatFileError } from '@/lib/chat-attachments/extract'
import {
  defineRoute,
  NO_STORE_PRIVATE_HEADERS,
  routeJson,
} from '@/lib/primitives/define-route'
import { attachErrorContract, toMikkaErrorContract, type MikkaErrorContract } from '@/lib/primitives/error-contract'
import { WorkspaceError } from '@/lib/workspace-error'

export const maxDuration = 120

const MAX_JSON_BODY_BYTES = 4096
const MAX_PART_INDEX = Math.ceil(CHAT_FILE_BUFFERED_MAX_BYTES / CHAT_FILE_CHUNK_BYTES) - 1
const PART_QUERY_RE = /^\d{1,3}$/
const CONTENT_LENGTH_RE = /^\d{1,12}$/
const SAFE_PARAM_RE = /^[A-Za-z0-9_.-]{1,128}$/
const BINARY_QUERY_KEYS = new Set(['id', 'part'])
const JSON_QUERY_KEYS = new Set(['transport'])

const init = z.object({
  operation: z.literal('init'),
  scope: chatFileScopeSchema,
  name: z.string().max(255),
  size: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  mediaType: z.string().max(100),
}).strict()
const complete = z.object({ operation: z.literal('complete'), id: z.uuid() }).strict()
const jsonOperationSchema = z.discriminatedUnion('operation', [init, complete])

const RESPONSE_HEADERS = {
  ...NO_STORE_PRIVATE_HEADERS,
  'X-Content-Type-Options': 'nosniff',
} as const

function withContractMeta(
  contract: MikkaErrorContract,
  requestId?: string,
  param?: string,
): MikkaErrorContract {
  const safeParam = param && SAFE_PARAM_RE.test(param) ? param : undefined
  return {
    ...contract,
    ...(requestId ? { requestId } : {}),
    ...(safeParam ? { param: safeParam } : {}),
  } as MikkaErrorContract
}

function attachmentErrorResponse(
  code: string,
  status: number,
  options: { requestId?: string; param?: string; extra?: Record<string, unknown> } = {},
): Response {
  const baseContract = status === 404
    ? toMikkaErrorContract('RESOURCE_NOT_FOUND')
    : status === 403
      ? toMikkaErrorContract('WORKSPACE_ACCESS_DENIED')
      : status === 413
        ? toMikkaErrorContract('MESSAGE_TOO_LONG')
        : status === 429
          ? toMikkaErrorContract('RATE_LIMITED')
          : status === 503
            ? toMikkaErrorContract('UPSTREAM_UNAVAILABLE', { status: 503 })
            : toMikkaErrorContract('VALIDATION_ERROR')
  const payload = attachErrorContract(
    { error: code, ...options.extra },
    withContractMeta(baseContract, options.requestId, options.param),
  )
  return routeJson(payload, status, RESPONSE_HEADERS)
}

async function readBoundedStream(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; code: 'tooLarge' | 'unreadable' }> {
  const rawLength = request.headers.get('content-length')
  if (rawLength !== null) {
    const trimmed = rawLength.trim()
    if (!CONTENT_LENGTH_RE.test(trimmed)) return { ok: false, code: 'unreadable' }
    const declared = Number(trimmed)
    if (!Number.isSafeInteger(declared)) return { ok: false, code: 'unreadable' }
    if (declared > maxBytes) return { ok: false, code: 'tooLarge' }
  }
  const reader = request.body?.getReader()
  if (!reader) return { ok: false, code: 'unreadable' }
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      size += next.value.byteLength
      if (size > maxBytes) {
        await reader.cancel().catch(() => {
          // boundary-fallback: best-effort stream cancel after payload exceeds maxBytes before returning 413
        })
        return { ok: false, code: 'tooLarge' }
      }
      chunks.push(next.value)
    }
  } catch {
    return { ok: false, code: 'unreadable' }
  } finally {
    reader.releaseLock()
  }
  if (size === 0) return { ok: false, code: 'unreadable' }
  return { ok: true, bytes: Buffer.concat(chunks, size) }
}

async function handleBinaryAttachmentUpload(
  request: Request,
  query: URLSearchParams,
  userId: string,
  requestId: string,
  effectiveTokenWorkspaceId: string | undefined,
): Promise<Response> {
  for (const key of query.keys()) {
    if (!BINARY_QUERY_KEYS.has(key)) {
      return attachmentErrorResponse('unreadable', 400, { requestId, param: key })
    }
  }
  const ids = query.getAll('id')
  if (ids.length !== 1) {
    return attachmentErrorResponse('unreadable', 400, { requestId, param: 'id' })
  }
  const parsedId = z.uuid().safeParse(ids[0])
  if (!parsedId.success) {
    return attachmentErrorResponse('unreadable', 400, { requestId, param: 'id' })
  }
  const parts = query.getAll('part')
  let part: number | null = null
  if (parts.length > 1) {
    return attachmentErrorResponse('unreadable', 400, { requestId, param: 'part' })
  }
  if (parts.length === 1) {
    if (!PART_QUERY_RE.test(parts[0])) {
      return attachmentErrorResponse('unreadable', 400, { requestId, param: 'part' })
    }
    const parsedPart = Number(parts[0])
    if (!Number.isSafeInteger(parsedPart) || parsedPart < 0 || parsedPart > MAX_PART_INDEX) {
      return attachmentErrorResponse('unreadable', 400, { requestId, param: 'part' })
    }
    part = parsedPart
  }

  const maxBytes = part === null ? CHAT_FILE_BUFFERED_MAX_BYTES : CHAT_FILE_CHUNK_BYTES
  const raw = await readBoundedStream(request, maxBytes)
  if (!raw.ok) {
    return attachmentErrorResponse(raw.code, raw.code === 'tooLarge' ? 413 : 400, {
      requestId,
      param: 'body',
    })
  }

  return routeJson(
    await (part === null
      ? completeChatFile(userId, parsedId.data, raw.bytes, effectiveTokenWorkspaceId)
      : uploadChatFilePart(userId, parsedId.data, part, raw.bytes, effectiveTokenWorkspaceId)),
    200,
    RESPONSE_HEADERS,
  )
}

async function handleJsonAttachmentOperation(
  request: Request,
  query: URLSearchParams,
  session: Parameters<typeof apiWorkspaceAllowed>[0],
  userId: string,
  requestId: string,
  effectiveTokenWorkspaceId: string | undefined,
  assertWorkspaceAllowed: (workspaceId: string) => void,
): Promise<Response> {
  for (const key of query.keys()) {
    if (!JSON_QUERY_KEYS.has(key)) {
      return attachmentErrorResponse('unreadable', 400, { requestId, param: key })
    }
  }
  const transports = query.getAll('transport')
  if (transports.length > 1 || (transports.length === 1 && transports[0] !== 'direct')) {
    return attachmentErrorResponse('unreadable', 400, { requestId, param: 'transport' })
  }

  const rawJson = await readBoundedStream(request, MAX_JSON_BODY_BYTES)
  if (!rawJson.ok) {
    return attachmentErrorResponse(rawJson.code, rawJson.code === 'tooLarge' ? 413 : 400, {
      requestId,
      param: 'body',
    })
  }

  let decodedJson: unknown
  try {
    decodedJson = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(rawJson.bytes))
  } catch {
    return attachmentErrorResponse('unreadable', 400, { requestId, param: 'body' })
  }

  const parsed = jsonOperationSchema.safeParse(decodedJson)
  if (!parsed.success) {
    const issuePath = parsed.error.issues[0]?.path?.map(String).join('.') ?? ''
    return attachmentErrorResponse('unreadable', 400, {
      requestId,
      param: issuePath || 'body',
    })
  }

  const data = parsed.data
  if (data.operation === 'complete') {
    return routeJson(
      await completeChatFile(userId, data.id, undefined, effectiveTokenWorkspaceId),
      200,
      RESPONSE_HEADERS,
    )
  }

  const workspace = await authorizeFileScope(userId, data.scope)
  if (!apiWorkspaceAllowed(session, workspace)) throw new ChatFileError('notFound')
  assertWorkspaceAllowed(workspace)
  const direct = request.headers.get('x-mikka-desktop-protocol') !== '1' && transports[0] === 'direct'
  return routeJson(await beginChatFile(userId, data.scope, data, direct), 200, RESPONSE_HEADERS)
}

function handleAttachmentRouteError(error: unknown, requestId: string): Response {
  if (error instanceof WorkspaceError) throw error
  if (error instanceof WorkspaceStorageError) {
    return attachmentErrorResponse(error.code, error.status, {
      requestId,
      extra: error.detail,
    })
  }
  if (error instanceof ChatFileError) {
    const status = error.code === 'notFound'
      ? 404
      : error.code === 'tooLarge' || error.code === 'imageTooLarge'
        ? 413
        : error.code === 'unavailable'
          ? 503
          : 400
    return attachmentErrorResponse(error.code, status, { requestId })
  }
  if (error instanceof z.ZodError || error instanceof SyntaxError) {
    return attachmentErrorResponse('unreadable', 400, { requestId, param: 'body' })
  }
  console.error('Chat attachment upload failed', {
    name: error instanceof Error ? error.name : 'UnknownError',
    requestId,
  })
  return attachmentErrorResponse('unavailable', 503, { requestId })
}

export const POST = defineRoute<'mobile-or-session', 'pat-scoped'>(
  {
    route: '/api/chat/attachments',
    auth: 'mobile-or-session',
    origin: 'native-mobile-allowed',
    workspace: 'pat-scoped',
    write: true,
    onOriginFailure: () => attachmentErrorResponse('originNotAllowed', 403),
    onWorkspaceError: () => attachmentErrorResponse('notFound', 404),
  },
  async ({ request, session, user, requestId, tokenWorkspaceId, assertWorkspaceAllowed }) => {
    const effectiveTokenWorkspaceId = tokenWorkspaceId ?? session.tokenWorkspaceId
    try {
      const contentType = request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
      const query = new URL(request.url).searchParams
      if (contentType === 'application/octet-stream') {
        return await handleBinaryAttachmentUpload(request, query, user.id, requestId, effectiveTokenWorkspaceId)
      }
      if (contentType !== 'application/json') {
        return routeJson({ error: 'unsupported' }, 415, RESPONSE_HEADERS)
      }
      return await handleJsonAttachmentOperation(
        request,
        query,
        session,
        user.id,
        requestId,
        effectiveTokenWorkspaceId,
        assertWorkspaceAllowed,
      )
    } catch (error) {
      return handleAttachmentRouteError(error, requestId)
    }
  },
)

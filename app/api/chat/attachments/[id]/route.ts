import { z } from 'zod'
import { chatFileContentDisposition } from '@mikka/protocol/chat-attachments'
import { LOCALHOST_HOSTNAME, LOOPBACK_IPV4, LOOPBACK_IPV6_BRACKETED } from '@mikka/protocol/host-constants'
import { apiWorkspaceAllowed } from '@/lib/api-auth'
import { ChatFileError } from '@/lib/chat-attachments/extract'
import {
  authorizeFileScope,
  chatFileBrowserDownloadUrl,
  chatFileDownloadBody,
  chatFileExpired,
  fileScope,
  readChatFile,
  removeChatFile,
} from '@/lib/chat-attachments/store'
import { isProductionEnv } from '@/lib/env/public'
import {
  defineRoute,
  NO_STORE_PRIVATE_HEADERS,
  routeError,
  routeJson,
} from '@/lib/primitives/define-route'
import { attachErrorContract, toMikkaErrorContract, type MikkaErrorContract } from '@/lib/primitives/error-contract'
import { WorkspaceError } from '@/lib/workspace-error'

const headers = { ...NO_STORE_PRIVATE_HEADERS, 'X-Content-Type-Options': 'nosniff' } as const
const ALLOWED_GET_QUERY_KEYS = new Set(['info', 'download', 'download-url'])
const SAFE_MEDIA_TYPE_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i
const SAFE_FLAG_VALUES = new Set(['', '1', 'true'])

function withRequestId(contract: MikkaErrorContract, requestId?: string): MikkaErrorContract {
  return (requestId ? { ...contract, requestId } : contract) as MikkaErrorContract
}

function fileNotFoundResponse(requestId?: string): Response {
  return routeJson(
    attachErrorContract({ error: 'notFound' }, withRequestId(toMikkaErrorContract('RESOURCE_NOT_FOUND'), requestId)),
    404,
    headers,
  )
}

function fileErrorResponse(error: unknown, requestId?: string): Response {
  if (error instanceof ChatFileError && error.code === 'notFound') {
    return fileNotFoundResponse(requestId)
  }
  if (error instanceof ChatFileError && error.code === 'expired') {
    return routeJson({ error: 'expired' }, 410, headers)
  }
  console.error('Chat attachment read/delete failed', {
    name: error instanceof Error ? error.name : 'UnknownError',
    requestId,
  })
  return routeJson(
    attachErrorContract(
      { error: 'unavailable' },
      withRequestId(toMikkaErrorContract('UPSTREAM_UNAVAILABLE', { status: 503 }), requestId),
    ),
    503,
    headers,
  )
}

function sanitizeMediaType(raw: string): string {
  const base = raw.split(';')[0]?.trim().toLowerCase() ?? ''
  return SAFE_MEDIA_TYPE_RE.test(base) ? base : 'application/octet-stream'
}

function isSafeDownloadRedirectUrl(raw: string): boolean {
  if (/[\r\n\0]/.test(raw)) return false
  const parsed = URL.parse(raw)
  if (!parsed || parsed.username || parsed.password) return false
  if (parsed.protocol === 'https:') return true
  return !isProductionEnv() && parsed.protocol === 'http:' && (
    parsed.hostname === LOCALHOST_HOSTNAME
    || parsed.hostname === LOOPBACK_IPV4
    || parsed.hostname === LOOPBACK_IPV6_BRACKETED
  )
}

type P = { id: string }

export const GET = defineRoute<'session', 'pat-scoped', P>(
  {
    route: '/api/chat/attachments/[id]',
    auth: 'session',
    origin: 'any',
    workspace: 'pat-scoped',
    onWorkspaceError: () => fileNotFoundResponse(),
  },
  async ({ request, params, session, user, requestId, assertWorkspaceAllowed }) => {
    const parsed = z.uuid().safeParse(params.id)
    if (!parsed.success) return fileNotFoundResponse(requestId)

    const requestUrl = new URL(request.url)
    const query = requestUrl.searchParams
    for (const key of query.keys()) {
      if (!ALLOWED_GET_QUERY_KEYS.has(key)) {
        return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: key, headers })
      }
    }
    for (const key of ALLOWED_GET_QUERY_KEYS) {
      const values = query.getAll(key)
      if (values.length > 1 || (values.length === 1 && !SAFE_FLAG_VALUES.has(values[0].toLowerCase()))) {
        return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: key, headers })
      }
    }

    try {
      const file = await readChatFile(user.id, parsed.data)
      const workspaceId = await authorizeFileScope(user.id, fileScope(file))
      if (!apiWorkspaceAllowed(session, workspaceId)) throw new ChatFileError('notFound')
      assertWorkspaceAllowed(workspaceId)

      if (query.has('info')) {
        return routeJson(
          {
            id: file.id,
            name: file.name,
            mediaType: file.mediaType,
            size: file.size,
            ...(chatFileExpired(file) ? { expired: true } : {}),
          },
          200,
          headers,
        )
      }
      if (chatFileExpired(file)) return routeJson({ error: 'expired' }, 410, headers)

      const download = query.has('download') || query.has('download-url')
      // Bundled desktop and connected Web connections refuse redirects at their authenticated boundary.
      const candidateUrl = request.headers.get('x-mikka-desktop-protocol') === '1'
        || (request.redirect === 'error' && !query.has('download-url'))
        ? null
        : await chatFileBrowserDownloadUrl(file, download)
      const downloadUrl = candidateUrl && isSafeDownloadRedirectUrl(candidateUrl) ? candidateUrl : null

      if (query.has('download-url')) {
        return routeJson(
          { downloadUrl: downloadUrl ?? `${requestUrl.origin}${requestUrl.pathname}?download` },
          200,
          headers,
        )
      }
      if (downloadUrl) {
        return new Response(null, {
          status: 307,
          headers: { ...headers, Location: downloadUrl, 'Referrer-Policy': 'no-referrer' },
        })
      }

      const safeMediaType = sanitizeMediaType(file.mediaType)
      return new Response(await chatFileDownloadBody(file, request.signal), {
        headers: {
          ...headers,
          'Content-Type': safeMediaType,
          'Content-Disposition': chatFileContentDisposition(file.name, safeMediaType, download),
          'Content-Security-Policy': "default-src 'none'; sandbox",
          'Referrer-Policy': 'no-referrer',
        },
      })
    } catch (error) {
      if (error instanceof WorkspaceError) throw error
      return fileErrorResponse(error, requestId)
    }
  },
)

export const DELETE = defineRoute<'session', 'pat-scoped', P, unknown, undefined, 'optional'>(
  {
    route: '/api/chat/attachments/[id]',
    auth: 'session',
    origin: 'native-mobile-allowed',
    workspace: 'pat-scoped',
    idempotency: 'optional',
    onOriginFailure: () => routeJson(
      attachErrorContract({ error: 'originNotAllowed' }, toMikkaErrorContract('WORKSPACE_ACCESS_DENIED')),
      403,
      headers,
    ),
    onWorkspaceError: () => fileNotFoundResponse(),
  },
  async ({ request, params, session, user, requestId, tokenWorkspaceId }) => {
    const query = new URL(request.url).searchParams
    for (const key of query.keys()) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: key, headers })
    }

    const parsed = z.uuid().safeParse(params.id)
    if (!parsed.success) return fileNotFoundResponse(requestId)
    try {
      await removeChatFile(user.id, parsed.data, tokenWorkspaceId ?? session.tokenWorkspaceId)
      return routeJson({ removed: true }, 200, headers)
    } catch (error) {
      if (error instanceof WorkspaceError) throw error
      return fileErrorResponse(error, requestId)
    }
  },
)

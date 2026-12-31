import { createHash } from 'node:crypto'
import { z } from 'zod'
import { ActionFailureError } from '@/lib/action-error'
import { openChatBotId } from '@/lib/coordinator/coordinator-bot'
import * as chatStore from '@/lib/coordinator/store'
import { chatView } from '@/lib/coordinator/store'
import { coordinatorEnabled } from '@/lib/coordinator/wake'
import { NO_STORE_PUBLIC_HEADERS, defineRoute, routeError } from '@/lib/primitives/define-route'
import { toMikkaErrorContract } from '@/lib/primitives/error-contract'
import { RouteResponse } from '@/lib/server-runtime/server'
import { WorkspaceError } from '@/lib/workspace-error'

const ALLOWED_QUERY_KEYS = new Set(['after', 'cursor', 'prefix', 'known'])
const nonNegativeIntParam = z
  .string()
  .regex(/^\d{1,10}$/)
  .transform(value => Number(value))
  .pipe(z.number().int().min(0).max(2_147_483_647))

const cursorQuerySchema = z.object({
  after: nonNegativeIntParam,
  cursor: nonNegativeIntParam,
  prefix: z.string().regex(/^[0-9a-f]{32}$/),
}).strict()

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

const knownVersionSchema = z.string().min(1).max(256).refine(value => !hasControlChars(value))

type CursorQuery = z.infer<typeof cursorQuerySchema>

function parseMessagesQuery(
  searchParams: URLSearchParams,
): { ok: true; cursor: CursorQuery | null; known: string | null } | { ok: false; param: string } {
  for (const key of searchParams.keys()) {
    if (!ALLOWED_QUERY_KEYS.has(key)) return { ok: false, param: key }
    if (searchParams.getAll(key).length > 1) return { ok: false, param: key }
  }

  let known: string | null = null
  if (searchParams.has('known')) {
    const parsedKnown = knownVersionSchema.safeParse(searchParams.get('known'))
    if (!parsedKnown.success) return { ok: false, param: 'known' }
    known = parsedKnown.data
  }

  const hasAfter = searchParams.has('after')
  const hasCursor = searchParams.has('cursor')
  const hasPrefix = searchParams.has('prefix')
  if (!hasAfter && !hasCursor && !hasPrefix) {
    return { ok: true, cursor: null, known }
  }

  const parsedCursor = cursorQuerySchema.safeParse({
    after: searchParams.get('after'),
    cursor: searchParams.get('cursor'),
    prefix: searchParams.get('prefix'),
  })
  if (!parsedCursor.success) {
    const firstPath = parsedCursor.error.issues[0]?.path?.[0]
    const param = typeof firstPath === 'string' && ALLOWED_QUERY_KEYS.has(firstPath) ? firstPath : 'after'
    return { ok: false, param }
  }

  return { ok: true, cursor: parsedCursor.data, known }
}

function matchesIfNoneMatch(headerValue: string | null, etag: string): boolean {
  if (!headerValue) return false
  if (headerValue.trim() === etag) return true
  return headerValue
    .split(',')
    .map(part => part.trim().replace(/^W\//, ''))
    .includes(etag)
}

const versionLimit = 200

function messageHeaders(userId: string, botId: string, enabled: boolean, chat: Pick<chatStore.ChatView,
  'version' | 'cursor' | 'working' | 'streamRunId' | 'error' | 'cause' | 'factoryFlow'>) {
  const fields = [userId, botId, enabled, chat.version, chat.cursor, chat.streamRunId,
    chat.working, chat.error, chat.cause, chat.factoryFlow]
  const ETag = `"${createHash('sha256').update(JSON.stringify(fields)).digest('hex')}"`
  return { 'Cache-Control': 'private, no-store', ETag, Vary: 'Cookie, Authorization' }
}

/** `GET /api/coordinator/messages`: the person's conversation with their Coordinator, oldest first. */
export const GET = defineRoute<'session', 'pat-scoped'>(
  { route: '/api/coordinator/messages', auth: 'session', origin: 'any', workspace: 'pat-scoped' },
  async ({ request, user, requestId }) => {
    const query = parseMessagesQuery(new URL(request.url).searchParams)
    if (!query.ok) {
      return routeError(toMikkaErrorContract('VALIDATION_ERROR'), { requestId, param: query.param })
    }

    try {
      const botId = await openChatBotId(user, null)
      const enabled = await coordinatorEnabled(user.id, botId)
      const match = request.headers.get('if-none-match')
      if (match || query.known !== null) {
        const current = await chatStore.chatVersion(user.id, versionLimit, botId, { enabled })
        const headers = messageHeaders(user.id, botId, enabled, current)
        if (matchesIfNoneMatch(match, headers.ETag)) return new Response(null, { status: 304, headers })
        if (query.known === current.version) return RouteResponse.json({ unchanged: true, ...current, enabled, botId }, { headers })
      }
      // The inbox may have been claimed since the conditional read. Use the
      // transcript's own state, including absence of a flow, and validator.
      const chat = query.cursor
        ? await chatStore.chatUpdate(user.id, botId, query.cursor, { enabled, versionLimit })
        : await chatView(user.id, versionLimit, botId, { enabled, versionLimit })
      const headers = messageHeaders(user.id, botId, enabled, chat)
      return RouteResponse.json({ ...chat, enabled, botId }, { headers })
    } catch (error) {
      if (error instanceof WorkspaceError) throw error
      if (error && typeof error === 'object' && (error as { code?: unknown }).code === 'workspaceAccessDenied') {
        return routeError(toMikkaErrorContract('WORKSPACE_ACCESS_DENIED'), { requestId })
      }
      if (error instanceof ActionFailureError) {
        return routeError(toMikkaErrorContract(error), { requestId })
      }
      return routeError(toMikkaErrorContract('UPSTREAM_UNAVAILABLE', { status: 503 }), { requestId })
    }
  },
)

// Retirement is deliberately public and returns before parsing input.
export const POST = defineRoute<'public', 'none'>(
  { route: '/api/coordinator/messages', auth: 'public', origin: 'any', workspace: 'none' },
  () => Response.json({ error: 'coordinatorSendRetired' }, { status: 410, headers: NO_STORE_PUBLIC_HEADERS }),
)

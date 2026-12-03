import { z } from 'zod'
import { chatFileContentDisposition } from '@mikka/protocol/chat-attachments'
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
import { defineRoute } from '@/lib/primitives/define-route'

const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }
function fileErrorResponse(error: unknown) {
  const missing = error instanceof ChatFileError && error.code === 'notFound'
  return Response.json({ error: missing ? 'notFound' : 'unavailable' }, { status: missing ? 404 : 503, headers })
}
type P = { id: string }

export const GET = defineRoute<'mobile-or-session', 'pat-scoped', P>(
  { auth: 'mobile-or-session', origin: 'any', workspace: 'pat-scoped' },
  async ({ request, params, session, user }) => {
    const parsed = z.uuid().safeParse(params.id)
    if (!parsed.success) return Response.json({ error: 'notFound' }, { status: 404, headers })
    try {
      const file = await readChatFile(user.id, parsed.data)
      if (!apiWorkspaceAllowed(session, await authorizeFileScope(user.id, fileScope(file)))) throw new ChatFileError('notFound')
      if (new URL(request.url).searchParams.has('info'))
        return Response.json({ id: file.id, name: file.name, mediaType: file.mediaType, size: file.size, ...(chatFileExpired(file) ? { expired: true } : {}) }, { headers })
      const query = new URL(request.url).searchParams
      if (chatFileExpired(file)) return Response.json({ error: 'expired' }, { status: 410, headers })
      const download = query.has('download') || query.has('download-url')
      const downloadUrl = await chatFileBrowserDownloadUrl(file, download)
      if (query.has('download-url'))
        return Response.json({ downloadUrl: downloadUrl ?? `${new URL(request.url).origin}${new URL(request.url).pathname}?download` }, { headers })
      if (downloadUrl) return new Response(null, { status: 307, headers: { ...headers, Location: downloadUrl } })
      return new Response(await chatFileDownloadBody(file, request.signal), {
        headers: {
          ...headers,
          'Content-Type': file.mediaType,
          'Content-Disposition': chatFileContentDisposition(file.name, file.mediaType, download),
          'Content-Security-Policy': "default-src 'none'; sandbox",
        },
      })
    } catch (error) {
      return fileErrorResponse(error)
    }
  },
)

export const DELETE = defineRoute<'mobile-or-session', 'pat-scoped', P>(
  {
    auth: 'mobile-or-session',
    origin: 'native-mobile-allowed',
    workspace: 'pat-scoped',
    write: true,
    onOriginFailure: () => Response.json({ error: 'originNotAllowed' }, { status: 403, headers }),
  },
  async ({ params, session, user }) => {
    const parsed = z.uuid().safeParse(params.id)
    if (!parsed.success) return Response.json({ error: 'notFound' }, { status: 404, headers })
    try {
      await removeChatFile(user.id, parsed.data, session.tokenWorkspaceId)
      return Response.json({ removed: true }, { headers })
    } catch (error) {
      return fileErrorResponse(error)
    }
  },
)

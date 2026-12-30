import 'server-only'
import { z } from 'zod'
import { ActionFailureError } from '@/lib/action-error'
import { routeJson } from '@/lib/primitives/define-route'
import { WorkspaceError } from '@/lib/workspace-error'

export const botNotFound = () => routeJson({ error: 'botNotFound' }, 404)

export function botRequestError(request: Request, botId: string) {
  if (!z.uuid().safeParse(botId).success) return botNotFound()
  if (request.method !== 'GET' && request.headers.get('origin') !== new URL(request.url).origin) return routeJson({ error: 'invalidOrigin' }, 403)
  return null
}

export function botFailure(error: unknown) {
  if (error instanceof z.ZodError) return routeJson({ error: 'validationGeneric' }, 400)
  if (!(error instanceof ActionFailureError || error instanceof WorkspaceError)) throw error
  if (error.code === 'botNotFound') return botNotFound()
  return routeJson({ error: error.code }, error.code === 'workspaceAccessDenied' ? 403 : 400)
}

import { z } from 'zod'
import { ActionFailureError } from '@/lib/action-error'
import type { ApiSession } from '@/lib/api-auth'
import { TASK_FILE_MAX_BYTES, TASK_FILE_PLACEMENTS, type TaskFilePlacement } from '@/lib/task-attachments/contract'
import { listTaskFiles, readTaskFile, removeTaskFile, requireTaskFileDownload, saveTaskFile, TaskFileError } from '@/lib/task-attachments/store'
import { resolveTaskIdentifierAlias } from '@/lib/task-identity-store'
import { loadWorkspaceContext, WorkspaceError } from '@/lib/workspace-access'
import { defineRoute } from '@/lib/primitives/define-route'

const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }
const failure = (error: string, status: number) => Response.json({ error }, { status, headers })
type Context = { params: Promise<{ taskId: string }> }

async function attachments(request: Request, context: Context, session: ApiSession) {
  const { taskId: reference } = await context.params
  const params = new URL(request.url).searchParams
  const id = params.get('id')
  const readUrl = request.method === 'GET' && params.get('format') === 'url'
  // `placement=inline` uploads a file for the description or a comment; `disposition=inline` shows an image in an <img>.
  const placement = params.get('placement') ?? 'task'
  const disposition = params.get('disposition') ?? 'attachment'
  const taskId = z.uuid().safeParse(reference)
  if ((!taskId.success && (!readUrl || reference.length > 256)) || (id !== null && !z.uuid().safeParse(id).success)) return failure('notFound', 404)
  if (readUrl && (!id || (params.has('fresh') && params.get('fresh') !== '1'))) return failure('invalid', 400)
  if (!(TASK_FILE_PLACEMENTS as readonly string[]).includes(placement) || (placement !== 'task' && request.method !== 'POST')
    || !['attachment', 'inline'].includes(disposition) || (disposition !== 'attachment' && request.method !== 'GET')) return failure('invalid', 400)
  try {
    const { workspace } = await loadWorkspaceContext(session.tokenWorkspaceId, session.user)
    let resolvedId = taskId.data
    if (!resolvedId) {
      const resolved = await resolveTaskIdentifierAlias({ workspaceId: workspace.id, identifier: reference })
      if (resolved.kind !== 'found') return failure('notFound', 404)
      resolvedId = resolved.issueId
    }
    const actor = { taskId: resolvedId, user: session.user, workspaceId: workspace.id }
    if (readUrl && id) {
      await requireTaskFileDownload(actor, id)
      // The address must work when opened from the Task page itself, even at a different base path.
      const url = new URL(`../${encodeURIComponent(resolvedId)}/attachments`, request.url)
      url.searchParams.set('id', id)
      return Response.json({ url: url.href, expiresAt: null }, { headers })
    }
    if (request.method === 'GET' && id === null) return Response.json(await listTaskFiles(actor), { headers })
    if (!id) return failure('invalid', 400)
    if (request.method === 'GET') {
      const file = await readTaskFile(actor, id, request.signal)
      // Only bytes recognised as a raster image are ever shown inline; anything else still downloads.
      const shown = disposition === 'inline' && file.mediaType ? file.mediaType : null
      return new Response(file.body, { headers: {
        ...headers, 'Content-Type': shown ?? 'application/octet-stream', 'Content-Length': String(file.size),
        'Content-Disposition': `${shown ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.name).replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16))}`,
        'Content-Security-Policy': "default-src 'none'; sandbox",
      } })
    }
    if (request.method === 'DELETE') {
      await removeTaskFile(actor, id)
      return new Response(null, { status: 204, headers })
    }
    if (!request.body || !request.headers.get('content-type')?.startsWith('multipart/form-data;')) return failure('invalid', 400)
    let received = 0
    // Bound the entire body before multipart parsing, even without Content-Length.
    const limit = TASK_FILE_MAX_BYTES + 8192
    const body = request.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        received += chunk.byteLength
        if (received > limit) throw new RangeError()
        controller.enqueue(chunk)
      },
    }))
    let data: FormData
    try {
      data = await new Response(body, { headers: { 'content-type': request.headers.get('content-type')! } }).formData()
    } catch {
      return received > limit ? failure('tooLarge', 413) : failure('invalid', 400)
    }
    if (received > limit) return failure('tooLarge', 413)
    const file = data.get('file')
    if (!(file instanceof File) || [...data.keys()].length !== 1 || !file.size) return failure('invalid', 400)
    if (file.size > TASK_FILE_MAX_BYTES) return failure('tooLarge', 413)
    const name = file.name.trim(), size = file.size
    if (!name || name.length > 255 || /[\\/]/.test(name) || [...name].some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127))
      return failure('invalid', 400)
    const bytes = new Uint8Array(await file.arrayBuffer())
    return Response.json(await saveTaskFile(actor, { id, name, size }, bytes, placement as TaskFilePlacement), { headers })
  } catch (error) {
    if (error instanceof ActionFailureError || error instanceof WorkspaceError) return failure('notFound', 404)
    if (error instanceof TaskFileError) return failure(error.code, error.code === 'notFound' ? 404 : error.code === 'storage' ? 503 : 409)
    throw error
  }
}

export const GET = defineRoute<'session', 'pat-scoped', { taskId: string }>(
  {
    route: '/api/tasks/[taskId]/attachments',
    auth: 'session',
    origin: 'any',
    workspace: 'pat-scoped',
    freshSession: true,
    disableRefresh: true,
    onAuthFailure: () => failure('authRequired', 401),
    onWorkspaceError: () => failure('notFound', 404),
  },
  ({ request, params, session }) => attachments(request, { params: Promise.resolve(params) }, session),
)
const writeSpec = {
  route: '/api/tasks/[taskId]/attachments',
  auth: 'session',
  origin: 'native-mobile-allowed',
  workspace: 'pat-scoped',
  write: true,
  freshSession: true,
  disableRefresh: true,
  onAuthFailure: () => failure('authRequired', 401),
  onOriginFailure: () => failure('originNotAllowed', 403),
  onWorkspaceError: () => failure('notFound', 404),
} as const
export const POST = defineRoute<'session', 'pat-scoped', { taskId: string }>(writeSpec, ({ request, params, session }) => attachments(request, { params: Promise.resolve(params) }, session))
export const DELETE = defineRoute<'session', 'pat-scoped', { taskId: string }>(writeSpec, ({ request, params, session }) => attachments(request, { params: Promise.resolve(params) }, session))

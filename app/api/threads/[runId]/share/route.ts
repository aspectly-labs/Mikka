import { RouteResponse } from '@/lib/server-runtime/server'
import { z } from 'zod'
import { defineRoute } from '@/lib/primitives/define-route'
import { ActionFailureError } from '@/lib/action-error'
import { effectiveRequestWorkspace } from '@/lib/request-workspace'
import type { RequestWorkspaceUser } from '@/lib/request-workspace'
import { enterprisePrincipal } from '@/lib/enterprise/principal'
import { InteropError } from '@/lib/interop/errors'
import { interopBody, sendKey } from '@/lib/interop/http'
import { readThreadMessages, sendToThread } from '@/lib/interop/threads'
import { changeThreadCollaborator, listThreadCollaborators, revokeThreadCollaboratorSchema, threadCollaboratorSchema } from '@/lib/resource-access/thread-collaboration'
import { createThreadShare, revokeThreadShares } from '@/lib/thread-lifecycle'

export const maxDuration = 60
const spec = {
  auth: 'session',
  origin: 'same-origin-or-desktop',
  workspace: 'pat-scoped',
  write: true,
} as const

export const POST = defineRoute<'session', 'pat-scoped', { runId: string }>(spec, async ({ request, params, user }) => {
  const respond = (body: unknown, status: number) => RouteResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } })
  try {
    if (request.headers.get('origin') !== new URL(request.url).origin) return respond({ error: 'Invalid origin' }, 403)
    const share = await createThreadShare(user, z.uuid().parse(params.runId))
    if (!share) return respond({ error: 'threadNotFound' }, 404)
    return respond({ shareId: share.shareId, url: `/threads/shared/${share.token}` }, 201)
  } catch (error) {
    if (error instanceof z.ZodError) return respond({ error: 'Invalid request' }, 400)
    return respond({ error: 'Thread share unavailable' }, 503)
  }
})

async function namedShare(request: Request, user: RequestWorkspaceUser, runId: string, revoke: boolean) {
  const respond = (body: unknown, status: number) => RouteResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } })
  try {
    const workspaceId = await effectiveRequestWorkspace(user)
    if (!workspaceId) return respond({ error: 'threadNotFound' }, 404)
    const body = await interopBody(request)
    const subject = revoke ? revokeThreadCollaboratorSchema.parse(body) : threadCollaboratorSchema.parse(body)
    const result = await changeThreadCollaborator(user, workspaceId, z.uuid().parse(runId), subject.subjectId,
      'canComment' in subject ? { canComment: subject.canComment === true } : null)
    return result ? respond(result, 200) : respond({ error: 'An independent grant already exists' }, 409)
  } catch (error) {
    if (error instanceof InteropError) return respond({ error: error.code }, error.status)
    if (error instanceof z.ZodError) return respond({ error: 'Invalid request' }, 400)
    if (error instanceof ActionFailureError) {
      if (error.code === 'validationGeneric') return respond({ error: 'Invalid request' }, 400)
      if (['runNotFound', 'issueNotFound', 'workspaceAccessDenied'].includes(error.code)) return respond({ error: 'threadNotFound' }, 404)
    }
    throw error
  }
}

/** A named, authenticated collaborator; never a bearer URL. */
export const PUT = defineRoute<'session', 'pat-scoped', { runId: string }>(spec, async ({ request, params, user }) =>
  namedShare(request, user, params.runId, false))

/** Session-authenticated read of a named share; never opens a public snapshot. */
export const GET = defineRoute<'session', 'pat-scoped', { runId: string }>({ ...spec, write: false }, async ({ request, params, user }) => {
  const workspaceId = await effectiveRequestWorkspace(user)
  const respond = (body: unknown, status: number) => RouteResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } })
  if (!workspaceId) return respond({ error: 'threadNotFound' }, 404)
  try {
    if (new URL(request.url).searchParams.get('view') === 'collaborators')
      return respond(await listThreadCollaborators(user, workspaceId, z.uuid().parse(params.runId)), 200)
    return respond(await readThreadMessages({ kind: 'account', userId: user.id, workspaceId, enterprise: user[enterprisePrincipal] }, params.runId), 200)
  } catch (error) {
    if (error instanceof InteropError) return respond({ error: error.code }, error.status)
    if (error instanceof z.ZodError || (error instanceof ActionFailureError &&
      ['runNotFound', 'issueNotFound', 'workspaceAccessDenied'].includes(error.code))) return respond({ error: 'threadNotFound' }, 404)
    throw error
  }
})

/** A human collaborator's comment is display-only; this route exposes no control mode. */
export const PATCH = defineRoute<'session', 'pat-scoped', { runId: string }>(spec, async ({ request, params, user }) => {
  const respond = (body: unknown, status: number) => RouteResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } })
  const workspaceId = await effectiveRequestWorkspace(user)
  if (!workspaceId) return respond({ error: 'threadNotFound' }, 404)
  try {
    const body = await interopBody(request)
    // The Thread message owner has its own composer control flow. This share
    // endpoint only serves someone acting under a named collaboration grant.
    return respond(await sendToThread({ kind: 'account', userId: user.id, workspaceId, enterprise: user[enterprisePrincipal] },
      { runId: params.runId, text: body.text as string, key: sendKey(request, body) as string }, { notesOnly: true }), 202)
  } catch (error) {
    if (error instanceof InteropError) return respond({ error: error.code }, error.status)
    throw error
  }
})

export const DELETE = defineRoute<'session', 'pat-scoped', { runId: string }>(spec, async ({ request, params, user }) => {
  if (request.body) return namedShare(request, user, params.runId, true)
  const respond = (body: unknown, status: number) => RouteResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } })
  try {
    if (request.headers.get('origin') !== new URL(request.url).origin) return respond({ error: 'Invalid origin' }, 403)
    const revoked = await revokeThreadShares(user, z.uuid().parse(params.runId))
    if (revoked === null) return respond({ error: 'threadNotFound' }, 404)
    return respond({ revoked }, 200)
  } catch (error) {
    if (error instanceof z.ZodError) return respond({ error: 'Invalid request' }, 400)
    return respond({ error: 'Thread share unavailable' }, 503)
  }
})

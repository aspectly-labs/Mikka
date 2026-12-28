import { z } from 'zod'
import { WorkspaceGitError } from '@mikka/protocol/coding-workspace-git'
import { WorkspaceReviewError } from '@mikka/protocol/coding-workspace-review'
import { loadWorkspaceContext, WorkspaceError } from '../workspace-access'
import type { ReviewActor } from './diff/authority'
import { boundedBytes } from '@mikka/protocol/bounded-json'
import { CodingWorkspaceError } from '@mikka/protocol/coding-workspace'
import { getApiSession, type ApiSession } from '../api-auth'
import { resolveTaskReviewAuthority, ReviewAuthorityError, type ReviewAuthorityExpectation, type ReviewAuthorityWork } from './review-authority'

export function workspaceSession(request: Request) {
  return getApiSession({ headers: request.headers, query: { disableCookieCache: true, disableRefresh: true } })
}

/** A device round trip can outlive a session/PAT revocation. Reauthenticate
 * immediately before returning protected source or reference metadata. */
export async function workspaceSessionStillValid(request: Request, expected: ApiSession): Promise<boolean> {
  const current = await workspaceSession(request)
  return Boolean(current && current.user.id === expected.user.id && current.session.id === expected.session.id &&
    current.tokenWorkspaceId === expected.tokenWorkspaceId)
}

export async function workspaceJSON(request: Request, limit = 16 * 1024): Promise<unknown> {
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) throw new CodingWorkspaceError('workspace_invalid_request')
  if (!request.body) throw new CodingWorkspaceError('workspace_invalid_request')
  const bytes = await boundedBytes(request.body, limit)
  if (!bytes) throw new CodingWorkspaceError('workspace_limit_exceeded')
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) }
  catch (cause) { throw new CodingWorkspaceError('workspace_invalid_request', { cause }) }
}

export function workspaceErrorStatus(error: CodingWorkspaceError): number {
  if (error.code === 'workspace_not_found' || error.code === 'workspace_path_unavailable') return 404
  if (error.code === 'workspace_invalid_request') return 400
  if (error.code === 'workspace_limit_exceeded') return 429
  if (error.code === 'workspace_unsupported') return 422
  return 409
}

export const runWorkspaceHeaders = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }

export function runWorkspaceFailure(error: unknown) {
  const headers = runWorkspaceHeaders
  if (error instanceof z.ZodError) return Response.json({ ok: false, code: 'workspace_invalid_request' }, { status: 400, headers })
  if (error instanceof WorkspaceError) return Response.json({ ok: false, code: 'workspace_not_found' }, { status: 404, headers })
  if (error instanceof CodingWorkspaceError) return Response.json({ ok: false, code: error.code }, { status: workspaceErrorStatus(error), headers })
  throw error
}

export const gitEnvelope = z.object({ workspaceId: z.uuid().optional(), repoId: z.uuid() }).passthrough()
export type RunWorkspaceInput = { request: Request; session: ApiSession; actor: ReviewActor; runId: string; repoId: string
  input: Record<string, unknown> }

export async function workspaceInput<T extends { workspaceId?: string }>(
  request: Request, session: ApiSession, envelope: z.ZodType<T>, limit: number,
) {
  const query = new URL(request.url).searchParams
  if (request.method === 'GET' && new Set(query.keys()).size !== [...query.keys()].length)
    throw new CodingWorkspaceError('workspace_invalid_request')
  const input = envelope.parse(request.method === 'GET' ? Object.fromEntries(query) : await workspaceJSON(request, limit))
  const { workspace } = await loadWorkspaceContext(input.workspaceId, session.user)
  const actor: ReviewActor = { userId: session.user.id, workspaceId: workspace.id, credential: session.tokenWorkspaceId
    ? { kind: 'pat', id: z.uuid().parse(session.session.id.slice(4)) } : { kind: 'session', id: session.session.id } }
  return { input, actor }
}

export function runWorkspaceHttp(kind: 'git' | 'diff', work: (context: RunWorkspaceInput, snapshotId?: string) => Promise<Response>,
  bodyBytes = 32 * 1024) {
  const headers = runWorkspaceHeaders
  return async ({ request, params }: { request: Request; params: { runId: string; snapshotId?: string } }) => {
    const session = await workspaceSession(request)
    if (!session?.user) return Response.json({ ok: false, code: 'authRequired' }, { status: 401, headers })
    if (request.method !== 'GET' && !session.tokenWorkspaceId && request.headers.get('origin') !== new URL(request.url).origin)
      return Response.json({ ok: false, code: 'workspace_not_found' }, { status: 403, headers })
    try {
      const runId = z.uuid().parse(params.runId)
      const snapshotId = kind === 'diff' && params.snapshotId !== undefined ? z.uuid().parse(params.snapshotId) : undefined
      const { input, actor } = await workspaceInput(request, session, gitEnvelope, bodyBytes)
      return await work({ request, session, actor, runId, repoId: input.repoId, input }, snapshotId)
    } catch (error) {
      if (kind === 'git' && error instanceof WorkspaceGitError) {
        const status = error.code === 'workspace_git_revert_unsupported' || error.code === 'workspace_git_restore_unavailable' ? 422 : 409
        return Response.json({ ok: false, code: error.code }, { status, headers })
      }
      if (error instanceof WorkspaceReviewError) {
        const status = error.code === 'workspace_snapshot_unavailable' ? 404 : error.code === 'workspace_review_github_forbidden' ? 403
          : error.code === 'workspace_review_github_unavailable' ? 502 : 409
        return Response.json({ ok: false, code: error.code }, { status, headers })
      }
      return runWorkspaceFailure(error)
    }
  }
}

async function reviewRequest(request: Request, taskId: string, expected: ReviewAuthorityExpectation) {
  const session = await workspaceSession(request)
  if (!session) throw new ReviewAuthorityError('review_auth_required')
  // The native selector takes precedence over the browser cookie. Both can only narrow access.
  const selected = request.headers.get('x-mikka-workspace-id')
    ?? request.headers.get('cookie')?.match(/(?:^|;\s*)mikka-workspace=([^;]*)/)?.[1]
  if (selected != null) {
    if (!z.uuid().safeParse(selected).success || (expected.workspaceId && expected.workspaceId !== selected))
      throw new ReviewAuthorityError('review_scope_denied')
    expected = { ...expected, workspaceId: selected }
  }
  const [{ pool }, { workspacePool }] = await Promise.all([import('../db'), import('../workspace-db')])
  return [pool, workspacePool, session, taskId, expected] as const
}

export async function taskReviewAuthority(request: Request, taskId: string, expected: ReviewAuthorityExpectation = {}) {
  return resolveTaskReviewAuthority(...await reviewRequest(request, taskId, expected))
}

/** Record a capability atomically with the last fresh authority check. */
export async function withTaskReviewAuthority<T>(request: Request, taskId: string,
  work: ReviewAuthorityWork<T>, expected: ReviewAuthorityExpectation = {}) {
  return resolveTaskReviewAuthority(...await reviewRequest(request, taskId, expected), work)
}

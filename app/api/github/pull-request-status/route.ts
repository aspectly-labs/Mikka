import { RouteResponse } from '@/lib/server-runtime/server'
import { z } from 'zod'
import { issueForUser } from '@/lib/issue-access'
import { pullRequestSchema, readIssueMetadata } from '@/lib/issue-metadata'
import { GitHubAccessError, readAuthorizedPullRequest } from '@/lib/github/user-access'
import { defineRoute } from '@/lib/primitives/define-route'
import { safeErrorSummary } from '@/lib/primitives/cleanup'

const inputSchema = z.object({ issueId: z.uuid(), url: pullRequestSchema.shape.url }).strict()
const canonicalUrl = (url: string) => url.replace(/\/$/, '').toLowerCase()
const headers = { 'Cache-Control': 'private, no-store' }
const fail = (error: string, status: number) => RouteResponse.json({ error }, { status, headers })

/** The viewer's channel for this task, or null (the badge then reads on its slow fallback only). */
async function liveWorkspace(issueId: string, viewerId: string) {
  try {
    const [{ documentLiveWorkspace }, { pool }, { workspacePool }] = await Promise.all([import('@/lib/live/panels'), import('@/lib/db'), import('@/lib/workspace-db')])
    return await documentLiveWorkspace(pool, workspacePool, issueId, viewerId)
  } catch (error) {
    console.warn('[live] Pull request live workspace scope unavailable', {
      issueId,
      ...safeErrorSummary(error),
    })
    return null
  }
}

export const POST = defineRoute(
  {
    route: '/api/github/pull-request-status',
    auth: 'session',
    origin: 'same-origin-or-desktop',
    workspace: 'pat-scoped',
    onOriginFailure: () => fail('originNotAllowed', 403),
  },
  async ({ request, session }) => {
    if (request.headers.get('origin') !== new URL(request.url).origin) return fail('originNotAllowed', 403)
    let raw: unknown
    try {
      raw = await request.json()
    } catch {
      return fail('githubPullRequestInvalid', 400)
    }
    const parsed = inputSchema.safeParse(raw)
    if (!parsed.success) return fail('githubPullRequestInvalid', 400)
    const body = parsed.data
    const issue = await issueForUser(session.user, body.issueId)
    if (!issue) return fail('issueNotFound', 404)
    const linked = readIssueMetadata(issue.content).pullRequests.find(pr => canonicalUrl(pr.url) === canonicalUrl(body.url))
    if (!linked) return fail('githubPullRequestNotLinked', 404)
    try {
      const pr = await readAuthorizedPullRequest(request.headers, linked.url)
      if (pr.userId !== session.user.id) return fail('authRequired', 401)
      // GitHub data is returned only to this viewer, never persisted in shared metadata. The task's live
      // channel (#1212) says when a webhook changed a delivered PR, so the badge asks again.
      const live = await liveWorkspace(body.issueId, session.user.id)
      return RouteResponse.json({ viewerId: session.user.id, url: pr.url, state: pr.state, updatedAt: pr.updatedAt, title: pr.title, createdAt: pr.createdAt, mergedAt: pr.mergedAt, live: { workspaceId: live } }, { headers })
    } catch (error) {
      return error instanceof GitHubAccessError ? fail(error.code, error.status) : fail('githubUnavailable', 502)
    }
  },
)

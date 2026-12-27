import { z } from 'zod'
import { repositorySchema } from '@/lib/github/repository-input'
import { GitHubAccessError, listAuthorizedRepositories } from '@/lib/github/user-access'
import { readRepositorySettings, saveRepositoryVerifyCommand } from '@/lib/device-repositories'
import { humanSessionHeaders } from '@/lib/desktop-rpc/handler'
import { defineRoute } from '@/lib/primitives/define-route'

const headers = { 'Cache-Control': 'private, no-store' }
const updateSchema = z.object({ repository: repositorySchema, verifyCommand: z.string().trim().max(2000).nullable() }).strict()
const authFailed = () => Response.json({ error: 'authRequired' }, { status: 401, headers })

async function runVerification(request: Request, viewerId: string, repository: string, write?: { verifyCommand: string | null }) {
  const sessionHeaders = humanSessionHeaders(request)
  if (!sessionHeaders) return authFailed()
  try {
    const access = await listAuthorizedRepositories(sessionHeaders)
    if (access.userId !== viewerId) throw new GitHubAccessError('authRequired', 401)
    const authorized = access.repositories.find(row => row.fullName.toLowerCase() === repository.toLowerCase())
    if (!authorized) throw new GitHubAccessError('githubRepositoryForbidden', 403)
    const remoteUrl = `https://github.com/${authorized.fullName}.git`
    const settings = write
      ? await saveRepositoryVerifyCommand(viewerId, remoteUrl, write.verifyCommand)
      : await readRepositorySettings(viewerId, remoteUrl)
    return Response.json({ viewerId, repository: authorized.fullName, verifyCommand: settings?.verifyCommand ?? null }, { headers })
  } catch (error) {
    return Response.json({ viewerId, error: error instanceof GitHubAccessError ? error.code : 'githubUnavailable' }, { status: error instanceof GitHubAccessError ? error.status : 502, headers })
  }
}

export const GET = defineRoute(
  { route: '/api/integrations/github/repositories/verification', auth: 'human-session-only', origin: 'any', workspace: 'none', freshSession: true, onAuthFailure: authFailed },
  ({ request, user }) => {
    const parsed = repositorySchema.safeParse(new URL(request.url).searchParams.get('repository'))
    if (!parsed.success) return Response.json({ viewerId: user.id, error: 'invalidInput' }, { status: 400, headers })
    return runVerification(request, user.id, parsed.data)
  },
)

export const PATCH = defineRoute(
  {
    route: '/api/integrations/github/repositories/verification',
    auth: 'human-session-only',
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
    onAuthFailure: authFailed,
  },
  async ({ request, user }) => {
    if (request.headers.get('origin') !== new URL(request.url).origin) {
      return Response.json({ viewerId: user.id, error: 'originNotAllowed' }, { status: 403, headers })
    }
    let raw: unknown
    try {
      raw = await request.json()
    } catch {
      return Response.json({ viewerId: user.id, error: 'invalidInput' }, { status: 400, headers })
    }
    const parsed = updateSchema.safeParse(raw)
    if (!parsed.success) return Response.json({ viewerId: user.id, error: 'invalidInput' }, { status: 400, headers })
    return runVerification(request, user.id, parsed.data.repository, { verifyCommand: parsed.data.verifyCommand || null })
  },
)

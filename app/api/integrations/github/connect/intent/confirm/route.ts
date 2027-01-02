import { pool } from '@/lib/db'
import { confirmLoopbackIntent } from '@/lib/github/connect-intent'
import { saveSealedGitHubConnection } from '@/lib/github/connection'
import { sameOriginMutationAllowed } from '@/lib/http-security'
import { githubSessionRequired } from '../../../repositories/request'
import { DEFAULT_MAX_BODY_BYTES, defineRoute, routeJson } from '@/lib/primitives/define-route'
import { readJsonBodyResult } from '@/lib/primitives/http-body'

/**
 * The desktop app's loopback got GitHub's return, so it was this computer: it
 * sends the verifier only it holds, and the waiting answer becomes this
 * account's connection.
 */
export const POST = defineRoute(
  {
    route: '/api/integrations/github/connect/intent/confirm',
    auth: 'human-session-only',
    onAuthFailure: githubSessionRequired,
    origin: 'same-origin-or-desktop',
    workspace: 'none',
    freshSession: true,
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
  },
  async ({ request, session }) => {
    if (!sameOriginMutationAllowed(request, { allowNativeWithoutOrigin: true })) return routeJson({ error: 'originNotAllowed' }, 403)
    const rawBody = await readJsonBodyResult(request)
    const body = rawBody.ok && rawBody.value && typeof rawBody.value === 'object'
      ? rawBody.value as { token?: unknown; verifier?: unknown }
      : null
    const linked = typeof body?.token === 'string' ? await confirmLoopbackIntent(pool, body.token, body.verifier, session.user.id, { save: saveSealedGitHubConnection }) : null
    if (!linked) return routeJson({ error: 'linkUnavailable' }, 409)
    return routeJson(linked)
  },
)

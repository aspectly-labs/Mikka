import type { z } from 'zod'
import { auth } from '@/lib/auth'
import { humanSessionHeaders } from '@/lib/desktop-rpc/handler'
import { GitHubAccessError } from '@/lib/github/user-access'
import { NO_STORE_PRIVATE_HEADERS as headers } from '@/lib/primitives/define-route'
import type { RequestBudget } from '@/lib/request-budget'
import { withRequestLog } from '@/lib/request-log'

export function repositorySession(route: string, handle: (request: Request, user: { id: string }) => Promise<Response>) {
  const logged = withRequestLog(route, async (request: Request) => {
    const sessionHeaders = humanSessionHeaders(request)
    const session = sessionHeaders && await auth.api.getSession({ headers: sessionHeaders, query: { disableCookieCache: true } })
    if (!session?.user) return Response.json({ error: 'authRequired' }, { status: 401, headers })
    return handle(request, session.user)
  })
  return ({ request }: { request: Request }) => logged(request)
}

export function invalidInput() {
  return Response.json({ error: 'invalidInput' }, { status: 400, headers })
}

export function githubFailure(error: unknown) {
  const failure = error instanceof GitHubAccessError ? error : new GitHubAccessError('githubUnavailable', 502, { cause: error })
  return Response.json({ error: failure.code }, { status: failure.status, headers })
}

// Strict pull schemas reject unknown keys. Reject duplicates before converting to an object.
export function pullQuery<T>(schema: z.ZodType<T>) {
  return (params: URLSearchParams) => {
    if (new Set(params.keys()).size !== params.size) return null
    const parsed = schema.safeParse(Object.fromEntries(params))
    return parsed.success ? parsed.data : null
  }
}

export function repositoryRead<T>(
  route: string,
  parse: (params: URLSearchParams) => T | null,
  read: (userId: string, input: T, budget: RequestBudget) => Promise<unknown>,
) {
  return repositorySession(route, async (request, user) => {
    const input = parse(new URL(request.url).searchParams)
    if (input === null) return invalidInput()
    try {
      const data = await read(user.id, input, { deadline: Date.now() + 25_000, signal: request.signal })
      return Response.json(data, { headers })
    } catch (error) {
      if (request.signal.aborted) throw error
      return githubFailure(error)
    }
  })
}

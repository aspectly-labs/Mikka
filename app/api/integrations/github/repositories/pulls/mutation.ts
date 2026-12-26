import type { z } from 'zod'
import { GitHubAccessError } from '@/lib/github/user-access'
import { NO_STORE_PRIVATE_HEADERS as headers } from '@/lib/primitives/define-route'
import type { RequestBudget } from '@/lib/request-budget'
import { githubFailure, invalidInput } from '../request'

export function reviewRefusalStatus(code: string) {
  return code === 'githubReviewAuthorizationRequired' || code === 'githubReviewForbidden' ? 403 : 409
}

export function threadRefusalStatus(code: string) {
  return code === 'githubThreadNotFound' ? 404 : reviewRefusalStatus(code)
}

export function pullMutation<T, Result>(
  schema: z.ZodType<T>,
  execute: (userId: string, input: T, budget: RequestBudget) => Promise<Result>,
  status: (result: Result) => number,
  logMessage: string,
) {
  return async ({ request, user }: { request: Request; user: { id: string } }) => {
    let body: unknown
    try {
      body = await request.json()
    } catch {
      return invalidInput()
    }
    const input = schema.safeParse(body)
    if (!input.success) return invalidInput()
    try {
      const result = await execute(user.id, input.data, { deadline: Date.now() + 55_000, signal: request.signal })
      return Response.json(result, { status: status(result), headers })
    } catch (error) {
      if (request.signal.aborted) throw error
      console.error(logMessage, {
        name: error instanceof Error ? error.name : 'UnknownError',
        code: error instanceof GitHubAccessError ? error.code : null,
      })
      return githubFailure(error)
    }
  }
}

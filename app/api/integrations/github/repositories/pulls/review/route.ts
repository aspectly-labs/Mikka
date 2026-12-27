import { pullReviewDependencies, requestPullChanges } from '@/lib/github/pull-review'
import { nativeWriteAllowed } from '@/lib/http-security'
import { defineRoute, NO_STORE_PRIVATE_HEADERS as headers } from '@/lib/primitives/define-route'
import { pullReviewInput } from '@/lib/pull-directory'
import { repositoryAuthRequired } from '../../request'
import { pullMutation } from '../mutation'

export const maxDuration = 60

const review = pullMutation(
  pullReviewInput,
  (userId, input, budget) => requestPullChanges(userId, input, pullReviewDependencies(budget)),
  result => result.kind === 'submitted' ? 200 : 409,
  'Pull request review failed',
)

export const POST = defineRoute<'human-session-only', 'none'>(
  { route: '/api/integrations/github/repositories/pulls/review', auth: 'human-session-only', origin: 'any', workspace: 'none', freshSession: true, onAuthFailure: repositoryAuthRequired },
  async context => {
    if (!nativeWriteAllowed(context.request)) return Response.json({ error: 'originNotAllowed' }, { status: 403, headers })
    return review(context)
  },
)

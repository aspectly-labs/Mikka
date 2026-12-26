import { pullReviewDependencies, requestPullChanges } from '@/lib/github/pull-review'
import { writeAllowed } from '@/lib/mobile-api'
import { defineRoute, NO_STORE_PRIVATE_HEADERS as headers } from '@/lib/primitives/define-route'
import { pullReviewInput } from '@/lib/pull-directory'
import { repositorySession } from '../../request'
import { pullMutation } from '../mutation'

export const maxDuration = 60

const review = pullMutation(
  pullReviewInput,
  (userId, input, budget) => requestPullChanges(userId, input, pullReviewDependencies(budget)),
  result => result.kind === 'submitted' ? 200 : 409,
  'Pull request review failed',
)

export const POST = defineRoute(
  { auth: 'public', origin: 'any', workspace: 'none', freshSession: true },
  repositorySession('/api/integrations/github/repositories/pulls/review', async (request, user) => {
    if (!writeAllowed(request)) return Response.json({ error: 'originNotAllowed' }, { status: 403, headers })
    return review({ request, user })
  }),
)

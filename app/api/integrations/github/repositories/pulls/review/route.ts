import { pullReviewDependencies, requestPullChanges } from '@/lib/github/pull-review'
import { defineRoute } from '@/lib/primitives/define-route'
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
  { route: '/api/integrations/github/repositories/pulls/review', auth: 'human-session-only', origin: 'native-mobile-allowed', workspace: 'none', freshSession: true, onAuthFailure: repositoryAuthRequired },
  review,
)
